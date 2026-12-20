import Fastify from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { config, setBaseUrl, oidcConfig } from "./config.ts";
import { initDb, db, genToken, sha256, hashPassword, audit } from "./db.ts";
import { registerAuthRoutes } from "./routes/auth.ts";
import { registerUserRoutes } from "./routes/users.ts";
import { registerAdminRoutes } from "./routes/admin.ts";
import { registerPublicRoutes } from "./routes/public.ts";
import { registerMcp } from "./mcp/server.ts";
import { registerOpsRoutes } from "./routes/ops.ts";
import { startAiWorker } from "./ai/jobs.ts";
import { startSourceScheduler } from "./routes/scheduler.ts";
import { backfillSources } from "./ingest/import.ts";

const app = Fastify({ logger: false, bodyLimit: 30 * 1024 * 1024, trustProxy: config.TRUST_PROXY });

// Built-in form-urlencoded parser (zero deps) for /auth/cli/approve
app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => {
  try {
    const out: Record<string, string> = {};
    for (const [k, v] of new URLSearchParams(String(body ?? ""))) out[k] = v;
    done(null, out);
  } catch (e: any) {
    done(e);
  }
});

await initDb(config.DB_PATH);
backfillSources();

// first boot: create break-glass admin token (env or generated, printed once)
const adminRow = db.prepare("SELECT COUNT(*) n FROM admins").get() as { n: number };
if (adminRow.n === 0) {
  const token = config.ADMIN_TOKEN ?? genToken("sk");
  db.prepare("INSERT INTO admins (name, token_hash) VALUES (?,?)").run("admin", sha256(token));
  if (!config.ADMIN_TOKEN) {
    console.log("==============================================");
    console.log("Admin token (shown once, store it now):");
    console.log(token);
    console.log("==============================================");
  } else {
    console.log("Admin token from ADMIN_TOKEN env configured.");
  }
  audit("system", null, "admin.bootstrap", {});
}

// Optional first-boot local admin user from ADMIN_EMAIL + ADMIN_PASSWORD env vars
if (config.ADMIN_EMAIL && config.ADMIN_PASSWORD) {
  const userCount = (db.prepare("SELECT COUNT(*) n FROM users").get() as { n: number }).n;
  if (userCount === 0) {
    const email = config.ADMIN_EMAIL.trim().toLowerCase();
    const r = db
      .prepare("INSERT INTO users (email, display_name, role, password_hash) VALUES (?, ?, 'admin', ?)")
      .run(email, email.split("@")[0] || "Admin", hashPassword(config.ADMIN_PASSWORD));
    audit("system", null, "user.bootstrap.env", { user_id: Number(r.lastInsertRowid), email });
    console.log(`Initial admin user configured for ${email}.`);
  }
}

await app.register(cors, {
  credentials: true,
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);
    const pub = oidcConfig().public_base_url;
    if (pub) {
      try {
        if (new URL(pub).origin === origin) return cb(null, true);
      } catch {
        // ignore invalid public url
      }
    }
    try {
      const u = new URL(origin);
      if (u.hostname === "localhost" || u.hostname === "127.0.0.1") return cb(null, true);
    } catch {
      // ignore
    }
    return cb(null, false);
  },
});

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, "..", "public");
await app.register(fastifyStatic, { root: publicDir, prefix: "/ui/" });

app.get("/healthz", async () => ({ ok: true, time: new Date().toISOString() }));

registerAuthRoutes(app);
registerUserRoutes(app);
registerAdminRoutes(app);
registerOpsRoutes(app);
registerPublicRoutes(app);
registerMcp(app);
startAiWorker();
startSourceScheduler();

// the welcome payload moved to the UI — the root is just an entry point for humans
app.get("/", async (_req, reply) => reply.redirect("/ui/index.html"));

const start = async () => {
  try {
    await app.listen({ port: config.PORT, host: "0.0.0.0" });
    setBaseUrl(`http://localhost:${config.PORT}`);
    console.log(`skills-hub listening on :${config.PORT} — UI at /ui/index.html, MCP at /mcp`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
};

start();
