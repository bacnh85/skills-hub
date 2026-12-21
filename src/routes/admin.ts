import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db, genToken, sha256 } from "../db.ts";
import { requireHuman, requireEditor, requireAdmin, isAdmin, isEditorOrAdmin, auditActor, type Actor } from "../auth.ts";
import {
  publishVersion,
  approveVersion,
  rejectVersion,
  listVersionFiles,
  getVersionFile,
  computeVersionContentHash,
} from "../skills/service.ts";
import { deleteSkills, undoDelete, normalizeTag, mergeSkillTags } from "../skills/manage.ts";
import { config, getSetting, setSetting, aiConfig, oidcConfig, effectiveBaseUrl, timezoneConfig, normalizeTimeZone } from "../config.ts";
import { testOidcDiscovery } from "../oidc.ts";
import { applyGroupDefaultsToToken } from "./auth.ts";

const body200 = "This is placeholder body content for a new skill. Replace with real instructions before publishing.\n".repeat(5);

function actorOf(req: any): Actor {
  return req.actor as Actor;
}

function actorAuditKind(actor: Actor): "admin" | "user" {
  return actor.kind === "user" ? "user" : "admin";
}

function ownsToken(actor: Actor, tok: { owner_user_id: number | null }): boolean {
  if (isAdmin(actor)) return true;
  return actor.kind === "user" && tok.owner_user_id === actor.id;
}

