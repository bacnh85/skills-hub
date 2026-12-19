import type { FastifyRequest, FastifyReply } from "fastify";
import { randomBytes } from "node:crypto";
import { db, sha256, audit } from "./db.ts";
import { config, effectiveBaseUrl, type Role } from "./config.ts";

export const SESSION_COOKIE = "sp_session";

export interface AdminInfo {
  kind: "admin";
  id: number;
  name: string;
  role: "admin";
  via: "token" | "session";
}

export interface UserInfo {
  kind: "user";
  id: number;
  email: string;
  display_name: string;
  role: Role;
  groups: string[];
  has_password: boolean;
  via: "session";
}

export interface TokenInfo {
  kind: "token";
  id: number;
  name: string;
  scopes: string[];
  owner_user_id: number | null;
  via: "token";
}

export type Actor = AdminInfo | UserInfo | TokenInfo;

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function isHttpsRequest(req: FastifyRequest): boolean {
  if (req.protocol === "https") return true;
  if (config.TRUST_PROXY) {
    const fwd = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim();
    if (fwd === "https") return true;
  }
  return effectiveBaseUrl(req).startsWith("https://");
}

export function setSessionCookie(
  reply: FastifyReply,
  rawToken: string,
  req: FastifyRequest,
  maxAgeSec: number = config.SESSION_TTL_HOURS * 3600,
) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(rawToken)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
  ];
  if (isHttpsRequest(req)) parts.push("Secure");
  reply.header("Set-Cookie", parts.join("; "));
}

