// Minimal Pocket ID–compatible OIDC stub for E2E & local testing.
// Generates an ephemeral RS256 keypair, serves discovery + JWKS + PKCE S256 /token + /userinfo.
import { createServer } from "node:http";
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";

const port = Number(process.argv[2] ?? 8903);
const ISSUER = `http://localhost:${port}`;
const KID = "stub-key-1";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pubJwk = {
  ...publicKey.export({ format: "jwk" }),
  kid: KID,
  alg: "RS256",
  use: "sig",
};

const b64url = (input: Buffer | string) =>
  Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function signJwt(payload: Record<string, any>): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: KID }));
  const body = b64url(JSON.stringify(payload));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${body}`);
  const sig = signer.sign(privateKey);
  return `${header}.${body}.${b64url(sig)}`;
}

interface TestUser {
  sub: string;
  email: string;
  email_verified: boolean;
  name: string;
  groups: string[];
}

let currentUser: TestUser = {
  sub: "pocket-user-1",
  email: "sso-admin@example.com",
  email_verified: true,
  name: "Pocket Admin",
  groups: ["skills-admins"],
};

const authCodes = new Map<string, {
  client_id: string;
  redirect_uri: string;
  nonce: string;
  code_challenge: string;
  user: TestUser;
}>();

const accessTokens = new Map<string, TestUser>();

const server = createServer(async (req, res) => {
  const u = new URL(req.url ?? "/", ISSUER);

  if (u.pathname === "/.well-known/openid-configuration") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        userinfo_endpoint: `${ISSUER}/userinfo`,
        jwks_uri: `${ISSUER}/jwks.json`,
        end_session_endpoint: `${ISSUER}/logout`,
        scopes_supported: ["openid", "profile", "email", "groups"],
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      }),
    );
    return;
  }

  if (u.pathname === "/jwks.json") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keys: [pubJwk] }));
    return;
  }

  // Test control endpoint to switch simulated Pocket ID user & groups
  if (u.pathname === "/test/set-user" && req.method === "POST") {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    currentUser = {
      sub: body.sub ?? currentUser.sub,
      email: body.email ?? currentUser.email,
      email_verified: body.email_verified ?? true,
      name: body.name ?? currentUser.name,
      groups: Array.isArray(body.groups) ? body.groups : [],
    };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, user: currentUser }));
    return;
  }

  if (u.pathname === "/authorize" && req.method === "GET") {
    const client_id = u.searchParams.get("client_id") ?? "";
    const redirect_uri = u.searchParams.get("redirect_uri") ?? "";
    const state = u.searchParams.get("state") ?? "";
    const nonce = u.searchParams.get("nonce") ?? "";
    const code_challenge = u.searchParams.get("code_challenge") ?? "";
    const method = u.searchParams.get("code_challenge_method") ?? "";
    if (!client_id || !redirect_uri || !state || !code_challenge || method !== "S256") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_request", error_description: "PKCE S256 required" }));
      return;
    }
    const code = randomBytes(16).toString("hex");
    authCodes.set(code, { client_id, redirect_uri, nonce, code_challenge, user: { ...currentUser } });
    const target = new URL(redirect_uri);
    target.searchParams.set("code", code);
    target.searchParams.set("state", state);
    res.writeHead(302, { location: target.toString() });
    res.end();
    return;
  }

  if (u.pathname === "/token" && req.method === "POST") {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
    const code = params.get("code") ?? "";
    const verifier = params.get("code_verifier") ?? "";
    const entry = authCodes.get(code);
    authCodes.delete(code);
    if (!entry) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_grant" }));
      return;
    }
    const computed = b64url(createHash("sha256").update(verifier).digest());
    if (computed !== entry.code_challenge) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_grant", error_description: "PKCE verification failed" }));
      return;
    }
    const now = Math.floor(Date.now() / 1000);
    const idToken = signJwt({
      iss: ISSUER,
      sub: entry.user.sub,
      aud: entry.client_id,
      iat: now,
      exp: now + 300,
      nonce: entry.nonce,
      email: entry.user.email,
      email_verified: entry.user.email_verified,
      name: entry.user.name,
      groups: entry.user.groups,
    });
    const accessToken = `at_${randomBytes(16).toString("hex")}`;
    accessTokens.set(accessToken, entry.user);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ access_token: accessToken, token_type: "Bearer", expires_in: 300, id_token: idToken }));
    return;
  }

  if (u.pathname === "/userinfo") {
    const auth = req.headers.authorization ?? "";
    const tok = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const user = accessTokens.get(tok);
    if (!user) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(user));
    return;
  }

  res.writeHead(404).end("not found");
});

server.listen(port, "127.0.0.1", () => {
  console.log(`oidc-stub listening on ${ISSUER}`);
});
