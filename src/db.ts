import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export function sha256(s: string | Buffer): string {
  return createHash("sha256").update(s).digest("hex");
}

export function genToken(prefix: string): string {
  return `${prefix}_${randomBytes(24).toString("hex")}`;
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const key = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString("hex");
  return `scrypt$${salt}$${key}`;
}

export function verifyPassword(password: string, stored: string | null | undefined): boolean {
  if (!stored) return false;
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  try {
    const derived = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
    const expected = Buffer.from(keyHex, "hex");
    if (derived.length !== expected.length) return false;
    return timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

const MIGRATIONS: Record<number, string> = {
  1: `
CREATE TABLE admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL DEFAULT 'admin',
  token_hash TEXT UNIQUE NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  description TEXT DEFAULT ''
);
CREATE TABLE skills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  current_version_id INTEGER,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','deprecated')),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','ingest','client')),
  security_flags_json TEXT DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE skill_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  skill_id INTEGER NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  semver TEXT NOT NULL,
  body TEXT NOT NULL,
  frontmatter_json TEXT NOT NULL DEFAULT '{}',
  lint_score INTEGER DEFAULT 0,
  lint_report_json TEXT DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('pending','approved','rejected')),
  author_kind TEXT NOT NULL DEFAULT 'admin' CHECK (author_kind IN ('admin','token')),
  author_token_id INTEGER,
  source_url TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(skill_id, semver)
);
CREATE TABLE skill_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  skill_version_id INTEGER NOT NULL REFERENCES skill_versions(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  content BLOB NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  UNIQUE(skill_version_id, path)
);
CREATE TABLE collections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  description TEXT DEFAULT ''
);
CREATE TABLE collection_items (
  collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  skill_id INTEGER NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  PRIMARY KEY (collection_id, skill_id)
);
CREATE TABLE tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  prefix TEXT NOT NULL,
  scopes_json TEXT NOT NULL DEFAULT '["skills:read"]',
  revoked_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id INTEGER NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('category','collection','skill')),
  target_id INTEGER NOT NULL,
  pin TEXT NOT NULL DEFAULT 'latest',
  UNIQUE(token_id, kind, target_id)
);
CREATE TABLE sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('github','git','direct','local')),
  auto_refresh_hours INTEGER,
  last_run_at TEXT,
  last_status TEXT,
  enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE ai_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('categorize','dedupe_review','improve_descriptions')),
  params_json TEXT DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','error')),
  result_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  actor_kind TEXT NOT NULL,
  actor_id INTEGER,
  action TEXT NOT NULL,
  detail_json TEXT DEFAULT '{}'
);
CREATE TABLE usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  token_id INTEGER,
  tool TEXT NOT NULL,
  skill_name TEXT,
  skill_version TEXT
);
`,
  2: `
CREATE TABLE tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL
);
CREATE TABLE skill_tags (
  skill_id INTEGER NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (skill_id, tag_id)
);
`,
  3: `
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`,
  4: `
CREATE TABLE chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content TEXT NOT NULL,
  reasoning TEXT,
  proposals_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_chat_session ON chat_messages(session_id, id);
`,
  5: `
CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('admin','editor','viewer')),
  password_hash TEXT,
  oidc_issuer TEXT,
  oidc_sub TEXT,
  groups_json TEXT NOT NULL DEFAULT '[]',
  disabled_at TEXT,
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(oidc_issuer, oidc_sub)
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  admin_id INTEGER REFERENCES admins(id) ON DELETE CASCADE,
  auth_method TEXT NOT NULL DEFAULT 'local',
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  user_agent TEXT,
  ip TEXT
);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);
CREATE TABLE oidc_states (
  state TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  redirect_to TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE group_assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('category','collection','skill')),
  target_id INTEGER NOT NULL,
  pin TEXT NOT NULL DEFAULT 'latest',
  UNIQUE(group_name, kind, target_id)
);
ALTER TABLE tokens ADD COLUMN owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE tokens ADD COLUMN expires_at TEXT;
ALTER TABLE skills ADD COLUMN owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE skill_versions ADD COLUMN author_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE skill_versions ADD COLUMN reviewed_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE chat_messages ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
`,
  6: `
ALTER TABLE sources ADD COLUMN canonical_key TEXT;
ALTER TABLE sources ADD COLUMN author TEXT;
ALTER TABLE sources ADD COLUMN ref TEXT;
ALTER TABLE sources ADD COLUMN subpath TEXT;
ALTER TABLE sources ADD COLUMN name_prefix TEXT NOT NULL DEFAULT '';
ALTER TABLE sources ADD COLUMN sync_mode TEXT NOT NULL DEFAULT 'all' CHECK (sync_mode IN ('all','selected'));
ALTER TABLE sources ADD COLUMN require_approval INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sources ADD COLUMN last_commit TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_sources_canonical_key ON sources(canonical_key) WHERE canonical_key IS NOT NULL;

ALTER TABLE skills ADD COLUMN source_id INTEGER REFERENCES sources(id) ON DELETE SET NULL;
ALTER TABLE skills ADD COLUMN upstream_path TEXT;
ALTER TABLE skills ADD COLUMN upstream_url TEXT;
ALTER TABLE skills ADD COLUMN upstream_commit TEXT;
ALTER TABLE skills ADD COLUMN upstream_content_hash TEXT;
ALTER TABLE skills ADD COLUMN upstream_category TEXT;
ALTER TABLE skills ADD COLUMN upstream_status TEXT NOT NULL DEFAULT 'ok' CHECK (upstream_status IN ('ok','removed'));
CREATE INDEX IF NOT EXISTS idx_skills_source_id ON skills(source_id);
`,
  7: `
ALTER TABLE skill_versions ADD COLUMN from_upstream INTEGER NOT NULL DEFAULT 0;
ALTER TABLE skill_versions ADD COLUMN content_hash TEXT;
ALTER TABLE skills ADD COLUMN category_overridden INTEGER NOT NULL DEFAULT 0;
`,
};

function loadMigrations(d: DatabaseSync) {
  d.exec(
    "CREATE TABLE IF NOT EXISTS migrations (num INTEGER PRIMARY KEY, applied_at TEXT DEFAULT (datetime('now')))",
  );
  const row = d.prepare("SELECT MAX(num) m FROM migrations").get() as { m: number | null };
  const current = row.m ?? 0;
  for (const num of Object.keys(MIGRATIONS).map(Number).sort((a, b) => a - b)) {
    if (num <= current) continue;
    d.exec(MIGRATIONS[num]);
    d.prepare("INSERT INTO migrations (num) VALUES (?)").run(num);
  }
}

export function openDatabase(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(resolve(path)), { recursive: true });
  const d = new DatabaseSync(path);
  if (path !== ":memory:") d.exec("PRAGMA journal_mode = WAL");
  d.exec("PRAGMA foreign_keys = ON"); // skill delete must cascade to collection_items/skill_tags
  loadMigrations(d);
  return d;
}

export function audit(
  db: DatabaseSync,
  actor_kind: "admin" | "user" | "token" | "system",
  actor_id: number | null,
  action: string,
  detail: unknown = {},
) {
  db.prepare(
    "INSERT INTO audit (actor_kind, actor_id, action, detail_json) VALUES (?,?,?,?)",
  ).run(actor_kind, actor_id, action, JSON.stringify(detail));
}

export function usageRow(db: DatabaseSync, tokenId: number | null, tool: string, skill?: string, version?: string) {
  db.prepare("INSERT INTO usage (token_id, tool, skill_name, skill_version) VALUES (?,?,?,?)").run(
    tokenId,
    tool,
    skill ?? null,
    version ?? null,
  );
}

const txDepth = new WeakMap<DatabaseSync, number>();
let savepointSeq = 0;

/**
 * Runs `fn` inside a SQLite transaction (`BEGIN IMMEDIATE` at depth 0,
 * `SAVEPOINT` when nested) so multi-module operations stay atomic.
 */
export function withTransaction<T>(
  db: DatabaseSync,
  fn: () => T,
  shouldCommit: (result: T) => boolean = () => true,
): T {
  const depth = txDepth.get(db) ?? 0;
  const sp = depth > 0 ? `sp_${++savepointSeq}` : null;
  if (sp) db.exec(`SAVEPOINT ${sp}`);
  else db.exec("BEGIN IMMEDIATE");
  txDepth.set(db, depth + 1);
  try {
    const res = fn();
    if (shouldCommit(res)) {
      if (sp) db.exec(`RELEASE SAVEPOINT ${sp}`);
      else db.exec("COMMIT");
    } else {
      if (sp) db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
      else db.exec("ROLLBACK");
    }
    return res;
  } catch (e) {
    if (sp) db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
    else db.exec("ROLLBACK");
    throw e;
  } finally {
    if (depth === 0) txDepth.delete(db);
    else txDepth.set(db, depth);
  }
}
