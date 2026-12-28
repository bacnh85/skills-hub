import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import type { DatabaseSync } from "node:sqlite";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv, createSettings, type EnvConfig, type RuntimeSettings } from "./config.ts";
import { openDatabase, audit as writeAudit, usageRow as writeUsageRow, genToken, sha256, hashPassword } from "./db.ts";
import { createCatalog, type Catalog } from "./skills/catalog.ts";
import { createAccess, type Access } from "./access.ts";
import { createOidcCache, type OidcCache } from "./oidc.ts";
import { createLiveSourceFetcher, type SourceFetcher } from "./ingest/fetchers.ts";
import { createUpstreamSync, type UpstreamSync } from "./ingest/sync.ts";
import { createOpenAiLlmClient, type LlmClient } from "./ai/llm.ts";
import { createAiDesk, type AiDesk } from "./ai/desk.ts";
import { registerAuthRoutes } from "./routes/auth.ts";
import { registerUserRoutes } from "./routes/users.ts";
import { registerAdminRoutes } from "./routes/admin.ts";
import { registerOpsRoutes } from "./routes/ops.ts";
import { registerPublicRoutes } from "./routes/public.ts";
import { registerMcp } from "./mcp/server.ts";

export interface HubContext {
  db: DatabaseSync;
  env: EnvConfig;
  settings: RuntimeSettings;
  fetch: typeof globalThis.fetch;
  catalog: Catalog;
  access: Access;
  upstreamSync: UpstreamSync;
  aiDesk: AiDesk;
  oidcCache: OidcCache;
  audit(actor_kind: "admin" | "user" | "token" | "system", actor_id: number | null, action: string, detail?: unknown): void;
  usageRow(tokenId: number | null, tool: string, skill?: string, version?: string): void;
}

export interface HubOptions {
  dbPath?: string;
  env?: Record<string, string | undefined>;
  fetch?: typeof globalThis.fetch;
  sourceFetcher?: SourceFetcher;
  llmClient?: LlmClient;
  publicDir?: string;
  onWarn?: (msg: string) => void;
}

export interface HubBootstrapInfo {
  adminTokenCreated: boolean;
  adminTokenFromEnv: boolean;
  adminToken?: string;
  adminUserCreated?: string;
}

export interface Hub {
  app: FastifyInstance;
  ctx: HubContext;
  env: EnvConfig;
  settings: RuntimeSettings;
  bootstrap: HubBootstrapInfo;
  startWorkers(): void;
  stopWorkers(): void;
  close(): Promise<void>;
}

function startAiWorker(ctx: HubContext): () => void {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await ctx.aiDesk.system().runNextQueuedJob();
    } catch {
      // worker must never crash the process
    } finally {
      running = false;
    }
  }, 5000);
  timer.unref?.();
  return () => clearInterval(timer);
}

function startSourceScheduler(ctx: HubContext): () => void {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await ctx.upstreamSync.system().syncDueSources();
    } catch {
      // never crash the process
    } finally {
      running = false;
    }
  }, 60_000);
  timer.unref?.();
  return () => clearInterval(timer);
}

