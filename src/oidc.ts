import { createHash, createPublicKey, randomBytes, verify as cryptoVerify, type JsonWebKey } from "node:crypto";
import type { Role } from "./config.ts";
import type { HubContext } from "./hub.ts";

export interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  end_session_endpoint?: string;
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
}

interface CacheEntry<T> {
  value: T;
  fetchedAt: number;
}

const CACHE_TTL_MS = 10 * 60 * 1000;

export interface OidcCache {
  discovery: Map<string, CacheEntry<OidcDiscovery>>;
  jwks: Map<string, CacheEntry<(JsonWebKey & { kid?: string; alg?: string; use?: string })[]>>;
  clear(): void;
}

export function createOidcCache(): OidcCache {
  const discovery = new Map<string, CacheEntry<OidcDiscovery>>();
  const jwks = new Map<string, CacheEntry<(JsonWebKey & { kid?: string; alg?: string; use?: string })[]>>();
  return {
    discovery,
    jwks,
    clear() {
      discovery.clear();
      jwks.clear();
    },
  };
}

function b64urlToBuf(input: string): Buffer {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(input.length / 4) * 4, "=");
  return Buffer.from(padded, "base64");
}

function bufToB64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function pkceChallenge(verifier: string): string {
  return bufToB64url(createHash("sha256").update(verifier).digest());
}

export function genOidcParams(): { state: string; nonce: string; codeVerifier: string } {
  return {
    state: bufToB64url(randomBytes(24)),
    nonce: bufToB64url(randomBytes(24)),
    codeVerifier: bufToB64url(randomBytes(32)),
  };
}

export async function fetchDiscovery(ctx: HubContext, issuer: string, force = false): Promise<OidcDiscovery> {
  const clean = issuer.replace(/\/+$/, "");
  if (!clean) throw new Error("OIDC issuer URL is not configured");
  const cached = ctx.oidcCache.discovery.get(clean);
  if (!force && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached.value;

  const url = `${clean}/.well-known/openid-configuration`;
  const res = await ctx.fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`OIDC discovery failed (${res.status}) at ${url}`);
  const doc = (await res.json()) as OidcDiscovery;
  if (!doc.issuer || !doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) {
    throw new Error("OIDC discovery document missing required endpoints");
  }
  ctx.oidcCache.discovery.set(clean, { value: doc, fetchedAt: Date.now() });
  return doc;
}

