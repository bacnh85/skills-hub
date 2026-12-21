import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db, audit, hashPassword, verifyPassword, genToken, sha256 } from "../db.ts";
import { config, oidcConfig, effectiveBaseUrl, timezoneConfig } from "../config.ts";
import {
  createSession,
  deleteSession,
  deleteUserSessions,
  getSessionCookie,
  setSessionCookie,
  clearSessionCookie,
  resolveActor,
  requireHuman,
  isHuman,
  isEditorOrAdmin,
  csrfCheck,
  type Actor,
} from "../auth.ts";
import {
  genOidcParams,
  buildAuthorizationUrl,
  exchangeCodeAndGetProfile,
  upsertOidcUser,
  fetchDiscovery,
  AuthError,
} from "../oidc.ts";

function safeRelativeRedirect(target: string | undefined, fallback = "/ui/index.html"): string {
  if (!target) return fallback;
  if (target.startsWith("/") && !target.startsWith("//") && !target.includes("\\")) {
    return target;
  }
  return fallback;
}

export function applyGroupDefaultsToToken(tokenId: number, groups: string[]) {
  if (!groups.length) return;
  const lowered = groups.map((g) => g.trim().toLowerCase()).filter(Boolean);
  if (!lowered.length) return;
  const placeholders = lowered.map(() => "?").join(",");
  const rows = db
    .prepare(`SELECT kind, target_id, pin FROM group_assignments WHERE LOWER(group_name) IN (${placeholders})`)
    .all(...lowered) as { kind: string; target_id: number; pin: string }[];
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO assignments (token_id, kind, target_id, pin) VALUES (?, ?, ?, ?)`,
  );
  for (const r of rows) {
    stmt.run(tokenId, r.kind, r.target_id, r.pin);
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function registerAuthRoutes(app: FastifyInstance) {
  // Public discovery endpoint for login UI
  app.get("/auth/providers", async (req) => {
    const userCount = (db.prepare("SELECT COUNT(*) n FROM users").get() as { n: number }).n;
    const oidc = oidcConfig();
    const oidcReady = oidc.enabled && Boolean(oidc.issuer) && Boolean(oidc.client_id);
    return {
      setup_required: userCount === 0,
      local_auth_enabled: config.LOCAL_AUTH_ENABLED,
      oidc: {
        enabled: oidcReady,
        display_name: oidc.display_name,
      },
      public_base_url: effectiveBaseUrl(req),
    };
  });

  // First-boot admin user creation (only when users table is empty)
  app.post("/auth/setup", async (req, reply) => {
    if (!config.LOCAL_AUTH_ENABLED) {
      return reply.code(403).send({ error: "local auth is disabled" });
    }
    const count = (db.prepare("SELECT COUNT(*) n FROM users").get() as { n: number }).n;
    if (count > 0) {
      return reply.code(409).send({ error: "setup already completed" });
    }
    const p = z
      .object({
        email: z.string().email().max(160),
        display_name: z.string().min(1).max(120),
        password: z.string().min(8).max(256),
      })
      .safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? "invalid input" });
    const email = p.data.email.trim().toLowerCase();
    const r = db
      .prepare(
        "INSERT INTO users (email, display_name, role, password_hash, last_login_at) VALUES (?, ?, 'admin', ?, datetime('now'))",
      )
      .run(email, p.data.display_name.trim(), hashPassword(p.data.password));
    const userId = Number(r.lastInsertRowid);
    const session = createSession({ userId }, "local", req);
    setSessionCookie(reply, session, req);
    audit("user", userId, "user.bootstrap", { email });
    reply.code(201);
    return {
      kind: "user",
      id: userId,
      email,
      display_name: p.data.display_name.trim(),
      role: "admin",
      groups: [],
      has_password: true,
      timezone: timezoneConfig().effective,
    };
  });

  // Local email/password login
  app.post("/auth/login", async (req, reply) => {
    if (!config.LOCAL_AUTH_ENABLED) {
      return reply.code(403).send({ error: "local auth is disabled" });
    }
    const p = z
      .object({
        email: z.string().min(1).max(160),
        password: z.string().min(1).max(256),
      })
      .safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: "email and password are required" });
    const email = p.data.email.trim().toLowerCase();
    const user = db.prepare("SELECT * FROM users WHERE LOWER(email) = ?").get(email) as any;
    if (!user || !verifyPassword(p.data.password, user.password_hash)) {
      audit("system", null, "auth.login.local_failed", { email });
      return reply.code(401).send({ error: "invalid email or password" });
    }
    if (user.disabled_at) {
      return reply.code(403).send({ error: "account is disabled" });
    }
    db.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(user.id);
    const session = createSession({ userId: user.id }, "local", req);
    setSessionCookie(reply, session, req);
    let groups: string[] = [];
    try {
      groups = JSON.parse(user.groups_json ?? "[]");
    } catch {
      groups = [];
    }
    audit("user", user.id, "auth.login.local", { email: user.email });
    return {
      kind: "user",
      id: user.id,
      email: user.email,
      display_name: user.display_name,
      role: user.role,
      groups,
      has_password: true,
      timezone: timezoneConfig().effective,
    };
  });

  // Break-glass admin token exchange into an HttpOnly cookie session
  app.post("/auth/admin-token", async (req, reply) => {
    const p = z.object({ token: z.string().min(1) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: "token required" });
    const admin = db.prepare("SELECT id, name FROM admins WHERE token_hash = ?").get(sha256(p.data.token.trim())) as
      | { id: number; name: string }
      | undefined;
    if (!admin) return reply.code(401).send({ error: "invalid admin token" });
    const session = createSession({ adminId: admin.id }, "admin_token", req);
    setSessionCookie(reply, session, req);
    audit("admin", admin.id, "auth.login.admin_token", {});
    return { kind: "admin", id: admin.id, name: admin.name, display_name: admin.name, role: "admin", groups: [], timezone: timezoneConfig().effective };
  });

  // Logout (works even if session already expired)
  app.post("/auth/logout", async (req, reply) => {
    const cookie = getSessionCookie(req);
    deleteSession(cookie);
    clearSessionCookie(reply, req);
    let endSessionUrl: string | null = null;
    const oidc = oidcConfig();
    if (oidc.enabled && oidc.issuer) {
      try {
        const doc = await fetchDiscovery(oidc.issuer);
        if (doc.end_session_endpoint) {
          endSessionUrl = doc.end_session_endpoint;
        }
      } catch {
        // non-fatal
      }
    }
    return { ok: true, end_session_url: endSessionUrl };
  });

  // OIDC / Pocket ID login initiation (PKCE S256)
  app.get("/auth/oidc/login", async (req, reply) => {
    const q = (req.query as Record<string, string>) ?? {};
    const redirectTo = safeRelativeRedirect(q.redirect_to ?? q.next, "/ui/index.html");
    const oidc = oidcConfig();
    if (!oidc.enabled || !oidc.issuer || !oidc.client_id) {
      return reply.redirect(`/ui/index.html?auth_error=${encodeURIComponent("SSO is not configured")}`);
    }
    try {
      db.prepare("DELETE FROM oidc_states WHERE created_at < datetime('now', '-15 minutes')").run();
      const { state, nonce, codeVerifier } = genOidcParams();
      db.prepare(
        "INSERT INTO oidc_states (state, nonce, code_verifier, redirect_to) VALUES (?, ?, ?, ?)",
      ).run(state, nonce, codeVerifier, redirectTo);
      const callbackUrl = `${effectiveBaseUrl(req)}/auth/oidc/callback`;
      const authUrl = await buildAuthorizationUrl(callbackUrl, state, nonce, codeVerifier);
      return reply.redirect(authUrl);
    } catch (e: any) {
      return reply.redirect(`/ui/index.html?auth_error=${encodeURIComponent(e?.message ?? "SSO login failed")}`);
    }
  });

  // OIDC / Pocket ID callback
  app.get("/auth/oidc/callback", async (req, reply) => {
    const q = (req.query as Record<string, string>) ?? {};
    if (q.error) {
      const msg = q.error_description || q.error;
      return reply.redirect(`/ui/index.html?auth_error=${encodeURIComponent(String(msg).slice(0, 200))}`);
    }
    if (!q.code || !q.state) {
      return reply.redirect(`/ui/index.html?auth_error=${encodeURIComponent("Missing code or state from SSO provider")}`);
    }
    const row = db
      .prepare("SELECT * FROM oidc_states WHERE state = ? AND created_at >= datetime('now', '-15 minutes')")
      .get(q.state) as { state: string; nonce: string; code_verifier: string; redirect_to: string | null } | undefined;
    if (!row) {
      return reply.redirect(`/ui/index.html?auth_error=${encodeURIComponent("Invalid or expired SSO state — please try again")}`);
    }
    // one-time consume
    db.prepare("DELETE FROM oidc_states WHERE state = ?").run(row.state);

    try {
      const callbackUrl = `${effectiveBaseUrl(req)}/auth/oidc/callback`;
      const profile = await exchangeCodeAndGetProfile(q.code, callbackUrl, row.code_verifier, row.nonce);
      const user = upsertOidcUser(profile);
      const session = createSession({ userId: user.id }, "oidc", req);
      setSessionCookie(reply, session, req);
      audit("user", user.id, "auth.login.oidc", {
        email: user.email,
        role: user.role,
        groups: user.groups,
        linked: user.linked,
        created: user.created,
      });
      return reply.redirect(safeRelativeRedirect(row.redirect_to ?? undefined, "/ui/index.html"));
    } catch (e: any) {
      const msg = e instanceof AuthError ? e.message : (e?.message ?? "SSO authentication failed");
      audit("system", null, "auth.login.oidc_failed", { error: msg.slice(0, 200) });
      return reply.redirect(`/ui/index.html?auth_error=${encodeURIComponent(msg.slice(0, 200))}`);
    }
  });

  // CLI loopback login start
  app.get("/auth/cli/start", async (req, reply) => {
    const q = (req.query as Record<string, string>) ?? {};
    const port = Number(q.port);
    const state = String(q.state ?? "").trim();
    const name = String(q.name ?? "cli").trim().slice(0, 64) || "cli";
    const wantWrite = q.write === "1" || q.write === "true";

    if (!Number.isInteger(port) || port < 1024 || port > 65535 || !state || state.length > 128) {
      return reply.code(400).send({ error: "invalid CLI login parameters (port 1024-65535 and state required)" });
    }

    const actor = resolveActor(req, { allowQueryToken: false });
    if (!actor || !isHuman(actor)) {
      const resume = `/auth/cli/start?port=${port}&state=${encodeURIComponent(state)}&name=${encodeURIComponent(name)}&write=${wantWrite ? "1" : "0"}`;
      const oidc = oidcConfig();
      if (oidc.enabled && oidc.issuer && oidc.client_id && !config.LOCAL_AUTH_ENABLED) {
        return reply.redirect(`/auth/oidc/login?redirect_to=${encodeURIComponent(resume)}`);
      }
      return reply.redirect(`/ui/index.html?next=${encodeURIComponent(resume)}`);
    }

    const canWrite = isEditorOrAdmin(actor);
    const effectiveWrite = wantWrite && canWrite;
    const label = actor.kind === "user" ? `${actor.display_name} (${actor.email})` : `${actor.name} (admin)`;
    const scopesLabel = effectiveWrite ? "skills:read, skills:write" : "skills:read";

    // minimal confirmation form matching the Skills Hub ledger palette
    reply.header("content-type", "text/html; charset=utf-8");
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Authorize CLI — Skills Hub</title>
<style>
  body { font-family: "IBM Plex Sans", system-ui, sans-serif; background: #f5f2ec; color: #1f2b26; margin: 0; display: grid; place-items: center; min-height: 100vh; padding: 24px; }
  .card { background: #fcfaf6; border: 1px solid #d9d3c7; border-radius: 6px; padding: 28px; max-width: 440px; width: 100%; box-shadow: 0 1px 2px rgba(31,43,38,.06); }
  h1 { margin: 0 0 8px; font-size: 1.35rem; }
  p { margin: 0 0 16px; color: #515c56; font-size: 0.95rem; line-height: 1.5; }
  dl { display: grid; grid-template-columns: auto 1fr; gap: 6px 16px; margin: 0 0 20px; font-size: 0.9rem; }
  dt { color: #515c56; }
  dd { margin: 0; font-family: "IBM Plex Mono", ui-monospace, monospace; }
  button { font: inherit; font-weight: 500; background: #1a5a43; color: #f4fbf7; border: 1px solid #1a5a43; padding: 10px 16px; border-radius: 3px; cursor: pointer; width: 100%; }
  button:hover { background: #185a43; }
</style>
</head>
<body>
<div class="card">
  <h1>Authorize skills-hub CLI</h1>
  <p>This will issue a personal client token and send it to your local CLI on <code>127.0.0.1:${port}</code>.</p>
  <dl>
    <dt>Account</dt><dd>${escapeHtml(label)}</dd>
    <dt>Token name</dt><dd>${escapeHtml(name)}</dd>
    <dt>Scopes</dt><dd>${escapeHtml(scopesLabel)}</dd>
  </dl>
  ${wantWrite && !canWrite ? `<p style="color:#7b2f1f;font-size:0.85rem">Note: your role (${escapeHtml(actor.role)}) is read-only; issuing skills:read only.</p>` : ""}
  <form method="post" action="/auth/cli/approve">
    <input type="hidden" name="port" value="${port}" />
    <input type="hidden" name="state" value="${escapeHtml(state)}" />
    <input type="hidden" name="name" value="${escapeHtml(name)}" />
    <input type="hidden" name="write" value="${effectiveWrite ? "1" : "0"}" />
    <button type="submit">Approve and return to CLI</button>
  </form>
</div>
</body>
</html>`;
  });

  // CLI loopback login approve — mints a personal ct_… token and redirects to localhost callback
  app.post("/auth/cli/approve", async (req, reply) => {
    const actor = resolveActor(req, { allowQueryToken: false });
    if (!actor || !isHuman(actor)) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    if (!csrfCheck(req, reply, actor)) return;

    const raw = (req.body ?? {}) as Record<string, unknown>;
    const port = Number(raw.port);
    const state = String(raw.state ?? "").trim();
    const name = String(raw.name ?? "cli").trim().slice(0, 64) || "cli";
    const wantWrite = raw.write === "1" || raw.write === "true" || raw.write === true;
    const respondJson = String(req.headers.accept ?? "").includes("application/json") && !String(req.headers["content-type"] ?? "").includes("form");

    if (!Number.isInteger(port) || port < 1024 || port > 65535 || !state || state.length > 128) {
      return reply.code(400).send({ error: "invalid CLI login parameters" });
    }
    if (wantWrite && !isEditorOrAdmin(actor)) {
      return reply.code(403).send({ error: "viewer role cannot mint skills:write tokens" });
    }

    const scopes = wantWrite ? ["skills:read", "skills:write"] : ["skills:read"];
    const token = genToken("ct");
    const ownerUserId = actor.kind === "user" ? actor.id : null;
    const r = db
      .prepare("INSERT INTO tokens (name, token_hash, prefix, scopes_json, owner_user_id) VALUES (?, ?, ?, ?, ?)")
      .run(name, sha256(token), token.slice(0, 8), JSON.stringify(scopes), ownerUserId);
    const tokenId = Number(r.lastInsertRowid);
    if (actor.kind === "user" && actor.groups.length > 0) {
      applyGroupDefaultsToToken(tokenId, actor.groups);
    }
    const emailLabel = actor.kind === "user" ? actor.email : actor.name;
    audit(actor.kind, actor.id, "token.create.cli", { name, scopes, token_id: tokenId });

    const callbackUrl = `http://127.0.0.1:${port}/callback?token=${encodeURIComponent(token)}&state=${encodeURIComponent(state)}&email=${encodeURIComponent(emailLabel)}`;
    if (respondJson) {
      return { ok: true, token_id: tokenId, token, redirect_url: callbackUrl };
    }
    return reply.redirect(callbackUrl);
  });

  // Current authenticated user/admin
  app.get("/api/me", { preHandler: requireHuman }, async (req) => {
    const actor = (req as any).actor as Actor;
    if (actor.kind === "user") {
      return {
        kind: "user",
        id: actor.id,
        email: actor.email,
        display_name: actor.display_name,
        role: actor.role,
        groups: actor.groups,
        has_password: actor.has_password,
        timezone: timezoneConfig().effective,
      };
    }
    return {
      kind: "admin",
      id: actor.id,
      email: null,
      display_name: (actor as any).name ?? "admin",
      role: "admin",
      groups: [],
      has_password: false,
      timezone: timezoneConfig().effective,
    };
  });

  // Change own password (for local accounts)
  app.put("/api/me/password", { preHandler: requireHuman }, async (req, reply) => {
    const actor = (req as any).actor as Actor;
    if (actor.kind !== "user") {
      return reply.code(400).send({ error: "break-glass admin tokens do not have a password; rotate the token in Settings" });
    }
    const p = z
      .object({
        current_password: z.string().optional(),
        new_password: z.string().min(8).max(256),
        revoke_other_sessions: z.boolean().default(false),
      })
      .safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? "invalid input" });
    const row = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(actor.id) as { password_hash: string | null } | undefined;
    if (!row) return reply.code(404).send({ error: "user not found" });
    if (row.password_hash && !verifyPassword(p.data.current_password ?? "", row.password_hash)) {
      return reply.code(401).send({ error: "current password is incorrect" });
    }
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(p.data.new_password), actor.id);
    if (p.data.revoke_other_sessions) {
      deleteUserSessions(actor.id, getSessionCookie(req));
    }
    audit("user", actor.id, "user.password.change", {});
    return { ok: true };
  });
}