export function registerAdminRoutes(app: FastifyInstance) {
  // ---------- READ + SELF-SERVICE (viewer / editor / admin; client tokens forbidden) ----------
  app.register(async (scope) => {
    scope.addHook("preHandler", requireHuman);

    scope.get("/api/categories", async () =>
      db.prepare("SELECT * FROM categories ORDER BY name").all(),
    );

    scope.get("/api/tags", async () =>
      db
        .prepare(
          `SELECT t.id, t.name, COUNT(st.skill_id) AS skill_count
           FROM tags t LEFT JOIN skill_tags st ON st.tag_id = t.id
           GROUP BY t.id ORDER BY t.name`,
        )
        .all(),
    );

    scope.get("/api/collections", async () => {
      const cols = db.prepare("SELECT * FROM collections ORDER BY name").all() as any[];
      for (const c of cols) {
        c.skill_ids = (db.prepare("SELECT skill_id FROM collection_items WHERE collection_id = ?").all(c.id) as any[]).map(
          (r) => r.skill_id,
        );
      }
      return cols;
    });

    scope.get("/api/skills", async (req) => {
      const actor = actorOf(req);
      const q = z
        .object({
          status: z.string().optional(),
          category_id: z.coerce.number().optional(),
          source_id: z.coerce.number().optional(),
          tag: z.string().optional(),
          q: z.string().optional(),
        })
        .parse((req as any).query);
      let sql = `SELECT s.id, s.name, s.status, s.source, s.category_id, s.owner_user_id, c.name AS category, s.security_flags_json,
        s.source_id, src.url AS source_url, src.author AS source_author, src.kind AS source_kind,
        s.upstream_path, s.upstream_url, s.upstream_commit, s.upstream_content_hash, s.upstream_status,
        s.current_version_id, v.semver AS current_semver, v.content_hash AS current_content_hash,
        json_extract(v.frontmatter_json, '$.description') AS description, s.updated_at
        FROM skills s
        LEFT JOIN categories c ON c.id = s.category_id
        LEFT JOIN sources src ON src.id = s.source_id
        LEFT JOIN skill_versions v ON v.id = s.current_version_id WHERE 1=1`;
      const args: any[] = [];
      if (!isEditorOrAdmin(actor)) {
        // Viewers only see published skills
        sql += " AND s.status = 'published'";
      } else if (q.status) {
        sql += " AND s.status = ?";
        args.push(q.status);
      }
      if (q.category_id) {
        sql += " AND s.category_id = ?";
        args.push(q.category_id);
      }
      if (q.source_id) {
        sql += " AND s.source_id = ?";
        args.push(q.source_id);
      }
      if (q.q) {
        sql += " AND s.name LIKE ?";
        args.push(`%${q.q}%`);
      }
      if (q.tag) {
        sql += " AND s.id IN (SELECT st.skill_id FROM skill_tags st JOIN tags t ON t.id = st.tag_id WHERE t.name = ?)";
        args.push(q.tag.toLowerCase());
      }
      sql += " ORDER BY s.name";
      const rows = db.prepare(sql).all(...args) as any[];
      if (rows.length === 0) return rows;
      const tagRows = db
        .prepare(
          `SELECT st.skill_id, t.name FROM skill_tags st JOIN tags t ON t.id = st.tag_id
           WHERE st.skill_id IN (${rows.map(() => "?").join(",")}) ORDER BY t.name`,
        )
        .all(...rows.map((r) => r.id)) as any[];
      const bySkill = new Map<number, string[]>();
      for (const t of tagRows) {
        if (!bySkill.has(t.skill_id)) bySkill.set(t.skill_id, []);
        bySkill.get(t.skill_id)!.push(t.name);
      }
      return rows.map((r) => {
        const curHash = r.current_content_hash ?? (r.current_version_id && r.source_id != null && r.upstream_content_hash ? computeVersionContentHash(r.current_version_id) : null);
        const local_modified = Boolean(
          r.source_id != null &&
            r.upstream_content_hash &&
            curHash &&
            curHash !== r.upstream_content_hash,
        );
        const { upstream_content_hash: _drop, current_content_hash: _drop2, source_kind: srcKind, ...rest } = r;
        const safeSourceUrl = !isAdmin(actor) && srcKind === "local" ? null : rest.source_url;
        return { ...rest, source_url: safeSourceUrl, tags: bySkill.get(r.id) ?? [], local_modified };
      });
    });

    scope.get("/api/skills/:name", async (req, reply) => {
      const actor = actorOf(req);
      const { name } = z.object({ name: z.string() }).parse((req as any).params);
      const s = db
        .prepare(
          `SELECT s.*, c.name AS category, v.semver AS current_semver, u.email AS owner_email
           FROM skills s
           LEFT JOIN categories c ON c.id = s.category_id
           LEFT JOIN skill_versions v ON v.id = s.current_version_id
           LEFT JOIN users u ON u.id = s.owner_user_id
           WHERE s.name = ?`,
        )
        .get(name) as any;
      if (!s) return reply.code(404).send({ error: "not found" });
      if (!isEditorOrAdmin(actor) && s.status !== "published") {
        return reply.code(404).send({ error: "not found" });
      }
      const rawSource = s.source_id
        ? (db.prepare("SELECT * FROM sources WHERE id = ?").get(s.source_id) as any) ?? null
        : null;
      let sourceRecord: any = null;
      if (rawSource) {
        if (isAdmin(actor)) {
          sourceRecord = rawSource;
        } else if (isEditorOrAdmin(actor)) {
          sourceRecord = rawSource.kind === "local" ? { ...rawSource, url: null } : rawSource;
        } else {
          sourceRecord = { id: rawSource.id, kind: rawSource.kind, author: rawSource.author, ref: rawSource.ref };
        }
      }
      const cur = s.current_version_id
        ? (db.prepare("SELECT body, frontmatter_json, lint_report_json, content_hash FROM skill_versions WHERE id = ?").get(s.current_version_id) as any)
        : null;
      const curHash = cur?.content_hash ?? (s.current_version_id && s.source_id != null && s.upstream_content_hash ? computeVersionContentHash(s.current_version_id) : null);
      const local_modified = Boolean(
        s.source_id != null &&
          s.upstream_content_hash &&
          curHash &&
          curHash !== s.upstream_content_hash,
      );
      const tags = (
        db
          .prepare("SELECT t.name FROM skill_tags st JOIN tags t ON t.id = st.tag_id WHERE st.skill_id = ? ORDER BY t.name")
          .all(s.id) as any[]
      ).map((r) => r.name);
      const versions = db
        .prepare(
          `SELECT v.id, v.semver, v.status, v.author_kind, v.author_user_id, u.email AS author_email,
                  v.lint_score, v.source_url, v.created_at
           FROM skill_versions v
           LEFT JOIN users u ON u.id = v.author_user_id
           WHERE v.skill_id = ? ${isEditorOrAdmin(actor) ? "" : "AND v.status = 'approved'"}
           ORDER BY v.created_at DESC, v.id DESC`,
        )
        .all(s.id);
      return {
        ...s,
        source_record: sourceRecord,
        local_modified,
        security_flags: JSON.parse(s.security_flags_json ?? "[]"),
        tags,
        versions,
        current: cur
          ? {
              body: cur.body,
              frontmatter: JSON.parse(cur.frontmatter_json),
              lint_report: JSON.parse(cur.lint_report_json),
              files: listVersionFiles(s.current_version_id),
            }
          : null,
      };
    });

    scope.get("/api/skills/:name/versions/:versionId/files/*", async (req, reply) => {
      const actor = actorOf(req);
      const { name, versionId } = z.object({ name: z.string(), versionId: z.coerce.number() }).parse((req as any).params);
      const path = decodeURIComponent((req as any).params["*"]);
      if (!path || path.includes("..")) return reply.code(400).send({ error: "bad path" });
      const s = db.prepare("SELECT id, status FROM skills WHERE name = ?").get(name) as any;
      if (!s || (!isEditorOrAdmin(actor) && s.status !== "published")) {
        return reply.code(404).send({ error: "skill not found" });
      }
      const v = db.prepare("SELECT skill_id, status FROM skill_versions WHERE id = ?").get(versionId) as any;
      if (!v || v.skill_id !== s.id || (!isEditorOrAdmin(actor) && v.status !== "approved")) {
        return reply.code(404).send({ error: "version not found" });
      }
      const f = getVersionFile(versionId, path);
      if (!f) return reply.code(404).send({ error: "file not found" });
      return { path, content: f.content.toString("utf8"), size: f.content.length };
    });

    // ---------- self-service client tokens ----------
    scope.get("/api/tokens", async (req) => {
      const actor = actorOf(req);
      const sql = isAdmin(actor)
        ? `SELECT t.id, t.name, t.prefix, t.scopes_json, t.owner_user_id, u.email AS owner_email, t.expires_at, t.revoked_at, t.last_used_at, t.created_at
           FROM tokens t LEFT JOIN users u ON u.id = t.owner_user_id
           ORDER BY t.created_at DESC`
        : `SELECT t.id, t.name, t.prefix, t.scopes_json, t.owner_user_id, u.email AS owner_email, t.expires_at, t.revoked_at, t.last_used_at, t.created_at
           FROM tokens t LEFT JOIN users u ON u.id = t.owner_user_id
           WHERE t.owner_user_id = ?
           ORDER BY t.created_at DESC`;
      const rows = (isAdmin(actor) ? db.prepare(sql).all() : db.prepare(sql).all(actor.id)) as any[];
      return rows.map((r) => ({ ...r, scopes: JSON.parse(r.scopes_json) }));
    });

    scope.post("/api/tokens", async (req, reply) => {
      const actor = actorOf(req);
      const p = z
        .object({
          name: z.string().min(1).max(64),
          scopes: z.array(z.enum(["skills:read", "skills:write"])).default(["skills:read"]),
          expires_in_days: z.number().int().min(1).max(3650).nullable().optional(),
        })
        .parse(req.body);
      if (p.scopes.includes("skills:write") && !isEditorOrAdmin(actor)) {
        return reply.code(403).send({ error: "viewer role can only mint skills:read tokens" });
      }
      const token = genToken("ct");
      const ownerUserId = actor.kind === "user" ? actor.id : null;
      let expiresAt: string | null = null;
      if (p.expires_in_days) {
        const expRow = db
          .prepare("SELECT datetime('now', '+' || ? || ' days') AS ts")
          .get(p.expires_in_days) as { ts: string };
        expiresAt = expRow.ts;
      }
      const r = db
        .prepare("INSERT INTO tokens (name, token_hash, prefix, scopes_json, owner_user_id, expires_at) VALUES (?,?,?,?,?,?)")
        .run(p.name, sha256(token), token.slice(0, 8), JSON.stringify(p.scopes), ownerUserId, expiresAt);
      const tokenId = Number(r.lastInsertRowid);
      if (actor.kind === "user" && actor.groups.length > 0) {
        applyGroupDefaultsToToken(tokenId, actor.groups);
      }
      auditActor(actor, "token.create", { name: p.name, scopes: p.scopes, expires_at: expiresAt, token_id: tokenId });
      reply.code(201);
      return { id: tokenId, token, expires_at: expiresAt }; // plaintext shown ONCE
    });

    scope.delete("/api/tokens/:id", async (req, reply) => {
      const actor = actorOf(req);
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const tok = db.prepare("SELECT id, owner_user_id FROM tokens WHERE id = ?").get(id) as any;
      if (!tok) return reply.code(404).send({ error: "token not found" });
      if (!ownsToken(actor, tok)) return reply.code(403).send({ error: "forbidden" });
      db.prepare("UPDATE tokens SET revoked_at = datetime('now') WHERE id = ?").run(id);
      auditActor(actor, "token.revoke", { id });
      return { ok: true };
    });

    scope.delete("/api/tokens/:id/purge", async (req, reply) => {
      const actor = actorOf(req);
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const tok = db.prepare("SELECT revoked_at, owner_user_id FROM tokens WHERE id = ?").get(id) as any;
      if (!tok) return reply.code(404).send({ error: "token not found" });
      if (!ownsToken(actor, tok)) return reply.code(403).send({ error: "forbidden" });
      if (!tok.revoked_at) return reply.code(409).send({ error: "revoke the token before deleting it" });
      db.prepare("DELETE FROM assignments WHERE token_id = ?").run(id);
      db.prepare("DELETE FROM tokens WHERE id = ?").run(id);
      auditActor(actor, "token.purge", { id });
      return { ok: true };
    });

    scope.get("/api/tokens/:id/assignments", async (req, reply) => {
      const actor = actorOf(req);
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const tok = db.prepare("SELECT owner_user_id FROM tokens WHERE id = ?").get(id) as any;
      if (tok && !ownsToken(actor, tok)) return reply.code(403).send({ error: "forbidden" });
      return db
        .prepare(
          `SELECT a.id, a.kind, a.target_id, a.pin,
            CASE a.kind WHEN 'category' THEN (SELECT name FROM categories WHERE id = a.target_id)
                        WHEN 'collection' THEN (SELECT name FROM collections WHERE id = a.target_id)
                        ELSE (SELECT name FROM skills WHERE id = a.target_id) END AS target_name
           FROM assignments a WHERE a.token_id = ? ORDER BY a.kind, a.id`,
        )
        .all(id);
    });

    scope.put("/api/tokens/:id/assignments", async (req, reply) => {
      const actor = actorOf(req);
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const tok = db.prepare("SELECT id, owner_user_id FROM tokens WHERE id = ?").get(id) as any;
      if (!tok) return reply.code(404).send({ error: "token not found" });
      if (!ownsToken(actor, tok)) return reply.code(403).send({ error: "forbidden" });
      const p = z
        .object({
          kind: z.enum(["category", "collection", "skill"]),
          target_id: z.number(),
          pin: z.string().default("latest"),
        })
        .parse(req.body);
      if (!["latest", ""].includes(p.pin) && !p.pin.startsWith("major:") && !p.pin.startsWith("exact:")) {
        if (!/^\d+\.\d+\.\d+$/.test(p.pin)) return reply.code(400).send({ error: "pin must be latest | major:N | exact:X.Y.Z | X.Y.Z" });
      }
      db.prepare(
        "INSERT INTO assignments (token_id, kind, target_id, pin) VALUES (?,?,?,?) ON CONFLICT(token_id, kind, target_id) DO UPDATE SET pin = excluded.pin",
      ).run(id, p.kind, p.target_id, p.pin.startsWith("exact:") || /^\d/.test(p.pin) ? (p.pin.startsWith("exact:") ? p.pin : `exact:${p.pin}`) : p.pin);
      auditActor(actor, "assignment.set", { token_id: id, ...p });
      return { ok: true };
    });

    scope.delete("/api/tokens/:id/assignments/:aid", async (req, reply) => {
      const actor = actorOf(req);
      const { id, aid } = z.object({ id: z.coerce.number(), aid: z.coerce.number() }).parse((req as any).params);
      const tok = db.prepare("SELECT id, owner_user_id FROM tokens WHERE id = ?").get(id) as any;
      if (!tok) return reply.code(404).send({ error: "token not found" });
      if (!ownsToken(actor, tok)) return reply.code(403).send({ error: "forbidden" });
      db.prepare("DELETE FROM assignments WHERE id = ? AND token_id = ?").run(aid, id);
      auditActor(actor, "assignment.delete", { token_id: id, aid });
      return { ok: true };
    });

    scope.get("/api/tokens/:id/preview", async (req, reply) => {
      const actor = actorOf(req);
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const tok = db.prepare("SELECT id, owner_user_id FROM tokens WHERE id = ?").get(id) as any;
      if (!tok) return reply.code(404).send({ error: "token not found" });
      if (!ownsToken(actor, tok)) return reply.code(403).send({ error: "forbidden" });
      const { resolveVisibleSkills } = await import("../skills/service.ts");
      return resolveVisibleSkills(id).map((r) => ({ name: r.name, semver: r.semver, description: r.description, category: r.category, pin: r.pin }));
    });

    // ---------- dashboard ----------
    scope.get("/api/stats", async (req) => {
      const actor = actorOf(req);
      const one = (sql: string, ...args: any[]) => (db.prepare(sql).get(...args) as any).n;
      const myTokens = isAdmin(actor)
        ? one("SELECT COUNT(*) n FROM tokens WHERE revoked_at IS NULL")
        : one("SELECT COUNT(*) n FROM tokens WHERE revoked_at IS NULL AND owner_user_id = ?", actor.id);
      return {
        skills: isEditorOrAdmin(actor) ? one("SELECT COUNT(*) n FROM skills") : one("SELECT COUNT(*) n FROM skills WHERE status = 'published'"),
        published: one("SELECT COUNT(*) n FROM skills WHERE status = 'published'"),
        pending_versions: isAdmin(actor) ? one("SELECT COUNT(*) n FROM skill_versions WHERE status = 'pending'") : 0,
        categories: one("SELECT COUNT(*) n FROM categories"),
        collections: one("SELECT COUNT(*) n FROM collections"),
        tags: one("SELECT COUNT(*) n FROM tags"),
        tokens: myTokens,
        sources: isEditorOrAdmin(actor) ? one("SELECT COUNT(*) n FROM sources WHERE enabled = 1") : 0,
        users: isAdmin(actor) ? one("SELECT COUNT(*) n FROM users WHERE disabled_at IS NULL") : 0,
        ai_configured: Boolean(aiConfig().base_url),
        oidc_enabled: Boolean(oidcConfig().enabled && oidcConfig().issuer && oidcConfig().client_id),
      };
    });

    scope.get("/api/usage", async (req) => {
      const q = z.object({ limit: z.coerce.number().default(50) }).parse((req as any).query);
      return db
        .prepare(
          `SELECT skill_name, COALESCE(skill_version,'—') AS skill_version, COUNT(*) n, MAX(ts) last_used
           FROM usage WHERE skill_name IS NOT NULL AND skill_name NOT LIKE '%:denied'
           GROUP BY skill_name ORDER BY n DESC LIMIT ?`,
        )
        .all(Math.min(q.limit, 500));
    });
  });

  // ---------- EDITOR + ADMIN ----------
  app.register(async (scope) => {
    scope.addHook("preHandler", requireEditor);

    scope.post("/api/tags", async (req, reply) => {
      const p = z.object({ name: z.string().min(1).max(48) }).parse(req.body);
      const name = normalizeTag(p.name);
      if (!name) return reply.code(400).send({ error: "tag needs letters or digits" });
      const existing = db.prepare("SELECT id, name FROM tags WHERE name = ?").get(name) as any;
      if (existing) return existing;
      const r = db.prepare("INSERT INTO tags (name) VALUES (?)").run(name);
      auditActor(actorOf(req), "tag.create", { name });
      reply.code(201);
      return { id: Number(r.lastInsertRowid), name };
    });

    scope.post("/api/categories", async (req, reply) => {
      const p = z.object({ name: z.string().min(1).max(64), description: z.string().default("") }).parse(req.body);
      try {
        const r = db.prepare("INSERT INTO categories (name, description) VALUES (?,?)").run(p.name, p.description);
        auditActor(actorOf(req), "category.create", p);
        reply.code(201);
        return { id: Number(r.lastInsertRowid), ...p };
      } catch {
        return reply.code(409).send({ error: "category exists" });
      }
    });

    scope.post("/api/collections", async (req, reply) => {
      const p = z.object({ name: z.string().min(1).max(64), description: z.string().default(""), skill_ids: z.array(z.number()).default([]) }).parse(req.body);
      try {
        const r = db.prepare("INSERT INTO collections (name, description) VALUES (?,?)").run(p.name, p.description);
        const id = Number(r.lastInsertRowid);
        for (const sid of p.skill_ids)
          db.prepare("INSERT OR IGNORE INTO collection_items (collection_id, skill_id) VALUES (?,?)").run(id, sid);
        auditActor(actorOf(req), "collection.create", p);
        reply.code(201);
        return { id };
      } catch {
        return reply.code(409).send({ error: "collection exists" });
      }
    });

    scope.patch("/api/collections/:id", async (req) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const p = z.object({ name: z.string().min(1).max(64).optional(), description: z.string().optional(), skill_ids: z.array(z.number()).optional() }).parse(req.body);
      if (p.name) db.prepare("UPDATE collections SET name = ? WHERE id = ?").run(p.name, id);
      if (p.description !== undefined) db.prepare("UPDATE collections SET description = ? WHERE id = ?").run(p.description, id);
      if (p.skill_ids) {
        db.prepare("DELETE FROM collection_items WHERE collection_id = ?").run(id);
        for (const sid of p.skill_ids)
          db.prepare("INSERT OR IGNORE INTO collection_items (collection_id, skill_id) VALUES (?,?)").run(id, sid);
      }
      auditActor(actorOf(req), "collection.update", { id, ...p });
      return { ok: true };
    });

    scope.post("/api/skills", async (req, reply) => {
      const actor = actorOf(req);
      const p = z
        .object({
          name: z.string().min(1).max(64),
          category_id: z.number().nullable().optional(),
          description: z.string().min(1),
          body: z.string().default(""),
          files: z.array(z.object({ path: z.string(), content: z.string() })).default([]),
          publish: z.boolean().default(true),
          semver: z.string().default("0.1.0"),
        })
        .parse(req.body);
      const body = p.body.trim() ? p.body : body200;
      const r = publishVersion({
        skillName: p.name,
        semver: p.semver,
        body,
        frontmatter: { description: p.description },
        files: p.files,
        authorKind: "admin",
        authorUserId: actor.kind === "user" ? actor.id : undefined,
        createIfMissing: true,
      });
      if (!r.ok) return reply.code(400).send({ error: r.error, lint: r.lint });
      if (p.category_id) db.prepare("UPDATE skills SET category_id = ? WHERE name = ?").run(p.category_id, p.name);
      if (p.publish) db.prepare("UPDATE skills SET status = 'published' WHERE name = ?").run(p.name);
      else db.prepare("UPDATE skills SET status = 'draft' WHERE name = ?").run(p.name);
      auditActor(actor, "skill.create", { name: p.name, semver: p.semver });
      const s = db.prepare("SELECT id FROM skills WHERE name = ?").get(p.name) as any;
      reply.code(201);
      return { id: s.id, version_id: r.versionId, lint: r.lint };
    });

    scope.patch("/api/skills/:name", async (req, reply) => {
      const actor = actorOf(req);
      const { name } = z.object({ name: z.string() }).parse((req as any).params);
      const p = z
        .object({
          category_id: z.number().nullable().optional(),
          status: z.enum(["draft", "published", "deprecated"]).optional(),
          tags: z.array(z.string().min(1).max(48)).optional(),
        })
        .parse(req.body);
      const s = db.prepare("SELECT id FROM skills WHERE name = ?").get(name) as any;
      if (!s) return reply.code(404).send({ error: "not found" });
      if (p.category_id !== undefined) {
        db.prepare("UPDATE skills SET category_id = ?, category_overridden = 1 WHERE id = ?").run(p.category_id, s.id);
      }
      if (p.status) db.prepare("UPDATE skills SET status = ?, updated_at = datetime('now') WHERE id = ?").run(p.status, s.id);
      if (p.tags) {
        db.prepare("DELETE FROM skill_tags WHERE skill_id = ?").run(s.id);
        mergeSkillTags(s.id, p.tags);
      }
      auditActor(actor, "skill.update", { name, ...p });
      return { ok: true };
    });

    scope.delete("/api/skills/:name/tags/:tag", async (req, reply) => {
      const { name, tag } = z.object({ name: z.string(), tag: z.string() }).parse((req as any).params);
      const s = db.prepare("SELECT id FROM skills WHERE name = ?").get(name) as any;
      if (!s) return reply.code(404).send({ error: "not found" });
      db.prepare("DELETE FROM skill_tags WHERE skill_id = ? AND tag_id = (SELECT id FROM tags WHERE name = ?)").run(s.id, tag.toLowerCase());
      return { ok: true };
    });

    scope.post("/api/skills/:name/versions", async (req, reply) => {
      const actor = actorOf(req);
      const { name } = z.object({ name: z.string() }).parse((req as any).params);
      const p = z
        .object({
          semver: z.string().min(1),
          body: z.string().min(1),
          frontmatter: z.record(z.string(), z.unknown()).optional(),
          files: z.array(z.object({ path: z.string(), content: z.string(), encoding: z.enum(["utf8", "base64"]).default("utf8") })).default([]),
          source_url: z.string().optional(),
        })
        .parse(req.body);
      const r = publishVersion({
        skillName: name,
        semver: p.semver,
        body: p.body,
        frontmatter: p.frontmatter,
        files: p.files.map((f) => ({
          path: f.path,
          content: f.encoding === "base64" ? Buffer.from(f.content, "base64") : f.content,
        })),
        sourceUrl: p.source_url,
        authorKind: "admin",
        authorUserId: actor.kind === "user" ? actor.id : undefined,
      });
      if (!r.ok) return reply.code(400).send({ error: r.error, lint: r.lint });
      reply.code(201);
      return { version_id: r.versionId, lint: r.lint };
    });

    scope.delete("/api/skills/:name", async (req, reply) => {
      const actor = actorOf(req);
      const { name } = (req as any).params as { name: string };
      const s = db.prepare("SELECT owner_user_id FROM skills WHERE name = ?").get(name) as any;
      if (!s) return reply.code(404).send({ error: "not found" });
      if (!isAdmin(actor) && s.owner_user_id !== actor.id) {
        return reply.code(403).send({ error: "only admins or the skill owner can delete this skill" });
      }
      const r = deleteSkills([name], actor.id, actorAuditKind(actor));
      if (r.deleted.length === 0) return reply.code(404).send({ error: "not found" });
      return { ok: true, undo_id: r.undo_id };
    });

    scope.post("/api/skills/delete-batch", async (req, reply) => {
      const actor = actorOf(req);
      const p = z.object({ names: z.array(z.string().min(1)).min(1).max(200) }).parse(req.body);
      if (!isAdmin(actor)) {
        for (const name of p.names) {
          const s = db.prepare("SELECT owner_user_id FROM skills WHERE name = ?").get(name) as any;
          if (s && s.owner_user_id !== actor.id) {
            return reply.code(403).send({ error: `only admins or the owner can delete '${name}'` });
          }
        }
      }
      const r = deleteSkills(p.names, actor.id, actorAuditKind(actor));
      return { ok: true, deleted: r.deleted.length, missing: r.missing, undo_id: r.undo_id };
    });

    scope.post("/api/skills/undo-delete", async (req, reply) => {
      const actor = actorOf(req);
      const { undo_id } = z.object({ undo_id: z.coerce.number() }).parse(req.body ?? {});
      const r = undoDelete(undo_id, actor.id, actorAuditKind(actor));
      if (!r) return reply.code(404).send({ error: "undo window expired" });
      return { ok: true, restored: r.restored, skipped: r.skipped };
    });
  });

  // ---------- ADMIN ONLY ----------
  app.register(async (scope) => {
    scope.addHook("preHandler", requireAdmin);

    scope.delete("/api/tags/:id", async (req) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      db.prepare("DELETE FROM tags WHERE id = ?").run(id);
      auditActor(actorOf(req), "tag.delete", { id });
      return { ok: true };
    });

    scope.delete("/api/categories/:id", async (req) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      db.prepare("UPDATE skills SET category_id = NULL WHERE category_id = ?").run(id);
      db.prepare("DELETE FROM categories WHERE id = ?").run(id);
      auditActor(actorOf(req), "category.delete", { id });
      return { ok: true };
    });

    scope.delete("/api/collections/:id", async (req) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      db.prepare("DELETE FROM collections WHERE id = ?").run(id);
      auditActor(actorOf(req), "collection.delete", { id });
      return { ok: true };
    });

    scope.post("/api/versions/:id/approve", async (req, reply) => {
      const actor = actorOf(req);
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const p = z.object({ make_current: z.boolean().default(true) }).parse(req.body ?? {});
      if (!approveVersion(id, p.make_current, { kind: actorAuditKind(actor), id: actor.id })) {
        return reply.code(404).send({ error: "not found" });
      }
      return { ok: true };
    });

    scope.post("/api/versions/:id/reject", async (req, reply) => {
      const actor = actorOf(req);
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      if (!rejectVersion(id, { kind: actorAuditKind(actor), id: actor.id })) {
        return reply.code(404).send({ error: "not found" });
      }
      return { ok: true };
    });

    scope.get("/api/versions/pending", async () =>
      db
        .prepare(
          `SELECT v.id, v.semver, v.lint_score, v.created_at, s.name AS skill, v.author_token_id, t.name AS token_name, v.source_url
           FROM skill_versions v JOIN skills s ON s.id = v.skill_id LEFT JOIN tokens t ON t.id = v.author_token_id
           WHERE v.status = 'pending' ORDER BY v.created_at DESC`,
        )
        .all(),
    );

    scope.get("/api/audit", async (req) => {
      const q = z.object({ limit: z.coerce.number().default(100) }).parse((req as any).query);
      return db
        .prepare(
          `SELECT a.*,
             CASE a.actor_kind
               WHEN 'user' THEN (SELECT email FROM users WHERE id = a.actor_id)
               WHEN 'admin' THEN (SELECT name FROM admins WHERE id = a.actor_id)
               WHEN 'token' THEN (SELECT name FROM tokens WHERE id = a.actor_id)
               ELSE 'system'
             END AS actor_label
           FROM audit a
           ORDER BY a.id DESC LIMIT ?`,
        )
        .all(Math.min(q.limit, 1000));
    });

    // ---------- settings ----------
    scope.get("/api/settings", async (req) => {
      const ai = aiConfig();
      const oidc = oidcConfig();
      return {
        ai: {
          base_url: ai.base_url ?? "",
          api_key_set: Boolean(ai.api_key),
          model: ai.model ?? "",
          thinking_level: ai.thinking_level ?? "medium",
          source: {
            base_url: getSetting("ai_base_url") ? "settings" : config.AI_BASE_URL ? "env" : "unset",
            api_key: getSetting("ai_api_key") ? "settings" : config.AI_API_KEY ? "env" : "unset",
            model: getSetting("ai_model") ? "settings" : config.AI_MODEL ? "env" : "unset",
            thinking_level: getSetting("ai_thinking_level")
              ? "settings"
              : config.AI_THINKING_LEVEL !== "medium"
                ? "env"
                : "unset",
          },
        },
        oidc: {
          enabled: oidc.enabled,
          display_name: oidc.display_name,
          issuer: oidc.issuer,
          client_id: oidc.client_id,
          client_secret_set: Boolean(oidc.client_secret),
          scopes: oidc.scopes,
          admin_groups: oidc.admin_groups_raw,
          editor_groups: oidc.editor_groups_raw,
          default_role: oidc.default_role,
          auto_provision: oidc.auto_provision,
          first_user_admin: oidc.first_user_admin,
          public_base_url: oidc.public_base_url,
          callback_url: `${effectiveBaseUrl(req)}/auth/oidc/callback`,
          source: oidc.source,
        },
        admin_token_source: config.ADMIN_TOKEN ? "env" : "db",
        local_auth_enabled: config.LOCAL_AUTH_ENABLED,
        allow_local_ingest: config.ALLOW_LOCAL_INGEST,
        timezone: timezoneConfig(),
      };
    });

    scope.put("/api/settings/timezone", async (req, reply) => {
      const p = z
        .object({
          timezone: z.string().trim().max(100).nullable(),
        })
        .safeParse((req as any).body ?? {});
      if (!p.success) {
        return reply.code(400).send({ error: p.error.issues[0]?.message ?? "invalid body" });
      }
      const raw = p.data.timezone;
      let auditVal: string | null;
      if (raw === null || raw === "") {
        setSetting("timezone", null);
        auditVal = null;
      } else if (raw.toLowerCase() === "auto") {
        setSetting("timezone", "auto");
        auditVal = "auto";
      } else {
        const normalized = normalizeTimeZone(raw);
        if (!normalized) {
          return reply.code(400).send({ error: `Invalid IANA time zone: ${raw.slice(0, 64)}` });
        }
        setSetting("timezone", normalized);
        auditVal = normalized;
      }
      auditActor(actorOf(req), "settings.timezone.update", { timezone: auditVal });
      return { ok: true, timezone: timezoneConfig() };
    });

    scope.put("/api/settings/ai", async (req) => {
      const p = z
        .object({
          base_url: z.string().trim().optional(),
          api_key: z.string().optional(),
          model: z.string().trim().optional(),
          thinking_level: z.enum(["low", "medium", "high"]).optional(),
        })
        .parse((req as any).body ?? {});
      if (p.base_url !== undefined) setSetting("ai_base_url", p.base_url || null);
      if (p.api_key !== undefined) setSetting("ai_api_key", p.api_key || null);
      if (p.model !== undefined) setSetting("ai_model", p.model || null);
      if (p.thinking_level !== undefined) setSetting("ai_thinking_level", p.thinking_level);
      auditActor(actorOf(req), "settings.ai.update", { model: p.model ?? null, base_url_set: Boolean(p.base_url), thinking_level: p.thinking_level ?? null });
      return { ok: true };
    });

    scope.post("/api/settings/ai/test", async () => {
      const ai = aiConfig();
      if (!ai.base_url) return { ok: false, detail: "No AI endpoint configured" };
      const started = Date.now();
      try {
        const res = await fetch(`${ai.base_url.replace(/\/$/, "")}/models`, {
          headers: { ...(ai.api_key ? { authorization: `Bearer ${ai.api_key}` } : {}) },
        });
        if (!res.ok) return { ok: false, detail: `Endpoint responded ${res.status}`, ms: Date.now() - started };
        const data = (await res.json().catch(() => null)) as any;
        const models: string[] = Array.isArray(data?.data) ? data.data.map((m: any) => m?.id).filter(Boolean) : [];
        return {
          ok: true,
          ms: Date.now() - started,
          models,
          model_configured: ai.model || null,
          model_known: ai.model ? models.includes(ai.model) : null,
        };
      } catch (e: any) {
        return { ok: false, detail: e?.message ?? "request failed", ms: Date.now() - started };
      }
    });

    scope.put("/api/settings/oidc", async (req) => {
      const p = z
        .object({
          enabled: z.boolean().optional(),
          display_name: z.string().trim().max(80).optional(),
          issuer: z.string().trim().max(300).optional(),
          client_id: z.string().trim().max(200).optional(),
          client_secret: z.string().optional(),
          clear_client_secret: z.boolean().optional(),
          scopes: z.string().trim().max(200).optional(),
          admin_groups: z.string().trim().max(500).optional(),
          editor_groups: z.string().trim().max(500).optional(),
          default_role: z.enum(["admin", "editor", "viewer"]).optional(),
          auto_provision: z.boolean().optional(),
          first_user_admin: z.boolean().optional(),
          public_base_url: z.string().trim().max(300).optional(),
        })
        .parse((req as any).body ?? {});
      if (p.enabled !== undefined) setSetting("oidc_enabled", p.enabled ? "true" : "false");
      if (p.display_name !== undefined) setSetting("oidc_display_name", p.display_name || null);
      if (p.issuer !== undefined) setSetting("oidc_issuer", p.issuer.replace(/\/+$/, "") || null);
      if (p.client_id !== undefined) setSetting("oidc_client_id", p.client_id || null);
      if (p.clear_client_secret) setSetting("oidc_client_secret", null);
      else if (p.client_secret !== undefined && p.client_secret !== "") setSetting("oidc_client_secret", p.client_secret);
      if (p.scopes !== undefined) setSetting("oidc_scopes", p.scopes || null);
      if (p.admin_groups !== undefined) setSetting("oidc_admin_groups", p.admin_groups || null);
      if (p.editor_groups !== undefined) setSetting("oidc_editor_groups", p.editor_groups || null);
      if (p.default_role !== undefined) setSetting("oidc_default_role", p.default_role);
      if (p.auto_provision !== undefined) setSetting("oidc_auto_provision", p.auto_provision ? "true" : "false");
      if (p.first_user_admin !== undefined) setSetting("oidc_first_user_admin", p.first_user_admin ? "true" : "false");
      if (p.public_base_url !== undefined) setSetting("public_base_url", p.public_base_url.replace(/\/+$/, "") || null);
      auditActor(actorOf(req), "settings.oidc.update", {
        enabled: p.enabled,
        issuer: p.issuer ?? null,
        client_id_set: p.client_id !== undefined ? Boolean(p.client_id) : undefined,
      });
      return { ok: true };
    });

    scope.post("/api/settings/oidc/test", async (req) => {
      const p = z.object({ issuer: z.string().trim().optional() }).safeParse((req as any).body ?? {});
      return testOidcDiscovery(p.success && p.data.issuer ? p.data.issuer : undefined);
    });

    scope.post("/api/settings/admin-token/rotate", async (req, reply) => {
      const actor = actorOf(req);
      if (config.ADMIN_TOKEN) {
        return reply.code(409).send({
          error:
            "ADMIN_TOKEN is set in the environment, so the database copy cannot take over. Remove the env var and restart — your current token keeps working — then rotate here.",
        });
      }
      const targetAdminId = actor.kind === "admin" ? actor.id : (db.prepare("SELECT id FROM admins ORDER BY id LIMIT 1").get() as any)?.id;
      if (!targetAdminId) return reply.code(404).send({ error: "no break-glass admin record found" });
      const fresh = genToken("sk");
      db.prepare("UPDATE admins SET token_hash = ? WHERE id = ?").run(sha256(fresh), targetAdminId);
      auditActor(actor, "admin.token.rotate", {});
      return { token: fresh };
    });

    // ---------- export ----------
    scope.get("/api/export", async (req) => {
      const tables = [
        "categories",
        "tags",
        "skills",
        "skill_versions",
        "skill_files",
        "collections",
        "collection_items",
        "skill_tags",
        "tokens",
        "assignments",
        "group_assignments",
        "sources",
        "users",
      ];
      const dump: Record<string, unknown[]> = {};
      for (const t of tables) {
        dump[t] =
          t === "skill_files"
            ? db.prepare("SELECT id, skill_version_id, path, hex(content) AS content_hex, sha256, size FROM skill_files").all()
            : t === "tokens"
              ? db.prepare("SELECT id, name, prefix, scopes_json, owner_user_id, expires_at, revoked_at, created_at FROM tokens").all()
              : t === "users"
                ? db.prepare("SELECT id, email, display_name, role, oidc_issuer, oidc_sub, groups_json, disabled_at, last_login_at, created_at FROM users").all()
                : db.prepare(`SELECT * FROM ${t}`).all();
      }
      auditActor(actorOf(req), "export", {});
      return { exported_at: new Date().toISOString(), tables: dump };
    });
  });
}
