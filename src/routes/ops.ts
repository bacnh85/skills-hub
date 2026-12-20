import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../db.ts";
import {
  importFromUrl,
  previewImport,
  checkSourceUpdates,
  syncSource,
  syncSingleSkill,
  normalizeNamePrefix,
  resolveSourceAuthor,
  findExistingSourceByUrl,
} from "../ingest/import.ts";
import { parseSource } from "../ingest/fetchers.ts";
import { computeVersionContentHash } from "../skills/service.ts";
import { requireAdmin, requireEditor, isAdmin, auditActor, type Actor } from "../auth.ts";
import { runChat, parseProposals } from "../ai/chat.ts";

function actorOf(req: any): Actor {
  return req.actor as Actor;
}

export function registerOpsRoutes(app: FastifyInstance) {
  // ---------- EDITOR + ADMIN: imports, AI chat (private per user), apply proposals ----------
  app.register(async (scope) => {
    scope.addHook("preHandler", requireEditor);

    // dry run: fetch + scan, store nothing
    scope.post("/api/import/preview", async (req, reply) => {
      const actor = actorOf(req);
      const p = z
        .object({
          url: z.string().min(4),
          author: z.string().max(64).optional(),
          name_prefix: z.string().max(32).optional(),
          adopt_unlinked: z.boolean().optional(),
        })
        .parse(req.body);
      try {
        const parsed = parseSource(p.url);
        if (parsed.kind === "local" && !isAdmin(actor)) {
          return reply.code(403).send({ error: "local path import is restricted to admins" });
        }
        return await previewImport(p.url, {
          author: p.author,
          namePrefix: p.name_prefix,
          adoptUnlinked: p.adopt_unlinked,
        });
      } catch (e: any) {
        return reply.code(400).send({ error: String(e.message) });
      }
    });

    scope.post("/api/import/run", async (req, reply) => {
      const actor = actorOf(req);
      const parsedBody = z
        .object({
          url: z.string().min(4),
          skills: z.array(z.string().min(1)).min(1).optional(),
          author: z.string().max(64).optional(),
          name_prefix: z.string().max(32).optional(),
          sync_mode: z.enum(["all", "selected"]).optional(),
          require_approval: z.boolean().optional(),
          adopt_unlinked: z.boolean().optional(),
          auto_refresh_hours: z.number().int().min(1).nullable().optional(),
        })
        .safeParse(req.body);
      if (!parsedBody.success) return reply.code(400).send({ error: parsedBody.error.issues[0]?.message ?? "invalid body" });
      const p = parsedBody.data;
      if (p.auto_refresh_hours != null && !isAdmin(actor)) {
        return reply.code(403).send({ error: "auto-refresh schedules are restricted to admins" });
      }
      try {
        const parsedSrc = parseSource(p.url);
        if (parsedSrc.kind === "local" && !isAdmin(actor)) {
          return reply.code(403).send({ error: "local path import is restricted to admins" });
        }
        const existingSrc = findExistingSourceByUrl(p.url);
        const attemptsPolicyChange =
          p.author !== undefined ||
          p.name_prefix !== undefined ||
          p.sync_mode !== undefined ||
          p.require_approval !== undefined ||
          p.auto_refresh_hours !== undefined;
        if (existingSrc && !isAdmin(actor) && attemptsPolicyChange) {
          return reply.code(403).send({ error: "modifying existing source settings is restricted to admins" });
        }
        const actorKind: "admin" | "user" = actor.kind === "user" ? "user" : "admin";
        return await importFromUrl(p.url, actor.id, p.skills, {
          author: p.author,
          namePrefix: p.name_prefix,
          syncMode: p.sync_mode,
          requireApproval: p.require_approval,
          adoptUnlinked: p.adopt_unlinked,
          autoRefreshHours: isAdmin(actor) ? p.auto_refresh_hours : undefined,
          allowPolicyUpdate: isAdmin(actor),
          actor: { kind: actorKind, id: actor.id },
        });
      } catch (e: any) {
        return reply.code(400).send({ error: String(e.message) });
      }
    });

    // Sources read / check / manual sync (Editor + Admin)
    scope.get("/api/sources", async (req) => {
      const actor = actorOf(req);
      const rows = db
        .prepare(
          `SELECT src.*,
             (SELECT COUNT(*) FROM skills s WHERE s.source_id = src.id) AS skill_count,
             (SELECT COUNT(*) FROM skills s WHERE s.source_id = src.id AND s.upstream_status = 'removed') AS removed_count,
             (SELECT COUNT(*) FROM skill_versions v JOIN skills s ON s.id = v.skill_id WHERE s.source_id = src.id AND v.status = 'pending') AS pending_count
           FROM sources src
           ORDER BY src.id DESC`,
        )
        .all() as any[];
      if (isAdmin(actor)) return rows;
      return rows.map((r) => (r.kind === "local" ? { ...r, url: "(local source — admin only)" } : r));
    });

    scope.post("/api/sources/:id/check", async (req, reply) => {
      const actor = actorOf(req);
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const src = db.prepare("SELECT * FROM sources WHERE id = ?").get(id) as any;
      if (!src) return reply.code(404).send({ error: "not found" });
      if (src.kind === "local" && !isAdmin(actor)) {
        return reply.code(403).send({ error: "local path sync is restricted to admins" });
      }
      try {
        return await checkSourceUpdates(id);
      } catch (e: any) {
        return reply.code(400).send({ error: String(e.message) });
      }
    });

    scope.post("/api/sources/:id/run", async (req, reply) => {
      const actor = actorOf(req);
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const p = z
        .object({
          skills: z.array(z.string().min(1)).min(1).optional(),
          adopt_unlinked: z.boolean().optional(),
        })
        .parse((req as any).body ?? {});
      const src = db.prepare("SELECT * FROM sources WHERE id = ?").get(id) as any;
      if (!src) return reply.code(404).send({ error: "not found" });
      if (src.kind === "local" && !isAdmin(actor)) {
        return reply.code(403).send({ error: "local path sync is restricted to admins" });
      }
      try {
        const actorKind: "admin" | "user" = actor.kind === "user" ? "user" : "admin";
        return await syncSource(id, actor.id, {
          only: p.skills,
          adoptUnlinked: p.adopt_unlinked,
          actor: { kind: actorKind, id: actor.id },
        });
      } catch (e: any) {
        return reply.code(400).send({ error: String(e.message) });
      }
    });

    scope.post("/api/skills/:name/sync", async (req, reply) => {
      const actor = actorOf(req);
      const { name } = z.object({ name: z.string().min(1) }).parse((req as any).params);
      const s = db.prepare("SELECT source_id FROM skills WHERE name = ?").get(name) as { source_id: number | null } | undefined;
      if (!s) return reply.code(404).send({ error: `skill '${name}' not found` });
      if (!s.source_id) return reply.code(400).send({ error: `skill '${name}' is not linked to an upstream source` });
      const src = db.prepare("SELECT kind FROM sources WHERE id = ?").get(s.source_id) as { kind: string } | undefined;
      if (src?.kind === "local" && !isAdmin(actor)) {
        return reply.code(403).send({ error: "local path sync is restricted to admins" });
      }
      try {
        const actorKind: "admin" | "user" = actor.kind === "user" ? "user" : "admin";
        return await syncSingleSkill(name, actor.id, { kind: actorKind, id: actor.id });
      } catch (e: any) {
        const msg = String(e.message);
        const code = msg.includes("not found") ? 404 : 400;
        return reply.code(code).send({ error: msg });
      }
    });

    // ---------- AI chat (sessions scoped privately per user) ----------
    const CONTEXT_TURNS = 20;
    const sessionIdSchema = z.string().min(8).max(64);
    const ownerClause = (actor: Actor): { sql: string; args: any[] } =>
      actor.kind === "user" ? { sql: "user_id = ?", args: [actor.id] } : { sql: "user_id IS NULL", args: [] };

    const wireMessages = (actor: Actor, sessionId: string) => {
      const o = ownerClause(actor);
      return (
        db
          .prepare(`SELECT role, content FROM chat_messages WHERE session_id = ? AND ${o.sql} ORDER BY id DESC LIMIT ?`)
          .all(sessionId, ...o.args, CONTEXT_TURNS) as any[]
      )
        .reverse()
        .map((r) => ({ role: r.role as "user" | "assistant", content: r.content }));
    };

    scope.post("/api/ai/chat", async (req, reply) => {
      const actor = actorOf(req);
      const parsed = z
        .object({
          session_id: z.string().min(8).max(64).optional(),
          message: z.string().min(1).max(32000),
        })
        .safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid body" });
      const p = parsed.data;
      const sessionId = p.session_id;
      const userId = actor.kind === "user" ? actor.id : null;
      const context = sessionId
        ? [...wireMessages(actor, sessionId), { role: "user" as const, content: p.message }]
        : [{ role: "user" as const, content: p.message }];
      try {
        const { reply: text, reasoning } = await runChat(context);
        const proposals = parseProposals(text);
        let messageId: number | null = null;
        if (sessionId) {
          db.prepare("INSERT INTO chat_messages (session_id, user_id, role, content) VALUES (?,?,?,?)").run(sessionId, userId, "user", p.message);
          const r = db
            .prepare("INSERT INTO chat_messages (session_id, user_id, role, content, reasoning, proposals_json) VALUES (?,?,?,?,?,?)")
            .run(
              sessionId,
              userId,
              "assistant",
              text,
              reasoning ?? null,
              proposals.length ? JSON.stringify(proposals.map((pr) => ({ ...pr, applied: false }))) : null,
            );
          messageId = Number(r.lastInsertRowid);
        }
        auditActor(actor, "ai.chat", { session_id: sessionId ?? null, turns: 1 });
        return { reply: text, ...(reasoning ? { reasoning } : {}), proposals, message_id: messageId };
      } catch (e: any) {
        return reply.code(502).send({ error: String(e.message) });
      }
    });

    scope.get("/api/ai/chat/sessions", async (req) => {
      const o = ownerClause(actorOf(req));
      return db
        .prepare(
          `SELECT session_id,
                  substr(MIN(CASE WHEN role='user' THEN content END), 1, 60) AS title,
                  COUNT(*) AS messages, MAX(created_at) AS last_at
           FROM chat_messages
           WHERE ${o.sql}
           GROUP BY session_id ORDER BY MAX(id) DESC LIMIT 30`,
        )
        .all(...o.args);
    });

    scope.get("/api/ai/chat/sessions/:id", async (req, reply) => {
      const parsed = sessionIdSchema.safeParse((req as any).params.id);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid id" });
      const id = parsed.data;
      const o = ownerClause(actorOf(req));
      const rows = db
        .prepare(`SELECT id, role, content, reasoning, proposals_json FROM chat_messages WHERE session_id = ? AND ${o.sql} ORDER BY id ASC LIMIT 200`)
        .all(id, ...o.args) as any[];
      if (!rows.length) return reply.code(404).send({ error: "session not found" });
      return {
        session_id: id,
        messages: rows.map((r) => ({
          id: r.id,
          role: r.role,
          content: r.content,
          reasoning: r.reasoning,
          proposals: r.proposals_json ? JSON.parse(r.proposals_json) : [],
        })),
      };
    });

    scope.delete("/api/ai/chat/sessions/:id", async (req, reply) => {
      const actor = actorOf(req);
      const parsed = sessionIdSchema.safeParse((req as any).params.id);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid id" });
      const id = parsed.data;
      const o = ownerClause(actor);
      db.prepare(`DELETE FROM chat_messages WHERE session_id = ? AND ${o.sql}`).run(id, ...o.args);
      auditActor(actor, "ai.chat.session.delete", { session_id: id });
      return { ok: true };
    });

    scope.put("/api/ai/chat/messages/:id/proposals", async (req, reply) => {
      const actor = actorOf(req);
      const parsedId = z.coerce.number().safeParse((req as any).params.id);
      if (!parsedId.success) return reply.code(400).send({ error: "invalid message id" });
      const id = parsedId.data;
      const parsed = z
        .object({
          proposals: z
            .array(
              z.object({
                action: z.enum(["set_category", "set_status", "set_tags", "set_description"]),
                skill: z.string().min(1),
                category: z.string().optional(),
                create: z.boolean().optional(),
                status: z.string().optional(),
                tags: z.array(z.string()).optional(),
                description: z.string().max(1024).optional(),
                applied: z.boolean().optional(),
              }),
            )
            .max(50),
        })
        .safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid body" });
      const o = ownerClause(actor);
      const row = db.prepare(`SELECT id FROM chat_messages WHERE id = ? AND ${o.sql}`).get(id, ...o.args);
      if (!row) return reply.code(404).send({ error: "message not found" });
      db.prepare("UPDATE chat_messages SET proposals_json = ? WHERE id = ?").run(JSON.stringify(parsed.data.proposals), id);
      auditActor(actor, "ai.chat.proposals.update", { message_id: id });
      return { ok: true };
    });

    // apply an AI suggestion through normal REST semantics (AI never mutates directly)
    scope.post("/api/ai/apply/categorize", async (req, reply) => {
      const p = z.object({ skill: z.string(), category: z.string(), create: z.boolean().default(false) }).parse(req.body);
      let cat = db.prepare("SELECT id FROM categories WHERE name = ?").get(p.category) as any;
      if (!cat) {
        if (!p.create) return reply.code(404).send({ error: `category '${p.category}' does not exist (pass create:true to make it)` });
        const r = db.prepare("INSERT INTO categories (name) VALUES (?)").run(p.category);
        cat = { id: Number(r.lastInsertRowid) };
      }
      db.prepare("UPDATE skills SET category_id = ?, category_overridden = 1 WHERE name = ?").run(cat.id, p.skill);
      auditActor(actorOf(req), "ai.apply.categorize", p);
      return { ok: true };
    });

    scope.post("/api/ai/apply/description", async (req, reply) => {
      const p = z.object({ version_id: z.number(), description: z.string().min(1).max(1024) }).parse(req.body);
      const v = db.prepare("SELECT id, frontmatter_json FROM skill_versions WHERE id = ?").get(p.version_id) as any;
      if (!v) return reply.code(404).send({ error: "version not found" });
      const fm = JSON.parse(v.frontmatter_json);
      fm.description = p.description;
      db.prepare("UPDATE skill_versions SET frontmatter_json = ? WHERE id = ?").run(JSON.stringify(fm), p.version_id);
      const newHash = computeVersionContentHash(p.version_id);
      if (newHash) {
        db.prepare("UPDATE skill_versions SET content_hash = ? WHERE id = ?").run(newHash, p.version_id);
      }
      auditActor(actorOf(req), "ai.apply.description", { version_id: p.version_id });
      return { ok: true };
    });
  });

  // ---------- ADMIN ONLY: source config/delete & batch AI jobs ----------
  app.register(async (scope) => {
    scope.addHook("preHandler", requireAdmin);

    scope.post("/api/sources", async (req, reply) => {
      const p = z
        .object({
          url: z.string().min(4),
          author: z.string().max(64).optional(),
          name_prefix: z.string().max(32).optional(),
          sync_mode: z.enum(["all", "selected"]).default("all"),
          require_approval: z.boolean().default(false),
          auto_refresh_hours: z.number().int().min(1).nullable().default(null),
        })
        .parse(req.body);
      const parsed = parseSource(p.url);
      const existing = db.prepare("SELECT id FROM sources WHERE canonical_key = ? OR url = ?").get(parsed.canonicalKey, p.url) as any;
      if (existing) {
        return reply.code(409).send({ error: "source already exists", id: existing.id });
      }
      const author = resolveSourceAuthor(parsed, p.author);
      const prefix = normalizeNamePrefix(p.name_prefix);
      const r = db
        .prepare(
          `INSERT INTO sources (
            url, kind, canonical_key, author, ref, subpath, name_prefix, sync_mode, require_approval, auto_refresh_hours
          ) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          p.url,
          parsed.kind,
          parsed.canonicalKey,
          author,
          parsed.ref ?? null,
          parsed.subpath ?? null,
          prefix,
          p.sync_mode,
          p.require_approval ? 1 : 0,
          p.auto_refresh_hours,
        );
      auditActor(actorOf(req), "source.create", { url: p.url, kind: parsed.kind, author });
      reply.code(201);
      return { id: Number(r.lastInsertRowid), kind: parsed.kind, author, name_prefix: prefix };
    });

    scope.patch("/api/sources/:id", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const p = z
        .object({
          author: z.string().max(64).nullable().optional(),
          name_prefix: z.string().max(32).optional(),
          sync_mode: z.enum(["all", "selected"]).optional(),
          require_approval: z.boolean().optional(),
          auto_refresh_hours: z.number().int().min(1).nullable().optional(),
          enabled: z.boolean().optional(),
        })
        .parse(req.body ?? {});
      const src = db.prepare("SELECT * FROM sources WHERE id = ?").get(id) as any;
      if (!src) return reply.code(404).send({ error: "not found" });
      const parsed = parseSource(src.url);
      if (p.author !== undefined) {
        const author = p.author ? resolveSourceAuthor(parsed, p.author) : resolveSourceAuthor(parsed, undefined);
        db.prepare("UPDATE sources SET author = ? WHERE id = ?").run(author, id);
      }
      if (p.name_prefix !== undefined) {
        db.prepare("UPDATE sources SET name_prefix = ? WHERE id = ?").run(normalizeNamePrefix(p.name_prefix), id);
      }
      if (p.sync_mode !== undefined) {
        db.prepare("UPDATE sources SET sync_mode = ? WHERE id = ?").run(p.sync_mode, id);
      }
      if (p.require_approval !== undefined) {
        db.prepare("UPDATE sources SET require_approval = ? WHERE id = ?").run(p.require_approval ? 1 : 0, id);
      }
      if (p.auto_refresh_hours !== undefined) {
        db.prepare("UPDATE sources SET auto_refresh_hours = ? WHERE id = ?").run(p.auto_refresh_hours, id);
      }
      if (p.enabled !== undefined) {
        db.prepare("UPDATE sources SET enabled = ? WHERE id = ?").run(p.enabled ? 1 : 0, id);
      }
      auditActor(actorOf(req), "source.update", { id, ...p });
      return db.prepare("SELECT * FROM sources WHERE id = ?").get(id);
    });

    scope.delete("/api/sources/:id", async (req) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      db.prepare("DELETE FROM sources WHERE id = ?").run(id);
      auditActor(actorOf(req), "source.delete", { id });
      return { ok: true };
    });

    scope.post("/api/ai/jobs", async (req, reply) => {
      const p = z
        .object({ kind: z.enum(["categorize", "dedupe_review", "improve_descriptions"]), params: z.record(z.any()).default({}) })
        .parse(req.body);
      const r = db.prepare("INSERT INTO ai_jobs (kind, params_json) VALUES (?,?)").run(p.kind, JSON.stringify(p.params));
      auditActor(actorOf(req), "ai.job.enqueue", { kind: p.kind });
      reply.code(201);
      return { id: Number(r.lastInsertRowid), status: "queued" };
    });

    scope.get("/api/ai/jobs", async () =>
      db.prepare("SELECT id, kind, status, error, created_at FROM ai_jobs ORDER BY id DESC LIMIT 50").all(),
    );

    scope.get("/api/ai/jobs/:id", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const job = db.prepare("SELECT * FROM ai_jobs WHERE id = ?").get(id) as any;
      if (!job) return reply.code(404).send({ error: "not found" });
      return { ...job, params: JSON.parse(job.params_json ?? "{}"), result: job.result_json ? JSON.parse(job.result_json) : null };
    });
  });
}
