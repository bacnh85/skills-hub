import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db, hashPassword } from "../db.ts";
import { requireAdmin, deleteUserSessions, auditActor, type Actor } from "../auth.ts";

function actorOf(req: any): Actor {
  return req.actor as Actor;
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

function activeAdminCount(excludeId?: number): number {
  if (excludeId !== undefined) {
    return (
      db
        .prepare("SELECT COUNT(*) n FROM users WHERE role = 'admin' AND disabled_at IS NULL AND id != ?")
        .get(excludeId) as { n: number }
    ).n;
  }
  return (
    db.prepare("SELECT COUNT(*) n FROM users WHERE role = 'admin' AND disabled_at IS NULL").get() as { n: number }
  ).n;
}

export function registerUserRoutes(app: FastifyInstance) {
  app.register(async (scope) => {
    scope.addHook("preHandler", requireAdmin);

    // ---------- users ----------
    scope.get("/api/users", async () => {
      const rows = db.prepare("SELECT * FROM users ORDER BY created_at ASC, id ASC").all() as any[];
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
        const r = db
          .prepare("INSERT INTO users (email, display_name, role, password_hash) VALUES (?, ?, ?, ?)")
          .run(email, p.data.display_name.trim(), p.data.role, pwHash);
        const id = Number(r.lastInsertRowid);
        auditActor(actorOf(req), "user.create", { user_id: id, email, role: p.data.role, has_password: Boolean(pwHash) });
        const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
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

      const user = db.prepare("SELECT * FROM users WHERE id = ?").get(id) as any;
      if (!user) return reply.code(404).send({ error: "user not found" });

      const willDemote = p.data.role !== undefined && p.data.role !== "admin" && user.role === "admin";
      const willDisable = p.data.disabled === true && !user.disabled_at;
      if ((willDemote || willDisable) && user.role === "admin" && !user.disabled_at) {
        const hasOtherAdmins = activeAdminCount(id) > 0;
        const hasBreakGlass = (db.prepare("SELECT COUNT(*) n FROM admins").get() as { n: number }).n > 0;
        if (!hasOtherAdmins && !hasBreakGlass) {
          return reply.code(409).send({ error: "cannot demote or disable the last active admin" });
        }
        if (!hasOtherAdmins && actorOf(req).kind === "user" && actorOf(req).id === id) {
          return reply.code(409).send({ error: "cannot demote or disable the last active admin user" });
        }
      }

      if (p.data.display_name !== undefined) {
        db.prepare("UPDATE users SET display_name = ? WHERE id = ?").run(p.data.display_name.trim(), id);
      }
      if (p.data.role !== undefined) {
        db.prepare("UPDATE users SET role = ? WHERE id = ?").run(p.data.role, id);
      }
      if (p.data.disabled !== undefined) {
        if (p.data.disabled) {
          db.prepare("UPDATE users SET disabled_at = datetime('now') WHERE id = ?").run(id);
          deleteUserSessions(id);
        } else {
          db.prepare("UPDATE users SET disabled_at = NULL WHERE id = ?").run(id);
        }
      }
      if (p.data.password !== undefined) {
        const pwHash = p.data.password ? hashPassword(p.data.password) : null;
        db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(pwHash, id);
      }

      auditActor(actorOf(req), "user.update", {
        user_id: id,
        email: user.email,
        role: p.data.role,
        disabled: p.data.disabled,
        password_reset: p.data.password !== undefined,
      });
      const updated = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
      return serializeUser(updated);
    });

    scope.post("/api/users/:id/revoke-sessions", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const user = db.prepare("SELECT id, email FROM users WHERE id = ?").get(id) as any;
      if (!user) return reply.code(404).send({ error: "user not found" });
      deleteUserSessions(id);
      auditActor(actorOf(req), "user.sessions.revoke", { user_id: id, email: user.email });
      return { ok: true };
    });

    scope.delete("/api/users/:id", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const actor = actorOf(req);
      if (actor.kind === "user" && actor.id === id) {
        return reply.code(409).send({ error: "cannot delete your own account" });
      }
      const user = db.prepare("SELECT * FROM users WHERE id = ?").get(id) as any;
      if (!user) return reply.code(404).send({ error: "user not found" });
      if (user.role === "admin" && !user.disabled_at && activeAdminCount(id) === 0) {
        return reply.code(409).send({ error: "cannot delete the last active admin user" });
      }
      db.prepare("DELETE FROM users WHERE id = ?").run(id);
      auditActor(actor, "user.delete", { user_id: id, email: user.email });
      return { ok: true };
    });

    // ---------- group default assignments (auto-applied to new tokens for SSO users) ----------
    scope.get("/api/group-assignments", async () =>
      db
        .prepare(
          `SELECT g.id, g.group_name, g.kind, g.target_id, g.pin,
             CASE g.kind WHEN 'category' THEN (SELECT name FROM categories WHERE id = g.target_id)
                         WHEN 'collection' THEN (SELECT name FROM collections WHERE id = g.target_id)
                         ELSE (SELECT name FROM skills WHERE id = g.target_id) END AS target_name
           FROM group_assignments g
           ORDER BY g.group_name, g.kind, g.id`,
        )
        .all(),
    );

    scope.put("/api/group-assignments", async (req, reply) => {
      const p = z
        .object({
          group_name: z.string().min(1).max(128),
          kind: z.enum(["category", "collection", "skill"]),
          target_id: z.number(),
          pin: z.string().default("latest"),
        })
        .parse(req.body);
      if (!["latest", ""].includes(p.pin) && !p.pin.startsWith("major:") && !p.pin.startsWith("exact:")) {
        if (!/^\d+\.\d+\.\d+$/.test(p.pin)) {
          return reply.code(400).send({ error: "pin must be latest | major:N | exact:X.Y.Z | X.Y.Z" });
        }
      }
      const normPin =
        p.pin.startsWith("exact:") || /^\d/.test(p.pin)
          ? p.pin.startsWith("exact:")
            ? p.pin
            : `exact:${p.pin}`
          : p.pin || "latest";
      const gName = p.group_name.trim();
      db.prepare(
        `INSERT INTO group_assignments (group_name, kind, target_id, pin)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(group_name, kind, target_id) DO UPDATE SET pin = excluded.pin`,
      ).run(gName, p.kind, p.target_id, normPin);
      auditActor(actorOf(req), "group_assignment.set", { group_name: gName, kind: p.kind, target_id: p.target_id, pin: normPin });
      return { ok: true };
    });

    scope.delete("/api/group-assignments/:id", async (req) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      db.prepare("DELETE FROM group_assignments WHERE id = ?").run(id);
      auditActor(actorOf(req), "group_assignment.delete", { id });
      return { ok: true };
    });
  });
}