export function clearSessionCookie(reply: FastifyReply, req: FastifyRequest) {
  const parts = [
    `${SESSION_COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (isHttpsRequest(req)) parts.push("Secure");
  reply.header("Set-Cookie", parts.join("; "));
}

export function createSession(
  target: { userId?: number; adminId?: number },
  authMethod: string,
  req: FastifyRequest,
): string {
  // opportunistic cleanup of expired sessions
  db.prepare("DELETE FROM sessions WHERE expires_at <= datetime('now')").run();
  const raw = randomBytes(32).toString("hex");
  const ttlHours = Math.max(1, config.SESSION_TTL_HOURS);
  db.prepare(
    `INSERT INTO sessions (id, user_id, admin_id, auth_method, expires_at, user_agent, ip)
     VALUES (?, ?, ?, ?, datetime('now', '+' || ? || ' hours'), ?, ?)`,
  ).run(
    sha256(raw),
    target.userId ?? null,
    target.adminId ?? null,
    authMethod,
    ttlHours,
    String(req.headers["user-agent"] ?? "").slice(0, 256) || null,
    String(req.ip ?? "").slice(0, 64) || null,
  );
  return raw;
}

export function deleteSession(rawToken: string | undefined) {
  if (!rawToken) return;
  db.prepare("DELETE FROM sessions WHERE id = ?").run(sha256(rawToken));
}

export function deleteUserSessions(userId: number, exceptRawToken?: string) {
  if (exceptRawToken) {
    db.prepare("DELETE FROM sessions WHERE user_id = ? AND id != ?").run(userId, sha256(exceptRawToken));
  } else {
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
  }
}

export function getSessionCookie(req: FastifyRequest): string | undefined {
  return parseCookies(req.headers.cookie)[SESSION_COOKIE];
}

function bearer(req: FastifyRequest, allowQueryToken: boolean): string | null {
  const h = req.headers.authorization;
  if (h?.startsWith("Bearer ")) return h.slice(7).trim();
  if (allowQueryToken) {
    const q = req.query as Record<string, string> | undefined;
    if (q?.token) return q.token;
  }
  return null;
}

function lookupToken(token: string): Actor | null {
  const hash = sha256(token);
  const admin = db.prepare("SELECT id, name FROM admins WHERE token_hash = ?").get(hash) as
    | { id: number; name: string }
    | undefined;
  if (admin) return { kind: "admin", id: admin.id, name: admin.name, role: "admin", via: "token" };
  const row = db
    .prepare(
      `SELECT t.id, t.name, t.scopes_json, t.revoked_at, t.expires_at, t.owner_user_id, u.disabled_at AS owner_disabled_at
       FROM tokens t
       LEFT JOIN users u ON u.id = t.owner_user_id
       WHERE t.token_hash = ?`,
    )
    .get(hash) as
    | {
        id: number;
        name: string;
        scopes_json: string;
        revoked_at: string | null;
        expires_at: string | null;
        owner_user_id: number | null;
        owner_disabled_at: string | null;
      }
    | undefined;
  if (!row || row.revoked_at) return null;
  if (row.owner_disabled_at) return null;
  if (row.expires_at) {
    const expired = db.prepare("SELECT ? <= datetime('now') AS exp").get(row.expires_at) as { exp: number };
    if (expired.exp) return null;
  }
  return {
    kind: "token",
    id: row.id,
    name: row.name,
    scopes: JSON.parse(row.scopes_json),
    owner_user_id: row.owner_user_id ?? null,
    via: "token",
  };
}

function lookupSession(rawToken: string): Actor | null {
  const id = sha256(rawToken);
  const row = db
    .prepare(
      `SELECT s.user_id, s.admin_id,
              u.email, u.display_name, u.role, u.groups_json, u.disabled_at, u.password_hash,
              a.name AS admin_name
       FROM sessions s
       LEFT JOIN users u ON u.id = s.user_id
       LEFT JOIN admins a ON a.id = s.admin_id
       WHERE s.id = ? AND s.expires_at > datetime('now')`,
    )
    .get(id) as any;
  if (!row) return null;
  if (row.user_id != null) {
    if (row.disabled_at) return null;
    let groups: string[] = [];
    try {
      const parsed = JSON.parse(row.groups_json ?? "[]");
      if (Array.isArray(parsed)) groups = parsed.map(String);
    } catch {
      groups = [];
    }
    return {
      kind: "user",
      id: row.user_id,
      email: row.email,
      display_name: row.display_name,
      role: row.role as Role,
      groups,
      has_password: Boolean(row.password_hash),
      via: "session",
    };
  }
  if (row.admin_id != null) {
    return {
      kind: "admin",
      id: row.admin_id,
      name: row.admin_name ?? "admin",
      role: "admin",
      via: "session",
    };
  }
  return null;
}

function touch(actor: Actor) {
  if (actor.kind === "token") {
    db.prepare("UPDATE tokens SET last_used_at = datetime('now') WHERE id = ?").run(actor.id);
  }
}

export function resolveActor(req: FastifyRequest, opts?: { allowQueryToken?: boolean }): Actor | null {
  const t = bearer(req, opts?.allowQueryToken === true);
  if (t) {
    const actor = lookupToken(t);
    if (actor) touch(actor);
    return actor;
  }
  const cookie = getSessionCookie(req);
  if (cookie) {
    return lookupSession(cookie);
  }
  return null;
}

export function isAdmin(actor: Actor | null | undefined): boolean {
  if (!actor) return false;
  return actor.kind === "admin" || (actor.kind === "user" && actor.role === "admin");
}

export function isEditorOrAdmin(actor: Actor | null | undefined): boolean {
  if (!actor) return false;
  return isAdmin(actor) || (actor.kind === "user" && actor.role === "editor");
}

export function isHuman(actor: Actor | null | undefined): actor is AdminInfo | UserInfo {
  if (!actor) return false;
  return actor.kind === "admin" || actor.kind === "user";
}

export function hasScope(actor: Actor, scope: string): boolean {
  if (isEditorOrAdmin(actor)) return true;
  if (actor.kind === "user") return scope === "skills:read";
  if (actor.kind !== "token") return false;
  return actor.scopes.includes(scope);
}

export function auditActor(actor: Actor, action: string, detail: unknown = {}) {
  audit(actor.kind, actor.id, action, detail);
}

export function csrfCheck(req: FastifyRequest, reply: FastifyReply, actor: Actor): boolean {
  if (actor.via !== "session") return true;
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  const originHeader = req.headers.origin;
  const refererHeader = req.headers.referer;
  const source = originHeader || refererHeader;
  if (!source) {
    // SameSite=Lax cookie protects cross-site form submits; allow missing Origin only for non-browser tests?
    // Actually browsers always send Origin on mutating fetch/form requests; keep strict if present, allow absent only when Fetch Metadata isn't cross-site.
    const secFetchSite = String(req.headers["sec-fetch-site"] ?? "");
    if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
      reply.code(403).send({ error: "csrf check failed" });
      return false;
    }
    return true;
  }
  try {
    const srcUrl = new URL(source);
    const allowedOrigins = new Set<string>();
    const pubBase = effectiveBaseUrl(req);
    if (pubBase) {
      try {
        allowedOrigins.add(new URL(pubBase).origin);
      } catch {
        // ignore invalid base url
      }
    }
    const reqHost = String(req.headers.host ?? "");
    if (reqHost) {
      allowedOrigins.add(`http://${reqHost}`);
      allowedOrigins.add(`https://${reqHost}`);
    }
    if (!allowedOrigins.has(srcUrl.origin)) {
      reply.code(403).send({ error: "csrf check failed" });
      return false;
    }
  } catch {
    reply.code(403).send({ error: "csrf check failed" });
    return false;
  }
  return true;
}

export async function requireHuman(req: FastifyRequest, reply: FastifyReply) {
  const actor = resolveActor(req, { allowQueryToken: false });
  if (!actor) {
    reply.code(401).send({ error: "unauthorized" });
    return;
  }
  if (!isHuman(actor)) {
    reply.code(403).send({ error: "forbidden: user or admin session required" });
    return;
  }
  if (!csrfCheck(req, reply, actor)) return;
  (req as any).actor = actor;
}

export async function requireEditor(req: FastifyRequest, reply: FastifyReply) {
  const actor = resolveActor(req, { allowQueryToken: false });
  if (!actor) {
    reply.code(401).send({ error: "unauthorized" });
    return;
  }
  if (!isEditorOrAdmin(actor)) {
    reply.code(403).send({ error: "forbidden: editor or admin role required" });
    return;
  }
  if (!csrfCheck(req, reply, actor)) return;
  (req as any).actor = actor;
}

export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  const actor = resolveActor(req, { allowQueryToken: false });
  if (!actor) {
    reply.code(401).send({ error: "unauthorized" });
    return;
  }
  if (!isAdmin(actor)) {
    reply.code(403).send({ error: "forbidden: admin role required" });
    return;
  }
  if (!csrfCheck(req, reply, actor)) return;
  (req as any).actor = actor;
}

// Keep alias for backwards compatibility, hardened to admin-only.
export async function adminGuard(req: FastifyRequest, reply: FastifyReply) {
  return requireAdmin(req, reply);
}
