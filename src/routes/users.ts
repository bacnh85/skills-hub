import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { hashPassword } from "../db.ts";
import { requireRole, actorOf, deleteUserSessions, auditActor } from "../auth.ts";
import { accessErrorHttpStatus, type AccessError } from "../access.ts";
import type { HubContext } from "../hub.ts";

function sendAccessError(reply: any, error: AccessError) {
  return reply.code(accessErrorHttpStatus(error.code)).send({ error: error.message });
}

function serializeUser(r: any) {
  let groups: string[] = [];
  try {
    groups = JSON.parse(r.groups_json ?? "[]");
  } catch {
    groups = [];
  }
  return {
    id: r.id,
    email: r.email,
    display_name: r.display_name,
    role: r.role,
    has_password: Boolean(r.password_hash),
    oidc_linked: Boolean(r.oidc_issuer && r.oidc_sub),
    oidc_issuer: r.oidc_issuer ?? null,
    groups,
    disabled_at: r.disabled_at ?? null,
    last_login_at: r.last_login_at ?? null,
    created_at: r.created_at,
  };
}

function activeAdminCount(ctx: HubContext, excludeId?: number): number {
  if (excludeId !== undefined) {
    return (
      ctx.db
        .prepare("SELECT COUNT(*) n FROM users WHERE role = 'admin' AND disabled_at IS NULL AND id != ?")
        .get(excludeId) as { n: number }
    ).n;
  }
  return (
    ctx.db.prepare("SELECT COUNT(*) n FROM users WHERE role = 'admin' AND disabled_at IS NULL").get() as { n: number }
  ).n;
}