async function fetchJwks(ctx: HubContext, jwksUri: string, force = false) {
  const cached = ctx.oidcCache.jwks.get(jwksUri);
  if (!force && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached.value;

  const res = await ctx.fetch(jwksUri, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`JWKS fetch failed (${res.status}) at ${jwksUri}`);
  const data = (await res.json()) as { keys?: (JsonWebKey & { kid?: string; alg?: string; use?: string })[] };
  if (!Array.isArray(data.keys) || data.keys.length === 0) {
    throw new Error("JWKS document contains no keys");
  }
  ctx.oidcCache.jwks.set(jwksUri, { value: data.keys, fetchedAt: Date.now() });
  return data.keys;
}

function verifyJwsSignature(alg: string, signingInput: Buffer, sig: Buffer, jwk: JsonWebKey): boolean {
  const pubKey = createPublicKey({ key: jwk, format: "jwk" });
  switch (alg) {
    case "RS256":
      return cryptoVerify("sha256", signingInput, pubKey, sig);
    case "RS384":
      return cryptoVerify("sha384", signingInput, pubKey, sig);
    case "RS512":
      return cryptoVerify("sha512", signingInput, pubKey, sig);
    case "PS256":
      return cryptoVerify("sha256", signingInput, { key: pubKey, padding: 6 /* RSA_PKCS1_PSS_PADDING */, saltLength: -1 }, sig);
    case "PS384":
      return cryptoVerify("sha384", signingInput, { key: pubKey, padding: 6, saltLength: -1 }, sig);
    case "PS512":
      return cryptoVerify("sha512", signingInput, { key: pubKey, padding: 6, saltLength: -1 }, sig);
    case "ES256":
      return cryptoVerify("sha256", signingInput, { key: pubKey, dsaEncoding: "ieee-p1363" }, sig);
    case "ES384":
      return cryptoVerify("sha384", signingInput, { key: pubKey, dsaEncoding: "ieee-p1363" }, sig);
    case "ES512":
      return cryptoVerify("sha512", signingInput, { key: pubKey, dsaEncoding: "ieee-p1363" }, sig);
    case "EdDSA":
      return cryptoVerify(null, signingInput, pubKey, sig);
    default:
      throw new Error(`Unsupported ID token signing algorithm: ${alg}`);
  }
}

export async function verifyIdToken(
  ctx: HubContext,
  idToken: string,
  doc: OidcDiscovery,
  clientId: string,
  expectedNonce: string,
): Promise<Record<string, any>> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("Malformed ID token");
  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(b64urlToBuf(headerB64).toString("utf8")) as { alg?: string; kid?: string };
  if (!header.alg || header.alg === "none") throw new Error("Unsigned ID token rejected");

  const payload = JSON.parse(b64urlToBuf(payloadB64).toString("utf8")) as Record<string, any>;
  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "ascii");
  const sig = b64urlToBuf(sigB64);

  const pickKey = (keys: (JsonWebKey & { kid?: string; alg?: string; use?: string })[]) => {
    if (header.kid) return keys.find((k) => k.kid === header.kid);
    return keys.find((k) => (!k.use || k.use === "sig") && (!k.alg || k.alg === header.alg));
  };

  let keys = await fetchJwks(ctx, doc.jwks_uri, false);
  let jwk = pickKey(keys);
  if (!jwk) {
    // key rotation: force-refresh once
    keys = await fetchJwks(ctx, doc.jwks_uri, true);
    jwk = pickKey(keys);
  }
  if (!jwk) throw new Error(`No matching JWK found for kid=${header.kid ?? "(none)"}`);

  if (!verifyJwsSignature(header.alg, signingInput, sig, jwk)) {
    throw new Error("ID token signature verification failed");
  }

  const now = Math.floor(Date.now() / 1000);
  const skew = 60;
  if (String(payload.iss ?? "").replace(/\/+$/, "") !== doc.issuer.replace(/\/+$/, "")) {
    throw new Error(`ID token issuer mismatch: got '${payload.iss}'`);
  }
  const aud = payload.aud;
  const audList = Array.isArray(aud) ? aud.map(String) : [String(aud ?? "")];
  if (!audList.includes(clientId)) {
    throw new Error("ID token audience mismatch");
  }
  if (audList.length > 1 && payload.azp && payload.azp !== clientId) {
    throw new Error("ID token authorized party (azp) mismatch");
  }
  if (typeof payload.exp !== "number" || payload.exp + skew < now) {
    throw new Error("ID token expired");
  }
  if (typeof payload.nbf === "number" && payload.nbf - skew > now) {
    throw new Error("ID token not yet valid");
  }
  if (!payload.nonce || payload.nonce !== expectedNonce) {
    throw new Error("ID token nonce mismatch");
  }
  if (!payload.sub || typeof payload.sub !== "string") {
    throw new Error("ID token missing sub claim");
  }
  return payload;
}

export async function buildAuthorizationUrl(
  ctx: HubContext,
  redirectUri: string,
  state: string,
  nonce: string,
  codeVerifier: string,
): Promise<string> {
  const cfg = ctx.settings.oidc();
  if (!cfg.enabled || !cfg.issuer || !cfg.client_id) {
    throw new Error("OIDC is not fully configured");
  }
  const doc = await fetchDiscovery(ctx, cfg.issuer);
  const u = new URL(doc.authorization_endpoint);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", cfg.client_id);
  u.searchParams.set("redirect_uri", redirectUri);
  u.searchParams.set("scope", cfg.scopes || "openid profile email groups");
  u.searchParams.set("state", state);
  u.searchParams.set("nonce", nonce);
  u.searchParams.set("code_challenge", pkceChallenge(codeVerifier));
  u.searchParams.set("code_challenge_method", "S256");
  return u.toString();
}