export async function createHub(opts: HubOptions = {}): Promise<Hub> {
  const env = parseEnv(opts.env ?? process.env);
  const db = openDatabase(opts.dbPath ?? env.DB_PATH);
  const settings = createSettings(db, env, { onWarn: opts.onWarn });
  const audit: HubContext["audit"] = (actorKind, actorId, action, detail) =>
    writeAudit(db, actorKind, actorId, action, detail);
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const catalog = createCatalog({
    db,
    publicSkillAccess: env.PUBLIC_SKILL_ACCESS,
    audit,
  });
  const access = createAccess({
    db,
    previewToken: (id) => catalog.system().previewToken(id),
    audit,
  });
  const fetcher =
    opts.sourceFetcher ??
    createLiveSourceFetcher({
      allowLocalIngest: env.ALLOW_LOCAL_INGEST,
      githubToken: env.GITHUB_TOKEN,
      fetch: fetchFn,
    });
  const upstreamSync = createUpstreamSync({
    db,
    catalog: catalog.ingest,
    fetcher,
    audit,
  });
  const llm =
    opts.llmClient ??
    createOpenAiLlmClient({
      getConfig: () => settings.ai(),
      fetch: fetchFn,
    });
  const aiDesk = createAiDesk({
    db,
    catalog,
    llm,
    audit,
  });
  const ctx: HubContext = {
    db,
    env,
    settings,
    fetch: fetchFn,
    catalog,
    access,
    upstreamSync,
    aiDesk,
    oidcCache: createOidcCache(),
    audit,
    usageRow: (tokenId, tool, skill, version) => writeUsageRow(db, tokenId, tool, skill, version),
  };

  upstreamSync.system().backfillSources();

  const bootstrap: HubBootstrapInfo = {
    adminTokenCreated: false,
    adminTokenFromEnv: false,
  };

  // First boot: create break-glass admin token (env or generated, returned silently)
  const adminRow = db.prepare("SELECT COUNT(*) n FROM admins").get() as { n: number };
  if (adminRow.n === 0) {
    const token = env.ADMIN_TOKEN ?? genToken("sk");
    db.prepare("INSERT INTO admins (name, token_hash) VALUES (?,?)").run("admin", sha256(token));
    bootstrap.adminTokenCreated = true;
    bootstrap.adminTokenFromEnv = Boolean(env.ADMIN_TOKEN);
    if (!env.ADMIN_TOKEN) {
      bootstrap.adminToken = token;
    }
    ctx.audit("system", null, "admin.bootstrap", {});
  }

  // Optional first-boot local admin user from ADMIN_EMAIL + ADMIN_PASSWORD env vars
  if (env.ADMIN_EMAIL && env.ADMIN_PASSWORD) {
    const userCount = (db.prepare("SELECT COUNT(*) n FROM users").get() as { n: number }).n;
    if (userCount === 0) {
      const email = env.ADMIN_EMAIL.trim().toLowerCase();
      const r = db
        .prepare("INSERT INTO users (email, display_name, role, password_hash) VALUES (?, ?, 'admin', ?)")
        .run(email, email.split("@")[0] || "Admin", hashPassword(env.ADMIN_PASSWORD));
      ctx.audit("system", null, "user.bootstrap.env", { user_id: Number(r.lastInsertRowid), email });
      bootstrap.adminUserCreated = email;
    }
  }

  const app = Fastify({ logger: false, bodyLimit: 30 * 1024 * 1024, trustProxy: env.TRUST_PROXY });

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

  await app.register(cors, {
    credentials: true,
    origin: (origin, cb) => {
      if (!origin) return cb(null, true);
      const pub = settings.oidc().public_base_url;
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
  const publicDir = opts.publicDir ?? join(here, "..", "public");
  await app.register(fastifyStatic, { root: publicDir, prefix: "/ui/" });

  app.get("/healthz", async () => ({ ok: true, time: new Date().toISOString() }));

  registerAuthRoutes(app, ctx);
  registerUserRoutes(app, ctx);
  registerAdminRoutes(app, ctx);
  registerOpsRoutes(app, ctx);
  registerPublicRoutes(app, ctx);
  registerMcp(app, ctx);

  // Root redirects humans to the UI
  app.get("/", async (_req, reply) => reply.redirect("/ui/index.html"));

  let stopFns: (() => void)[] | null = null;
  let closed = false;

  const startWorkers = () => {
    if (closed || stopFns) return;
    stopFns = [startAiWorker(ctx), startSourceScheduler(ctx)];
  };

  const stopWorkers = () => {
    if (!stopFns) return;
    for (const stop of stopFns) stop();
    stopFns = null;
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    stopWorkers();
    await app.close();
    ctx.oidcCache.clear();
    ctx.catalog.clearUndo();
    db.close();
  };

  return {
    app,
    ctx,
    env,
    settings,
    bootstrap,
    startWorkers,
    stopWorkers,
    close,
  };
}