export function registerUserRoutes(app: FastifyInstance, ctx: HubContext) {
  app.register(async (scope) => {
    scope.addHook("preHandler", requireRole(ctx, "admin"));

    // ---------- users ----------
    scope.get("/api/users", async () => {
      const rows = ctx.db.prepare("SELECT * FROM users ORDER BY created_at ASC, id ASC").all() as any[];
      return rows.map(serializeUser);
    });

    scope.post("/api/users", async (req, reply) => {
      const p = z
        .object({
          email: z.string().email().max(160),
          display_name: z.string().min(1).max(120),
          role: z.enum(["admin", "editor", "viewer"]).default("viewer"),
          password: z.string().min(8).max(256).optional(),
        })
        .safeParse(req.body);
      if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? "invalid input" });
      const email = p.data.email.trim().toLowerCase();
      const pwHash = p.data.password ? hashPassword(p.data.password) : null;
      try {
        const r = ctx.db
          .prepare("INSERT INTO users (email, display_name, role, password_hash) VALUES (?, ?, ?, ?)")
          .run(email, p.data.display_name.trim(), p.data.role, pwHash);
        const id = Number(r.lastInsertRowid);
        auditActor(ctx, actorOf(req), "user.create", { user_id: id, email, role: p.data.role, has_password: Boolean(pwHash) });
        const row = ctx.db.prepare("SELECT * FROM users WHERE id = ?").get(id);
        reply.code(201);
        return serializeUser(row);
      } catch (e: any) {
        if (String(e.message).includes("UNIQUE")) {
          return reply.code(409).send({ error: "a user with this email already exists" });
        }
        throw e;
      }
    });

    scope.patch("/api/users/:id", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const p = z
        .object({
          display_name: z.string().min(1).max(120).optional(),
          role: z.enum(["admin", "editor", "viewer"]).optional(),
          disabled: z.boolean().optional(),
          password: z.string().min(8).max(256).nullable().optional(),
        })
        .safeParse(req.body);
      if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? "invalid input" });

      const user = ctx.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as any;
      if (!user) return reply.code(404).send({ error: "user not found" });

      const willDemote = p.data.role !== undefined && p.data.role !== "admin" && user.role === "admin";
      const willDisable = p.data.disabled === true && !user.disabled_at;
      if ((willDemote || willDisable) && user.role === "admin" && !user.disabled_at) {
        const hasOtherAdmins = activeAdminCount(ctx, id) > 0;
        const hasBreakGlass = (ctx.db.prepare("SELECT COUNT(*) n FROM admins").get() as { n: number }).n > 0;
        if (!hasOtherAdmins && !hasBreakGlass) {
          return reply.code(409).send({ error: "cannot demote or disable the last active admin" });
        }
        if (!hasOtherAdmins && actorOf(req).kind === "user" && actorOf(req).id === id) {
          return reply.code(409).send({ error: "cannot demote or disable the last active admin user" });
        }
      }

      if (p.data.display_name !== undefined) {
        ctx.db.prepare("UPDATE users SET display_name = ? WHERE id = ?").run(p.data.display_name.trim(), id);
      }
      if (p.data.role !== undefined) {
        ctx.db.prepare("UPDATE users SET role = ? WHERE id = ?").run(p.data.role, id);
      }
      if (p.data.disabled !== undefined) {
        if (p.data.disabled) {
          ctx.db.prepare("UPDATE users SET disabled_at = datetime('now') WHERE id = ?").run(id);
          deleteUserSessions(ctx, id);
        } else {
          ctx.db.prepare("UPDATE users SET disabled_at = NULL WHERE id = ?").run(id);
        }
      }
      if (p.data.password !== undefined) {
        const pwHash = p.data.password ? hashPassword(p.data.password) : null;
        ctx.db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(pwHash, id);
      }

      auditActor(ctx, actorOf(req), "user.update", {
        user_id: id,
        email: user.email,
        role: p.data.role,
        disabled: p.data.disabled,
        password_reset: p.data.password !== undefined,
      });
      const updated = ctx.db.prepare("SELECT * FROM users WHERE id = ?").get(id);
      return serializeUser(updated);
    });

    scope.post("/api/users/:id/revoke-sessions", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const user = ctx.db.prepare("SELECT id, email FROM users WHERE id = ?").get(id) as any;
      if (!user) return reply.code(404).send({ error: "user not found" });
      deleteUserSessions(ctx, id);
      auditActor(ctx, actorOf(req), "user.sessions.revoke", { user_id: id, email: user.email });
      return { ok: true };
    });

    scope.delete("/api/users/:id", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const actor = actorOf(req);
      if (actor.kind === "user" && actor.id === id) {
        return reply.code(409).send({ error: "cannot delete your own account" });
      }
      const user = ctx.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as any;
      if (!user) return reply.code(404).send({ error: "user not found" });
      if (user.role === "admin" && !user.disabled_at && activeAdminCount(ctx, id) === 0) {
        return reply.code(409).send({ error: "cannot delete the last active admin user" });
      }
      ctx.db.prepare("DELETE FROM users WHERE id = ?").run(id);
      auditActor(ctx, actor, "user.delete", { user_id: id, email: user.email });
      return { ok: true };
    });

    // ---------- group default assignments (auto-applied to new tokens for SSO users) ----------
    scope.get("/api/group-assignments", async (req, reply) => {
      const res = ctx.access.for(actorOf(req)).listGroupAssignments();
      return res.ok ? res.value : sendAccessError(reply, res.error);
    });

    scope.put("/api/group-assignments", async (req, reply) => {
      const p = z
        .object({
          group_name: z.string().min(1).max(128),
          kind: z.enum(["category", "collection", "skill"]),
          target_id: z.number(),
          pin: z.string().default("latest"),
        })
        .parse(req.body);
      const res = ctx.access.for(actorOf(req)).setGroupAssignment(p);
      return res.ok ? { ok: true } : sendAccessError(reply, res.error);
    });

    scope.delete("/api/group-assignments/:id", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const res = ctx.access.for(actorOf(req)).deleteGroupAssignment(id);
      return res.ok ? res.value : sendAccessError(reply, res.error);
    });
  });
}
