import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  catalogErrorHttpStatus,
  type CatalogError,
} from "../skills/catalog.ts";
import { resolveActor, type Actor } from "../auth.ts";
import { tarBuffer } from "../tar.ts";
import { gzipSync } from "node:zlib";
import type { HubContext } from "../hub.ts";

function sendCatalogError(reply: any, error: CatalogError) {
  return reply.code(catalogErrorHttpStatus(error.code)).send({
    error: error.message,
    ...(error.code === "validation" && error.lint ? { lint: error.lint } : {}),
  });
}

export function registerPublicRoutes(app: FastifyInstance, ctx: HubContext) {
  const actorFromReq = (req: any): Actor | null => {
    const actor = resolveActor(ctx, req, { allowQueryToken: true });
    if (actor) req.actor = actor;
    return actor;
  };

  // Structured skill index for CLI sync (replaces MCP prose parsing)
  app.get("/s/index.json", async (req, reply) => {
    const actor = actorFromReq(req);
    const res = ctx.catalog.for(actor).listVisible();
    if (!res.ok) return sendCatalogError(reply, res.error);
    if (actor?.kind === "token") ctx.usageRow(actor.id, "http.list_skills");
    return res.value.map((s) => ({
      name: s.name,
      version: s.semver,
      description: s.description,
      category: s.category,
      pin: s.pin,
    }));
  });

  // Structured publish endpoint for CLI push (strictly Bearer-only)
  app.post("/s/:name/versions", async (req, reply) => {
    const { name } = z.object({ name: z.string().min(1) }).parse((req as any).params);
    const actor = resolveActor(ctx, req, { allowQueryToken: false, allowCookie: false });
    if (!actor) return reply.code(401).send({ error: "unauthorized" });
    (req as any).actor = actor;
    const p = z
      .object({
        description: z.string().min(1),
        body_md: z.string().min(1),
        version: z.string().min(1).optional(),
        files: z.array(z.object({ path: z.string(), content: z.string() })).default([]),
      })
      .safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? "invalid body" });
    const res = ctx.catalog.for(actor).publish({
      skillName: name,
      semver: p.data.version,
      body: p.data.body_md,
      frontmatter: { description: p.data.description },
      files: p.data.files,
      createIfMissing: true,
    });
    if (!res.ok) {
      if (res.error.code === "forbidden" && actor?.kind === "token") {
        ctx.usageRow(actor.id, "http.publish:denied", name);
      }
      return sendCatalogError(reply, res.error);
    }
    if (actor?.kind === "token") ctx.usageRow(actor.id, "http.publish", name, res.value.semver);
    reply.code(201);
    return {
      skill_id: res.value.skillId,
      version_id: res.value.versionId,
      semver: res.value.semver,
      status: res.value.status,
      lint: res.value.lint,
    };
  });

  app.get("/s/:name/SKILL.md", async (req, reply) => {
    const { name } = z.object({ name: z.string() }).parse((req as any).params);
    const actor = actorFromReq(req);
    const res = ctx.catalog.for(actor).getPublishedSkill(name);
    if (!res.ok) return sendCatalogError(reply, res.error);
    if (actor?.kind === "token") ctx.usageRow(actor.id, "http.get_skill", name, res.value.skill.semver);
    reply.header("content-type", "text/markdown; charset=utf-8");
    return res.value.markdown;
  });

  app.get("/s/:name/:semver/SKILL.md", async (req, reply) => {
    const { name, semver } = z.object({ name: z.string(), semver: z.string() }).parse((req as any).params);
    const actor = actorFromReq(req);
    const res = ctx.catalog.for(actor).getPublishedSkill(name, semver);
    if (!res.ok) return sendCatalogError(reply, res.error);
    if (actor?.kind === "token") ctx.usageRow(actor.id, "http.get_skill", name, res.value.skill.semver);
    reply.header("content-type", "text/markdown; charset=utf-8");
    return res.value.markdown;
  });

  app.get("/s/:name.tgz", async (req, reply) => {
    const { name } = z.object({ name: z.string() }).parse((req as any).params);
    const actor = actorFromReq(req);
    const res = ctx.catalog.for(actor).getBundleFiles(name);
    if (!res.ok) return sendCatalogError(reply, res.error);
    if (actor?.kind === "token") ctx.usageRow(actor.id, "http.get_skill_tgz", name, res.value.skill.semver);
    reply.header("content-type", "application/gzip");
    return reply.send(gzipSync(tarBuffer(res.value.files)));
  });

  // pinned-version tarball — reproducible pulls for the sync CLI
  app.get("/s/:name/:semver.tgz", async (req, reply) => {
    const { name, semver } = z.object({ name: z.string(), semver: z.string() }).parse((req as any).params);
    const actor = actorFromReq(req);
    const res = ctx.catalog.for(actor).getBundleFiles(name, semver);
    if (!res.ok) return sendCatalogError(reply, res.error);
    if (actor?.kind === "token") ctx.usageRow(actor.id, "http.get_skill_tgz", name, res.value.skill.semver);
    reply.header("content-type", "application/gzip");
    return reply.send(gzipSync(tarBuffer(res.value.files)));
  });

  app.get("/c/:collection.tgz", async (req, reply) => {
    const { collection } = z.object({ collection: z.string() }).parse((req as any).params);
    const actor = actorFromReq(req);
    const res = ctx.catalog.for(actor).getCollectionBundleFiles(collection);
    if (!res.ok) return sendCatalogError(reply, res.error);
    if (actor?.kind === "token") ctx.usageRow(actor.id, "http.get_collection_tgz", collection);
    reply.header("content-type", "application/gzip");
    return reply.send(gzipSync(tarBuffer(res.value.files)));
  });
}
