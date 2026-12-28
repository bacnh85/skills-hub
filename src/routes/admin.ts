import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { genToken, sha256 } from "../db.ts";
import { requireRole, actorOf, isAdmin, isEditorOrAdmin, auditActor } from "../auth.ts";
import { accessErrorHttpStatus, type AccessError } from "../access.ts";
import { aiDeskErrorHttpStatus } from "../ai/desk.ts";
import { catalogErrorHttpStatus, type CatalogError } from "../skills/catalog.ts";
import { testOidcDiscovery } from "../oidc.ts";
import type { HubContext } from "../hub.ts";

const body200 = "This is placeholder body content for a new skill. Replace with real instructions before publishing.\n".repeat(5);

function sendAccessError(reply: any, error: AccessError) {
  return reply.code(accessErrorHttpStatus(error.code)).send({ error: error.message });
}

function sendCatalogError(reply: any, error: CatalogError) {
  return reply.code(catalogErrorHttpStatus(error.code)).send({
    error: error.message,
    ...(error.code === "validation" && error.lint ? { lint: error.lint } : {}),
  });
}

export function registerAdminRoutes(app: FastifyInstance, ctx: HubContext) {
  // ---------- READ + SELF-SERVICE (viewer / editor / admin; client tokens forbidden) ----------
  app.register(async (scope) => {
    scope.addHook("preHandler", requireRole(ctx, "human"));

    scope.get("/api/categories", async (req, reply) => {
      const res = ctx.catalog.for(actorOf(req)).listCategories();
      return res.ok ? res.value : sendCatalogError(reply, res.error);
    });

    scope.get("/api/tags", async (req, reply) => {
      const res = ctx.catalog.for(actorOf(req)).listTags();
      return res.ok ? res.value : sendCatalogError(reply, res.error);
    });

    scope.get("/api/collections", async (req, reply) => {
      const res = ctx.catalog.for(actorOf(req)).listCollections();
      return res.ok ? res.value : sendCatalogError(reply, res.error);
    });

    scope.get("/api/skills", async (req, reply) => {
      const q = z
        .object({
          status: z.string().optional(),
          category_id: z.coerce.number().optional(),
          source_id: z.coerce.number().optional(),
          tag: z.string().optional(),
          q: z.string().optional(),
        })
        .parse((req as any).query);
      const res = ctx.catalog.for(actorOf(req)).listSkills(q);
      return res.ok ? res.value : sendCatalogError(reply, res.error);
    });

    scope.get("/api/skills/:name", async (req, reply) => {
      const { name } = z.object({ name: z.string() }).parse((req as any).params);
      const res = ctx.catalog.for(actorOf(req)).getSkill(name);
      return res.ok ? res.value : sendCatalogError(reply, res.error);
    });

    scope.get("/api/skills/:name/versions/:versionId/files/*", async (req, reply) => {
      const { name, versionId } = z.object({ name: z.string(), versionId: z.coerce.number() }).parse((req as any).params);
      const path = decodeURIComponent((req as any).params["*"]);
      const res = ctx.catalog.for(actorOf(req)).readVersionFile(name, versionId, path);
      if (!res.ok) return sendCatalogError(reply, res.error);
      return { path: res.value.path, content: res.value.content.toString("utf8"), size: res.value.size };
    });

    // ---------- self-service client tokens ----------
    scope.get("/api/tokens", async (req, reply) => {
      const res = ctx.access.for(actorOf(req)).listTokens();
      return res.ok ? res.value : sendAccessError(reply, res.error);
    });

    scope.post("/api/tokens", async (req, reply) => {
      const p = z
        .object({
          name: z.string().min(1).max(64),
          scopes: z.array(z.enum(["skills:read", "skills:write"])).default(["skills:read"]),
          expires_in_days: z.number().int().min(1).max(3650).nullable().optional(),
        })
        .parse(req.body);
      const res = ctx.access.for(actorOf(req)).mintToken(p);
      if (!res.ok) return sendAccessError(reply, res.error);
      reply.code(201);
      return res.value; // plaintext shown ONCE
    });

    scope.delete("/api/tokens/:id", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const res = ctx.access.for(actorOf(req)).revokeToken(id);
      return res.ok ? res.value : sendAccessError(reply, res.error);
    });

    scope.delete("/api/tokens/:id/purge", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const res = ctx.access.for(actorOf(req)).purgeToken(id);
      return res.ok ? res.value : sendAccessError(reply, res.error);
    });

    scope.get("/api/tokens/:id/assignments", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const res = ctx.access.for(actorOf(req)).listAssignments(id);
      return res.ok ? res.value : sendAccessError(reply, res.error);
    });

    scope.put("/api/tokens/:id/assignments", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const p = z
        .object({
          kind: z.enum(["category", "collection", "skill"]),
          target_id: z.number(),
          pin: z.string().default("latest"),
        })
        .parse(req.body);
      const res = ctx.access.for(actorOf(req)).setAssignment(id, p);
      return res.ok ? { ok: true } : sendAccessError(reply, res.error);
    });

    scope.delete("/api/tokens/:id/assignments/:aid", async (req, reply) => {
      const { id, aid } = z.object({ id: z.coerce.number(), aid: z.coerce.number() }).parse((req as any).params);
      const res = ctx.access.for(actorOf(req)).deleteAssignment(id, aid);
      return res.ok ? res.value : sendAccessError(reply, res.error);
    });

    scope.get("/api/tokens/:id/preview", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const res = ctx.access.for(actorOf(req)).previewToken(id);
      return res.ok ? res.value : sendAccessError(reply, res.error);
    });

    // ---------- dashboard ----------
    scope.get("/api/stats", async (req, reply) => {
      const actor = actorOf(req);
      const catStats = ctx.catalog.for(actor).stats();
      if (!catStats.ok) return sendCatalogError(reply, catStats.error);
      const tokCount = ctx.access.for(actor).activeTokenCount();
      if (!tokCount.ok) return sendAccessError(reply, tokCount.error);
      const one = (sql: string, ...args: any[]) => (ctx.db.prepare(sql).get(...args) as any).n;
      return {
        ...catStats.value,
        tokens: tokCount.value,
        sources: isEditorOrAdmin(actor) ? ctx.upstreamSync.system().enabledSourceCount() : 0,
        users: isAdmin(actor) ? one("SELECT COUNT(*) n FROM users WHERE disabled_at IS NULL") : 0,
        ai_configured: ctx.aiDesk.system().isConfigured(),
        oidc_enabled: Boolean(ctx.settings.oidc().enabled && ctx.settings.oidc().issuer && ctx.settings.oidc().client_id),
      };
    });

    scope.get("/api/usage", async (req) => {
      const q = z.object({ limit: z.coerce.number().default(50) }).parse((req as any).query);
      return ctx.db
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
    scope.addHook("preHandler", requireRole(ctx, "editor"));

    scope.post("/api/tags", async (req, reply) => {
      const p = z.object({ name: z.string().min(1).max(48) }).parse(req.body);
      const res = ctx.catalog.for(actorOf(req)).createTag(p.name);
      if (!res.ok) return sendCatalogError(reply, res.error);
      if (res.value.created) reply.code(201);
      return res.value.tag;
    });

    scope.post("/api/categories", async (req, reply) => {
      const p = z.object({ name: z.string().min(1).max(64), description: z.string().default("") }).parse(req.body);
      const res = ctx.catalog.for(actorOf(req)).createCategory(p);
      if (!res.ok) return sendCatalogError(reply, res.error);
      reply.code(201);
      return res.value;
    });

    scope.post("/api/collections", async (req, reply) => {
      const p = z.object({ name: z.string().min(1).max(64), description: z.string().default(""), skill_ids: z.array(z.number()).default([]) }).parse(req.body);
      const res = ctx.catalog.for(actorOf(req)).createCollection(p);
      if (!res.ok) return sendCatalogError(reply, res.error);
      reply.code(201);
      return res.value;
    });

    scope.patch("/api/collections/:id", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const p = z.object({ name: z.string().min(1).max(64).optional(), description: z.string().optional(), skill_ids: z.array(z.number()).optional() }).parse(req.body);
      const res = ctx.catalog.for(actorOf(req)).updateCollection(id, p);
      return res.ok ? res.value : sendCatalogError(reply, res.error);
    });

    scope.post("/api/skills", async (req, reply) => {
      const p = z
        .object({
          name: z.string().min(1).max(64),
          category_id: z.number().nullable().optional(),
          description: z.string().min(1),
          body: z.string().default(""),
          files: z.array(z.object({ path: z.string(), content: z.string() })).default([]),
          tags: z.array(z.string().min(1).max(48)).optional(),
          publish: z.boolean().default(true),
          semver: z.string().default("0.1.0"),
        })
        .parse(req.body);
      const res = ctx.catalog.for(actorOf(req)).publish({
        skillName: p.name,
        semver: p.semver,
        body: p.body.trim() ? p.body : body200,
        frontmatter: { description: p.description },
        files: p.files,
        categoryId: p.category_id,
        tags: p.tags,
        publish: p.publish,
        createIfMissing: true,
        emitCreateAudit: true,
      });
      if (!res.ok) return sendCatalogError(reply, res.error);
      reply.code(201);
      return { id: res.value.skillId, version_id: res.value.versionId, lint: res.value.lint };
    });

    scope.patch("/api/skills/:name", async (req, reply) => {
      const { name } = z.object({ name: z.string() }).parse((req as any).params);
      const p = z
        .object({
          category_id: z.number().nullable().optional(),
          status: z.enum(["draft", "published", "deprecated"]).optional(),
          tags: z.array(z.string().min(1).max(48)).optional(),
        })
        .parse(req.body);
      const res = ctx.catalog.for(actorOf(req)).updateSkill(name, {
        categoryId: p.category_id,
        status: p.status,
        tags: p.tags,
      });
      return res.ok ? res.value : sendCatalogError(reply, res.error);
    });

    scope.delete("/api/skills/:name/tags/:tag", async (req, reply) => {
      const { name, tag } = z.object({ name: z.string(), tag: z.string() }).parse((req as any).params);
      const res = ctx.catalog.for(actorOf(req)).updateSkill(name, { removeTag: tag });
      return res.ok ? res.value : sendCatalogError(reply, res.error);
    });

    scope.post("/api/skills/:name/versions", async (req, reply) => {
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
      const res = ctx.catalog.for(actorOf(req)).publish({
        skillName: name,
        semver: p.semver,
        body: p.body,
        frontmatter: p.frontmatter,
        files: p.files,
        sourceUrl: p.source_url,
      });
      if (!res.ok) return sendCatalogError(reply, res.error);
      reply.code(201);
      return { version_id: res.value.versionId, lint: res.value.lint };
    });

    scope.delete("/api/skills/:name", async (req, reply) => {
      const { name } = (req as any).params as { name: string };
      const res = ctx.catalog.for(actorOf(req)).deleteSkills([name]);
      if (!res.ok) return sendCatalogError(reply, res.error);
      if (res.value.deleted.length === 0) return reply.code(404).send({ error: "not found" });
      return { ok: true, undo_id: res.value.undo_id };
    });

    scope.post("/api/skills/delete-batch", async (req, reply) => {
      const p = z.object({ names: z.array(z.string().min(1)).min(1).max(200) }).parse(req.body);
      const res = ctx.catalog.for(actorOf(req)).deleteSkills(p.names);
      if (!res.ok) return sendCatalogError(reply, res.error);
      return { ok: true, deleted: res.value.deleted.length, missing: res.value.missing, undo_id: res.value.undo_id };
    });

    scope.post("/api/skills/undo-delete", async (req, reply) => {
      const { undo_id } = z.object({ undo_id: z.coerce.number() }).parse(req.body ?? {});
      const res = ctx.catalog.for(actorOf(req)).undoDelete(undo_id);
      if (!res.ok) return sendCatalogError(reply, res.error);
      return { ok: true, restored: res.value.restored, skipped: res.value.skipped };
    });
  });

  // ---------- ADMIN ONLY ----------
  app.register(async (scope) => {
    scope.addHook("preHandler", requireRole(ctx, "admin"));

    scope.delete("/api/tags/:id", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const res = ctx.catalog.for(actorOf(req)).deleteTag(id);
      return res.ok ? res.value : sendCatalogError(reply, res.error);
    });

    scope.delete("/api/categories/:id", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const res = ctx.catalog.for(actorOf(req)).deleteCategory(id);
      return res.ok ? res.value : sendCatalogError(reply, res.error);
    });

    scope.delete("/api/collections/:id", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const res = ctx.catalog.for(actorOf(req)).deleteCollection(id);
      return res.ok ? res.value : sendCatalogError(reply, res.error);
    });

    scope.post("/api/versions/:id/approve", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const p = z.object({ make_current: z.boolean().default(true) }).parse(req.body ?? {});
      const res = ctx.catalog.for(actorOf(req)).reviewVersion(id, "approve", { makeCurrent: p.make_current });
      return res.ok ? res.value : sendCatalogError(reply, res.error);
    });

    scope.post("/api/versions/:id/reject", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const res = ctx.catalog.for(actorOf(req)).reviewVersion(id, "reject");
      return res.ok ? res.value : sendCatalogError(reply, res.error);
    });

    scope.get("/api/versions/pending", async (req, reply) => {
      const res = ctx.catalog.for(actorOf(req)).listPendingVersions();
      return res.ok ? res.value : sendCatalogError(reply, res.error);
    });

    scope.get("/api/audit", async (req) => {
      const q = z.object({ limit: z.coerce.number().default(100) }).parse((req as any).query);
      return ctx.db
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
    scope.get("/api/settings", async (req) => ctx.settings.snapshot(req));

    scope.put("/api/settings/timezone", async (req, reply) => {
      const p = z
        .object({
          timezone: z.string().trim().max(100).nullable(),
        })
        .safeParse((req as any).body ?? {});
      if (!p.success) {
        return reply.code(400).send({ error: p.error.issues[0]?.message ?? "invalid body" });
      }
      const res = ctx.settings.updateTimezone(p.data.timezone);
      if (!res.ok) {
        return reply.code(400).send({ error: res.error });
      }
      auditActor(ctx, actorOf(req), "settings.timezone.update", { timezone: res.auditValue });
      return { ok: true, timezone: res.timezone };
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
      ctx.settings.updateAi(p);
      auditActor(ctx, actorOf(req), "settings.ai.update", { model: p.model ?? null, base_url_set: Boolean(p.base_url), thinking_level: p.thinking_level ?? null });
      return { ok: true };
    });

    scope.post("/api/settings/ai/test", async (req, reply) => {
      const res = await ctx.aiDesk.for(actorOf(req)).testConnection();
      return res.ok ? res.value : reply.code(aiDeskErrorHttpStatus(res.error.code)).send({ error: res.error.message });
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
      ctx.settings.updateOidc(p);
      auditActor(ctx, actorOf(req), "settings.oidc.update", {
        enabled: p.enabled,
        issuer: p.issuer ?? null,
        client_id_set: p.client_id !== undefined ? Boolean(p.client_id) : undefined,
      });
      return { ok: true };
    });

    scope.post("/api/settings/oidc/test", async (req) => {
      const p = z.object({ issuer: z.string().trim().optional() }).safeParse((req as any).body ?? {});
      return testOidcDiscovery(ctx, p.success && p.data.issuer ? p.data.issuer : undefined);
    });

    scope.post("/api/settings/admin-token/rotate", async (req, reply) => {
      const actor = actorOf(req);
      if (ctx.env.ADMIN_TOKEN) {
        return reply.code(409).send({
          error:
            "ADMIN_TOKEN is set in the environment, so the database copy cannot take over. Remove the env var and restart — your current token keeps working — then rotate here.",
        });
      }
      const targetAdminId = actor.kind === "admin" ? actor.id : (ctx.db.prepare("SELECT id FROM admins ORDER BY id LIMIT 1").get() as any)?.id;
      if (!targetAdminId) return reply.code(404).send({ error: "no break-glass admin record found" });
      const fresh = genToken("sk");
      ctx.db.prepare("UPDATE admins SET token_hash = ? WHERE id = ?").run(sha256(fresh), targetAdminId);
      auditActor(ctx, actor, "admin.token.rotate", {});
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
            ? ctx.db.prepare("SELECT id, skill_version_id, path, hex(content) AS content_hex, sha256, size FROM skill_files").all()
            : t === "tokens"
              ? ctx.db.prepare("SELECT id, name, prefix, scopes_json, owner_user_id, expires_at, revoked_at, created_at FROM tokens").all()
              : t === "users"
                ? ctx.db.prepare("SELECT id, email, display_name, role, oidc_issuer, oidc_sub, groups_json, disabled_at, last_login_at, created_at FROM users").all()
                : ctx.db.prepare(`SELECT * FROM ${t}`).all();
      }
      auditActor(ctx, actorOf(req), "export", {});
      return { exported_at: new Date().toISOString(), tables: dump };
    });
  });
}