export interface OidcProfile {
  issuer: string;
  sub: string;
  email: string;
  email_verified: boolean;
  display_name: string;
  groups: string[];
}

export async function exchangeCodeAndGetProfile(
  ctx: HubContext,
  code: string,
  redirectUri: string,
  codeVerifier: string,
  expectedNonce: string,
): Promise<OidcProfile> {
  const cfg = ctx.settings.oidc();
  const doc = await fetchDiscovery(ctx, cfg.issuer);
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: cfg.client_id,
    code_verifier: codeVerifier,
  });
  if (cfg.client_secret) {
    form.set("client_secret", cfg.client_secret);
  }
  const res = await ctx.fetch(doc.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: form.toString(),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`OIDC token exchange failed (${res.status}): ${body.slice(0, 200)}`);
  }
  const tok = (await res.json()) as { id_token?: string; access_token?: string };
  if (!tok.id_token) throw new Error("OIDC token response missing id_token");

  const idClaims = await verifyIdToken(ctx, tok.id_token, doc, cfg.client_id, expectedNonce);

  let merged: Record<string, any> = { ...idClaims };
  if (doc.userinfo_endpoint && tok.access_token) {
    try {
      const uiRes = await ctx.fetch(doc.userinfo_endpoint, {
        headers: { authorization: `Bearer ${tok.access_token}`, accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (uiRes.ok) {
        const uiData = (await uiRes.json()) as Record<string, any>;
        // ensure sub matches if userinfo returns sub
        if (!uiData.sub || uiData.sub === idClaims.sub) {
          merged = { ...idClaims, ...uiData };
        }
      }
    } catch {
      // non-fatal: fall back to verified ID token claims
    }
  }

  const rawGroups = merged.groups;
  const groups = Array.isArray(rawGroups)
    ? rawGroups.map((g) => String(g).trim()).filter(Boolean)
    : [];

  const sub = String(idClaims.sub);
  const email = String(merged.email ?? "").trim().toLowerCase();
  const preferred = String(merged.preferred_username ?? "").trim();
  const fallbackEmail = preferred ? `${preferred}@oidc.local` : `${sub.slice(0, 16)}@oidc.local`;
  const finalEmail = email || fallbackEmail;
  const displayName = String(merged.name ?? preferred ?? email ?? sub).trim();
  const emailVerified = Boolean(email && merged.email_verified !== false);

  return {
    issuer: doc.issuer.replace(/\/+$/, ""),
    sub,
    email: finalEmail,
    email_verified: emailVerified,
    display_name: displayName,
    groups,
  };
}

export async function testOidcDiscovery(ctx: HubContext, issuerOverride?: string) {
  const cfg = ctx.settings.oidc();
  const issuer = (issuerOverride ?? cfg.issuer).replace(/\/+$/, "");
  if (!issuer) return { ok: false, detail: "No OIDC issuer URL configured" };
  const started = Date.now();
  try {
    const doc = await fetchDiscovery(ctx, issuer, true);
    const keys = await fetchJwks(ctx, doc.jwks_uri, true);
    return {
      ok: true,
      ms: Date.now() - started,
      issuer: doc.issuer,
      authorization_endpoint: doc.authorization_endpoint,
      token_endpoint: doc.token_endpoint,
      userinfo_endpoint: doc.userinfo_endpoint ?? null,
      jwks_keys: keys.length,
      scopes_supported: doc.scopes_supported ?? [],
      pkce_s256: doc.code_challenge_methods_supported?.includes("S256") ?? null,
    };
  } catch (e: any) {
    return { ok: false, ms: Date.now() - started, detail: e?.message ?? "OIDC discovery failed" };
  }
}

export function resolveOidcRole(ctx: HubContext, groups: string[], existingRole?: Role, isFirstUser = false): Role {
  const cfg = ctx.settings.oidc();
  const hasMapping = cfg.admin_groups.length > 0 || cfg.editor_groups.length > 0;
  if (hasMapping) {
    const norm = new Set(groups.map((g) => g.trim().toLowerCase()));
    if (cfg.admin_groups.some((g) => norm.has(g.trim().toLowerCase()))) return "admin";
    if (cfg.editor_groups.some((g) => norm.has(g.trim().toLowerCase()))) return "editor";
    return cfg.default_role;
  }
  if (existingRole) return existingRole;
  if (isFirstUser && cfg.first_user_admin) return "admin";
  return cfg.default_role;
}

export class AuthError extends Error {
  status: number;
  constructor(message: string, status = 403) {
    super(message);
    this.status = status;
  }
}

export function upsertOidcUser(ctx: HubContext, profile: OidcProfile): {
  id: number;
  email: string;
  display_name: string;
  role: Role;
  groups: string[];
  linked: boolean;
  created: boolean;
} {
  const cfg = ctx.settings.oidc();
  let row = ctx.db
    .prepare("SELECT * FROM users WHERE oidc_issuer = ? AND oidc_sub = ?")
    .get(profile.issuer, profile.sub) as any;

  let linked = false;
  let created = false;

  if (!row && profile.email && profile.email_verified) {
    const byEmail = ctx.db
      .prepare("SELECT * FROM users WHERE LOWER(email) = LOWER(?)")
      .get(profile.email) as any;
    if (byEmail) {
      if (byEmail.oidc_issuer && byEmail.oidc_sub && (byEmail.oidc_issuer !== profile.issuer || byEmail.oidc_sub !== profile.sub)) {
        throw new AuthError("This email is already linked to a different SSO identity", 409);
      }
      ctx.db.prepare("UPDATE users SET oidc_issuer = ?, oidc_sub = ? WHERE id = ?").run(
        profile.issuer,
        profile.sub,
        byEmail.id,
      );
      row = { ...byEmail, oidc_issuer: profile.issuer, oidc_sub: profile.sub };
      linked = true;
    }
  }

  if (!row) {
    if (!cfg.auto_provision) {
      throw new AuthError("Auto-provisioning is disabled. Ask an admin to create your account first.", 403);
    }
    const count = (ctx.db.prepare("SELECT COUNT(*) n FROM users").get() as { n: number }).n;
    const role = resolveOidcRole(ctx, profile.groups, undefined, count === 0);
    const r = ctx.db
      .prepare(
        `INSERT INTO users (email, display_name, role, oidc_issuer, oidc_sub, groups_json, last_login_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`,
      )
      .run(profile.email, profile.display_name, role, profile.issuer, profile.sub, JSON.stringify(profile.groups));
    created = true;
    return {
      id: Number(r.lastInsertRowid),
      email: profile.email,
      display_name: profile.display_name,
      role,
      groups: profile.groups,
      linked: false,
      created: true,
    };
  }

  if (row.disabled_at) {
    throw new AuthError("Your account has been disabled", 403);
  }

  const nextRole = resolveOidcRole(ctx, profile.groups, row.role as Role, false);
  ctx.db.prepare(
    `UPDATE users SET role = ?, groups_json = ?, display_name = ?, last_login_at = datetime('now') WHERE id = ?`,
  ).run(nextRole, JSON.stringify(profile.groups), profile.display_name || row.display_name, row.id);

  return {
    id: row.id,
    email: row.email,
    display_name: profile.display_name || row.display_name,
    role: nextRole,
    groups: profile.groups,
    linked,
    created,
  };
}
