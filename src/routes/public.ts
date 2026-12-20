import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  resolveVisibleSkills,
  getResolved,
  listVersionFiles,
  getVersionFile,
  isVersionAllowedByPin,
  type ResolvedSkill,
} from "../skills/service.ts";
import { resolveActor, type Actor } from "../auth.ts";
import { db, usageRow } from "../db.ts";
import { config } from "../config.ts";
import { tarBuffer } from "../tar.ts";
import { gzipSync } from "node:zlib";
import { stringifySkillMarkdown } from "../skills/frontmatter.ts";

export function registerPublicRoutes(app: FastifyInstance) {
  // auth: bearer, ?token=, or session cookie; visibility & pinning enforced via assignments
  function guard(req: any, reply: any): boolean {
    const actor = resolveActor(req, { allowQueryToken: true });
    if (!actor) {
      if (config.PUBLIC_SKILL_ACCESS) return true; // anonymous read allowed for published skills
      reply.code(401).send({ error: "unauthorized" });
      return false;
    }
    req.actor = actor;
    return true;
  }

  // Only a client token is scoped. Human admin/editor/viewer sessions see published skills.
  function tokenIdOf(actor: Actor | undefined): number | null {
    return actor?.kind === "token" ? actor.id : null;
  }

  function findVisibleForToken(tokenId: number, skillName: string): ResolvedSkill | null {
    return resolveVisibleSkills(tokenId).find((s) => s.name === skillName) ?? null;
  }

  function markdown(name: string, description: string, body: string, frontmatter: Record<string, unknown> = {}): string {
    const data: Record<string, unknown> = { ...frontmatter, name, description };
    return stringifySkillMarkdown(body, data);
  }

  function filesFor(name: string, version?: string): { path: string; data: Buffer }[] | null {
    const r = getResolved(name, version);
    if (!r) return null;
    const files = [
      {
        path: `${r.resolved.name}/SKILL.md`,
        data: Buffer.from(markdown(r.resolved.name, r.resolved.description, r.body, r.resolved.frontmatter), "utf8"),
      },
    ];
    for (const f of listVersionFiles(r.resolved.version_id)) {
      const c = getVersionFile(r.resolved.version_id, f.path);
      if (c) files.push({ path: `${r.resolved.name}/${f.path}`, data: Buffer.from(c.content) });
    }
    return files;
  }

  app.get("/s/:name/SKILL.md", async (req, reply) => {
    if (!guard(req, reply)) return;
    const { name } = z.object({ name: z.string() }).parse((req as any).params);
    const actor = (req as any).actor as Actor | undefined;
    const tokId = tokenIdOf(actor);
    let targetVersion: string | undefined;
    if (tokId !== null) {
      const vis = findVisibleForToken(tokId, name);
      if (!vis) return reply.code(403).send({ error: "skill not assigned to this token" });
      targetVersion = vis.semver;
    }
    const r = getResolved(name, targetVersion);
    if (!r) return reply.code(404).send({ error: "not found" });
    if (tokId !== null) usageRow(tokId, "http.get_skill", name, r.resolved.semver);
    reply.header("content-type", "text/markdown; charset=utf-8");
    return markdown(r.resolved.name, r.resolved.description, r.body, r.resolved.frontmatter);
  });

  app.get("/s/:name/:semver/SKILL.md", async (req, reply) => {
    if (!guard(req, reply)) return;
    const { name, semver } = z.object({ name: z.string(), semver: z.string() }).parse((req as any).params);
    const actor = (req as any).actor as Actor | undefined;
    const tokId = tokenIdOf(actor);
    if (tokId !== null) {
      const vis = findVisibleForToken(tokId, name);
      if (!vis) return reply.code(403).send({ error: "skill not assigned" });
      if (!isVersionAllowedByPin(vis.pin, semver)) {
        return reply.code(403).send({ error: `version ${semver} disallowed by pin '${vis.pin}'` });
      }
    }
    const r = getResolved(name, semver);
    if (!r) return reply.code(404).send({ error: "not found" });
    if (tokId !== null) usageRow(tokId, "http.get_skill", name, r.resolved.semver);
    reply.header("content-type", "text/markdown; charset=utf-8");
    return markdown(name, r.resolved.description, r.body, r.resolved.frontmatter);
  });

  app.get("/s/:name.tgz", async (req, reply) => {
    if (!guard(req, reply)) return;
    const { name } = z.object({ name: z.string() }).parse((req as any).params);
    const actor = (req as any).actor as Actor | undefined;
    const tokId = tokenIdOf(actor);
    let targetVersion: string | undefined;
    if (tokId !== null) {
      const vis = findVisibleForToken(tokId, name);
      if (!vis) return reply.code(403).send({ error: "skill not assigned" });
      targetVersion = vis.semver;
    }
    const files = filesFor(name, targetVersion);
    if (!files) return reply.code(404).send({ error: "not found" });
    if (tokId !== null) usageRow(tokId, "http.get_skill_tgz", name, targetVersion);
    reply.header("content-type", "application/gzip");
    return reply.send(gzipSync(tarBuffer(files)));
  });

  // pinned-version tarball — reproducible pulls for the sync CLI
  app.get("/s/:name/:semver.tgz", async (req, reply) => {
    if (!guard(req, reply)) return;
    const { name, semver } = z.object({ name: z.string(), semver: z.string() }).parse((req as any).params);
    const actor = (req as any).actor as Actor | undefined;
    const tokId = tokenIdOf(actor);
    if (tokId !== null) {
      const vis = findVisibleForToken(tokId, name);
      if (!vis) return reply.code(403).send({ error: "skill not assigned" });
      if (!isVersionAllowedByPin(vis.pin, semver)) {
        return reply.code(403).send({ error: `version ${semver} disallowed by pin '${vis.pin}'` });
      }
    }
    const files = filesFor(name, semver);
    if (!files) return reply.code(404).send({ error: "not found" });
    if (tokId !== null) usageRow(tokId, "http.get_skill_tgz", name, semver);
    reply.header("content-type", "application/gzip");
    return reply.send(gzipSync(tarBuffer(files)));
  });

  app.get("/c/:collection.tgz", async (req, reply) => {
    if (!guard(req, reply)) return;
    const { collection } = z.object({ collection: z.string() }).parse((req as any).params);
    const actor = (req as any).actor as Actor | undefined;
    const tokId = tokenIdOf(actor);
    const col = db.prepare("SELECT id FROM collections WHERE name = ?").get(collection) as any;
    if (!col) return reply.code(404).send({ error: "collection not found" });
    const names = (
      db
        .prepare(
          "SELECT s.name FROM collection_items ci JOIN skills s ON s.id = ci.skill_id WHERE ci.collection_id = ? AND s.status = 'published' ORDER BY s.name",
        )
        .all(col.id) as any[]
    ).map((r) => r.name);
    const files: { path: string; data: Buffer }[] = [];
    if (tokId !== null) {
      const visibleMap = new Map(resolveVisibleSkills(tokId).map((s) => [s.name, s]));
      const allowedNames = names.filter((n) => visibleMap.has(n));
      if (allowedNames.length === 0) {
        return reply.code(403).send({ error: "collection not assigned to this token" });
      }
      for (const n of allowedNames) {
        const vis = visibleMap.get(n)!;
        const f = filesFor(n, vis.semver);
        if (f) files.push(...f);
      }
      usageRow(tokId, "http.get_collection_tgz", collection);
    } else {
      for (const n of names) {
        const f = filesFor(n);
        if (f) files.push(...f);
      }
    }
    if (files.length === 0) return reply.code(404).send({ error: "collection empty or not found" });
    reply.header("content-type", "application/gzip");
    return reply.send(gzipSync(tarBuffer(files)));
  });
}
