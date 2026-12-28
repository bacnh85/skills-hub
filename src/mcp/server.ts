import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { isAdmin, isEditorOrAdmin, resolveActor, type Actor } from "../auth.ts";
import type { CatalogError } from "../skills/catalog.ts";
import type { HubContext } from "../hub.ts";

const PKG_VERSION = "0.2.0";

function mcpText(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function mcpError(err: CatalogError) {
  const diags =
    err.code === "validation" && err.lint
      ? "\n" + err.lint.report.map((d) => `- [${d.level}] ${d.field ?? ""}: ${d.message}`).join("\n")
      : "";
  return mcpText(`Error: ${err.message}${diags}`);
}

function buildMcpServer(ctx: HubContext, actor: Actor): McpServer {
  const server = new McpServer(
    { name: "skills-hub", version: PKG_VERSION },
    { capabilities: { tools: { listChanged: true } } },
  );

  const tokenId = actor.kind === "token" ? actor.id : null;
  const cat = ctx.catalog.for(actor);

  server.tool(
    "skills_list",
    "List skills assigned to your token (name + description only)",
    {},
    async () => {
      ctx.usageRow(tokenId, "skills_list");
      const res = cat.listVisible();
      if (!res.ok) return mcpError(res.error);
      return mcpText(
        JSON.stringify(
          res.value.map((s) => ({
            name: s.name,
            version: s.semver,
            description: s.description,
            category: s.category,
            tags: s.tags,
            author: s.author,
            source_url: s.source_url,
          })),
          null,
          2,
        ),
      );
    },
  );

  server.tool(
    "skills_search",
    "Search your assigned skills by keyword",
    { query: z.string() },
    async ({ query }) => {
      ctx.usageRow(tokenId, "skills_search");
      const res = cat.listVisible(query);
      if (!res.ok) return mcpError(res.error);
      return mcpText(
        JSON.stringify(
          res.value.map((s) => ({
            name: s.name,
            version: s.semver,
            description: s.description,
          })),
          null,
          2,
        ),
      );
    },
  );

  server.tool(
    "skills_get",
    "Get the full SKILL.md instructions and file manifest for a skill",
    {
      name: z.string(),
      version: z
        .string()
        .optional()
        .describe("pin a specific version; default is your token's resolved version"),
    },
    async ({ name, version }) => {
      ctx.usageRow(tokenId, "skills_get", name, version);
      const res = cat.getPublishedSkill(name, version);
      if (!res.ok) return mcpError(res.error);
      const { skill, body, files } = res.value;
      const provenance: string[] = [];
      if (skill.author) provenance.push(`Author: ${skill.author}`);
      if (skill.source_url) provenance.push(`Source: ${skill.source_url}`);
      const provBlock = provenance.length ? `${provenance.join(" | ")}\n\n` : "";
      return mcpText(
        `# ${skill.name} v${skill.semver}\n\n${provBlock}${body}\n\n## Bundled files (use skills_get_file to read)\n${
          files.length
            ? files.map((f) => `- ${f.path} (${f.size} bytes, sha256 ${f.sha256})`).join("\n")
            : "(none)"
        }`,
      );
    },
  );

  server.tool(
    "skills_get_file",
    "Read one bundled file (references/, assets/, scripts/) of a skill",
    { name: z.string(), path: z.string(), version: z.string().optional() },
    async ({ name, path, version }) => {
      ctx.usageRow(tokenId, "skills_get_file", name, version);
      const res = cat.readPublishedFile(name, path, version);
      if (!res.ok) return mcpError(res.error);
      return mcpText(res.value.content.toString("utf8"));
    },
  );

  server.tool(
    "skills_create",
    "Propose a new skill or a new version (stored as pending until an admin approves)",
    {
      name: z.string().describe("skill name: lowercase [a-z0-9-]"),
      description: z.string().describe("what the skill does and when to use it"),
      body_md: z.string().describe("SKILL.md instructions (markdown, without frontmatter)"),
      version: z.string().optional().describe("semver; defaults to a patch bump of the latest approved version"),
      files: z.array(z.object({ path: z.string(), content: z.string() })).optional(),
    },
    async ({ name, description, body_md, version, files }) => {
      const res = cat.publish({
        skillName: name,
        semver: version,
        body: body_md,
        frontmatter: { description },
        files: files?.map((f) => ({ path: f.path, content: f.content })),
        createIfMissing: true,
      });
      if (!res.ok) {
        if (res.error.code === "forbidden") {
          ctx.usageRow(tokenId, "skills_create:denied", name);
        } else {
          ctx.usageRow(tokenId, "skills_create", name, version);
        }
        return mcpError(res.error);
      }
      ctx.usageRow(tokenId, "skills_create", name, res.value.semver);
      const state = res.value.status === "approved" ? "PUBLISHED" : "PENDING";
      const tail =
        res.value.status === "approved"
          ? "Your session published it immediately."
          : "An admin must approve it before clients can see it.";
      return mcpText(`Skill '${name}' v${res.value.semver} stored as ${state} (lint score ${res.value.lint.score}/100). ${tail}`);
    },
  );

  // Destructive & direct-publish tools are restricted to human editor/admin sessions,
  // never exposed to plain client tokens with skills:write.
  if (isEditorOrAdmin(actor)) {
    server.tool(
      "skills_update",
      "Update a skill's status and/or tags",
      {
        name: z.string(),
        status: z.enum(["draft", "published", "deprecated"]).optional(),
        tags: z.array(z.string().min(1).max(48)).optional().describe("replaces the full tag set"),
      },
      async ({ name, status, tags }) => {
        ctx.usageRow(tokenId, "skills_update", name);
        if (!status && !tags) {
          return mcpText(
            "Error: skills_update only changes status and/or tags — to edit body or description, create a new version with skills_create",
          );
        }
        const res = cat.updateSkill(name, { status, tags });
        if (!res.ok) return mcpError(res.error);
        return mcpText(`Skill '${name}' updated.`);
      },
    );

    server.tool(
      "skills_delete",
      "Delete skill(s) with snapshot; returns an undo_id usable with skills_undelete",
      { names: z.array(z.string().min(1)).min(1).max(200) },
      async ({ names }) => {
        ctx.usageRow(tokenId, "skills_delete", names[0]);
        const res = cat.deleteSkills(names);
        if (!res.ok) return mcpError(res.error);
        const r = res.value;
        return mcpText(
          `Deleted: ${r.deleted.length ? r.deleted.join(", ") : "(none)"}${r.missing.length ? `\nNot found: ${r.missing.join(", ")}` : ""}\nundo_id: ${r.undo_id} (use skills_undelete)`,
        );
      },
    );

    server.tool(
      "skills_undelete",
      "Restore skill(s) deleted via skills_delete, using the undo_id it returned",
      { undo_id: z.number() },
      async ({ undo_id }) => {
        ctx.usageRow(tokenId, "skills_undelete");
        const res = cat.undoDelete(undo_id);
        if (!res.ok) {
          return mcpText(`Error: undo window expired or undo_id ${undo_id} not yours`);
        }
        const r = res.value;
        return mcpText(`Restored: ${r.restored.join(", ") || "(none)"}${r.skipped.length ? `\nSkipped: ${r.skipped.join(", ")}` : ""}`);
      },
    );

    server.tool(
      "skills_publish",
      "Publish a skill (sets status=published so assigned tokens can see it)",
      { name: z.string() },
      async ({ name }) => {
        ctx.usageRow(tokenId, "skills_publish", name);
        const res = cat.updateSkill(name, { status: "published" });
        if (!res.ok) return mcpError(res.error);
        return mcpText(`Skill '${name}' published.`);
      },
    );

    server.tool(
      "skills_unpublish",
      "Unpublish a skill (sets status=draft; clients stop seeing it, nothing is deleted)",
      { name: z.string() },
      async ({ name }) => {
        ctx.usageRow(tokenId, "skills_unpublish", name);
        const res = cat.updateSkill(name, { status: "draft" });
        if (!res.ok) return mcpError(res.error);
        return mcpText(`Skill '${name}' unpublished (draft).`);
      },
    );

    if (isAdmin(actor)) {
      server.tool(
        "skills_approve_version",
        "Approve a pending skill version (admin session only)",
        { version_id: z.number(), make_current: z.boolean().default(true) },
        async ({ version_id, make_current }) => {
          ctx.usageRow(tokenId, "skills_approve_version");
          const res = cat.reviewVersion(version_id, "approve", { makeCurrent: make_current });
          if (!res.ok) return mcpError(res.error);
          return mcpText(`Version ${version_id} approved.`);
        },
      );
    }
  }

  return server;
}

export function registerMcp(app: FastifyInstance, ctx: HubContext) {
  app.all("/mcp", async (req, reply) => {
    const actor = resolveActor(ctx, req, { allowQueryToken: true });
    if (!actor) {
      return reply.code(401).send({
        error: "unauthorized: pass a client token as Authorization: Bearer ct_... or ?token=",
      });
    }

    const server = buildMcpServer(ctx, actor);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless: data is scoped per request anyway
      enableJsonResponse: true,
    });
    reply.hijack();
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
}
