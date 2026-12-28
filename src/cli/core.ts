// Deep CLI sync core: manifest/lock, auth store, tree hashing, HubTransport seam,
// and two-way sync/push/status operations with zero process.exit or console output.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { gunzipSync } from "node:zlib";
import * as tar from "tar";
import { safeMatter } from "../skills/frontmatter.ts";

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

export class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliError";
  }
}

export interface Manifest {
  hub: string;
  skills: Record<string, string>; // name -> semver | "latest"
}

export interface LockEntry {
  version: string;
  origin: string;
  files: Record<string, string>; // path -> sha256
}

export type Lock = Record<string, LockEntry>;

export interface AuthEntry {
  token: string;
  email?: string;
  saved_at: string;
}

export type AuthStore = Record<string, AuthEntry>;

export interface SyncPaths {
  skillsDir: string;
  manifest: string;
  lock: string;
}

export interface RemoteSkillSummary {
  name: string;
  version: string;
  description?: string;
  category?: string | null;
  pin?: string;
}

export interface PublishSkillInput {
  name: string;
  description: string;
  body_md: string;
  version?: string;
  files: { path: string; content: string }[];
}

export interface PublishSkillResult {
  semver: string;
  status: "approved" | "pending";
}

export interface HubTransport {
  listSkills(): Promise<RemoteSkillSummary[]>;
  fetchBundle(name: string, version: string): Promise<Buffer>;
  publishSkill(input: PublishSkillInput): Promise<PublishSkillResult>;
}

export type SyncItemResult =
  | { name: string; version: string; outcome: "synced" | "up_to_date" | "conflict" }
  | { name: string; version: string; outcome: "error"; error: string };

export interface SyncOutcome {
  items: SyncItemResult[];
  failures: number;
  lockUpdated: boolean;
}

export type PushItemResult =
  | { name: string; outcome: "unchanged"; skippedBinaries: string[] }
  | { name: string; outcome: "pushed"; version: string; status: "approved" | "pending"; skippedBinaries: string[] }
  | { name: string; outcome: "error"; error: string; skippedBinaries: string[] };

export interface PushOutcome {
  items: PushItemResult[];
  failures: number;
  manifestUpdated: boolean;
}

export interface StatusReport {
  dirty: string[];
  stale: string[];
  pendingPush: string[];
  ok: string[];
}

// ---------- config & auth store ----------

export function normalizeHub(hub: string): string {
  return hub.replace(/\/+$/, "");
}

export function pathsFor(global: boolean, cwd: string, homeDir: string = process.env.HOME ?? "~"): SyncPaths {
  const base = global ? join(homeDir, ".agents") : join(cwd, ".agents");
  return {
    skillsDir: join(base, "skills"),
    manifest: join(base, "skills.json"),
    lock: join(base, "skills.lock.json"),
  };
}

export function readJson<T>(p: string): T | null {
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as T;
  } catch (e: any) {
    throw new CliError(`${p} is not valid JSON: ${e.message}`);
  }
}

export function loadManifest(manifestPath: string): Manifest | null {
  const m = readJson<Manifest>(manifestPath);
  if (m && (!m.skills || typeof m.skills !== "object")) {
    throw new CliError("manifest: 'skills' must be an object of name -> version");
  }
  return m;
}

export function loadLock(lockPath: string): Lock {
  return readJson<Lock>(lockPath) ?? {};
}

export function authStorePath(homeDir: string = process.env.HOME ?? "~"): string {
  return join(homeDir, ".agents", "auth.json");
}

export function loadAuthStore(homeDir: string = process.env.HOME ?? "~"): AuthStore {
  return readJson<AuthStore>(authStorePath(homeDir)) ?? {};
}

export function saveAuthStore(store: AuthStore, homeDir: string = process.env.HOME ?? "~"): void {
  const p = authStorePath(homeDir);
  mkdirSync(join(homeDir, ".agents"), { recursive: true });
  writeFileSync(p, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
}

export function resolveToken(opts: {
  hubUrl?: string;
  envToken?: string;
  homeDir?: string;
}): string {
  if (opts.envToken) return opts.envToken;
  if (opts.hubUrl) {
    const entry = loadAuthStore(opts.homeDir)[normalizeHub(opts.hubUrl)];
    if (entry?.token) return entry.token;
  }
  return "";
}

// ---------- local tree helpers ----------

export function walkFiles(dir: string, base = dir, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".DS_Store" || e.name.startsWith(".git")) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, base, out);
    else if (e.isFile()) out.push(p.slice(base.length + 1).split("\\").join("/"));
  }
  return out;
}

export function hashTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of walkFiles(dir)) out[rel] = sha256(readFileSync(join(dir, rel)));
  return out;
}

export const sha256OfFiles = (files: Record<string, string>) =>
  sha256(JSON.stringify(Object.entries(files).sort()));

// ---------- live HTTP HubTransport adapter ----------

export function createHttpHubTransport(opts: {
  hubUrl: string;
  token: string;
  fetch?: typeof globalThis.fetch;
}): HubTransport {
  const hub = normalizeHub(opts.hubUrl);
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const authHeader: Record<string, string> = opts.token ? { authorization: `Bearer ${opts.token}` } : {};

  return {
    async listSkills() {
      const res = await fetchFn(`${hub}/s/index.json`, { headers: { ...authHeader } });
      if (res.status === 401) throw new CliError("token rejected by hub (401) — try 'skills-hub login'");
      if (!res.ok) throw new CliError(`hub skill index failed: HTTP ${res.status}`);
      return (await res.json()) as RemoteSkillSummary[];
    },

    async fetchBundle(name, version) {
      const u = `${hub}/s/${encodeURIComponent(name)}/${encodeURIComponent(version)}.tgz`;
      const res = await fetchFn(u, { headers: { ...authHeader } });
      if (res.status === 401) throw new CliError(`token rejected (401) fetching ${name}@${version}`);
      if (res.status === 403) throw new CliError(`skill '${name}' is not assigned to this token`);
      if (res.status === 404) throw new CliError(`skill '${name}' version '${version}' not found on hub`);
      if (!res.ok) throw new CliError(`fetch ${name}@${version} failed: HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    },

    async publishSkill(input) {
      const u = `${hub}/s/${encodeURIComponent(input.name)}/versions`;
      const res = await fetchFn(u, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...authHeader,
        },
        body: JSON.stringify({
          description: input.description,
          body_md: input.body_md,
          ...(input.version ? { version: input.version } : {}),
          files: input.files,
        }),
      });
      const text = await res.text();
      let json: any = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      if (res.status === 401) throw new CliError("token rejected by hub (401) — try 'skills-hub login'");
      if (!res.ok) {
        throw new CliError(json?.error || `publish ${input.name} failed: HTTP ${res.status}`);
      }
      if (!json?.semver || (json.status !== "approved" && json.status !== "pending")) {
        throw new CliError(`unexpected hub reply: ${text.slice(0, 200)}`);
      }
      return { semver: String(json.semver), status: json.status };
    },
  };
}

// ---------- sync (pull) ----------

export async function syncSkills(opts: {
  paths: SyncPaths;
  hubUrl: string;
  manifest: Manifest;
  lock: Lock;
  force: boolean;
  transport: HubTransport;
}): Promise<SyncOutcome> {
  const { paths: p, hubUrl, manifest, lock, force, transport } = opts;
  const items: SyncItemResult[] = [];
  let failures = 0;
  let lockUpdated = false;

  const listed = await transport.listSkills();
  for (const [name, pin] of Object.entries(manifest.skills ?? {})) {
    const target =
      pin === "latest"
        ? listed.find((s) => s.name === name)?.version
        : pin;
    if (!target) {
      throw new CliError(`skill '${name}' not visible to this token`);
    }
    const dir = join(p.skillsDir, name);
    const prev = lock[name];
    const localHashes = existsSync(dir) ? hashTree(dir) : null;

    if (localHashes && prev && sha256OfFiles(localHashes) !== sha256OfFiles(prev.files) && !force) {
      items.push({ name, version: target, outcome: "conflict" });
      failures++;
      continue;
    }
    if (localHashes && prev && prev.version === target && sha256OfFiles(localHashes) === sha256OfFiles(prev.files)) {
      items.push({ name, version: target, outcome: "up_to_date" });
      continue;
    }

    mkdirSync(p.skillsDir, { recursive: true });
    let buf: Buffer;
    try {
      buf = await transport.fetchBundle(name, target);
    } catch (e: any) {
      items.push({ name, version: target, outcome: "error", error: String(e?.message ?? e) });
      failures++;
      continue;
    }

    const tmp = mkdtempSync(join(tmpdir(), "hub-sync-"));
    const extracted = join(tmp, "extracted");
    try {
      const inner = gunzipSync(buf);
      mkdirSync(extracted, { recursive: true });
      await pipeline(Readable.from(inner), tar.x({ cwd: extracted, strip: 1 }));
      rmSync(dir, { recursive: true, force: true });
      renameSync(extracted, dir);
      lock[name] = { version: target, origin: hubUrl, files: hashTree(dir) };
      lockUpdated = true;
      items.push({ name, version: target, outcome: "synced" });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  if (lockUpdated) {
    writeFileSync(p.lock, JSON.stringify(lock, null, 2) + "\n");
  }
  return { items, failures, lockUpdated };
}

// ---------- push ----------

export async function pushSkills(opts: {
  paths: SyncPaths;
  hubUrl: string;
  names: string[];
  lock: Lock;
  manifest: Manifest | null;
  transport: HubTransport;
}): Promise<PushOutcome> {
  const { paths: p, hubUrl, names, lock, manifest, transport } = opts;
  if (!existsSync(p.skillsDir)) throw new CliError(`no skills dir at ${p.skillsDir}`);

  const all = readdirSync(p.skillsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(p.skillsDir, e.name, "SKILL.md")))
    .map((e) => e.name);
  const targets = names.length ? names : all;
  const items: PushItemResult[] = [];
  let failures = 0;
  let manifestUpdated = false;

  for (const name of targets) {
    if (!all.includes(name)) {
      items.push({
        name,
        outcome: "error",
        error: `not a skill dir (missing SKILL.md) under ${p.skillsDir}`,
        skippedBinaries: [],
      });
      failures++;
      continue;
    }

    const dir = join(p.skillsDir, name);
    const hashes = hashTree(dir);
    const prev = lock[name];
    if (prev && sha256OfFiles(hashes) === sha256OfFiles(prev.files)) {
      items.push({ name, outcome: "unchanged", skippedBinaries: [] });
      continue;
    }

    let doc: ReturnType<typeof safeMatter>;
    try {
      doc = safeMatter(readFileSync(join(dir, "SKILL.md"), "utf8"));
    } catch (e: any) {
      items.push({ name, outcome: "error", error: `SKILL.md unreadable: ${e.message}`, skippedBinaries: [] });
      failures++;
      continue;
    }

    const description = String(doc.data.description ?? "").trim();
    if (!description) {
      items.push({
        name,
        outcome: "error",
        error: "SKILL.md frontmatter needs a description (hub lint rejects it otherwise)",
        skippedBinaries: [],
      });
      failures++;
      continue;
    }

    const files: { path: string; content: string }[] = [];
    const skippedBinaries: string[] = [];
    for (const rel of walkFiles(dir)) {
      if (rel === "SKILL.md") continue;
      const buf = readFileSync(join(dir, rel));
      if (buf.includes(0)) {
        skippedBinaries.push(rel);
        continue;
      }
      files.push({ path: rel, content: buf.toString("utf8") });
    }

    let published: PublishSkillResult;
    try {
      published = await transport.publishSkill({
        name,
        description,
        body_md: doc.content,
        files,
      });
    } catch (e: any) {
      items.push({ name, outcome: "error", error: String(e?.message ?? e), skippedBinaries });
      failures++;
      continue;
    }

    lock[name] = { version: published.semver, origin: hubUrl, files: hashes };
    if (manifest && !manifest.skills[name]) {
      manifest.skills[name] = published.semver;
      manifestUpdated = true;
    }
    items.push({ name, outcome: "pushed", version: published.semver, status: published.status, skippedBinaries });
  }

  writeFileSync(p.lock, JSON.stringify(lock, null, 2) + "\n");
  if (manifestUpdated && manifest) {
    writeFileSync(p.manifest, JSON.stringify(manifest, null, 2) + "\n");
  }
  return { items, failures, manifestUpdated };
}

// ---------- status ----------

export async function getSyncStatus(opts: {
  paths: SyncPaths;
  manifest: Manifest | null;
  lock: Lock;
  transport: HubTransport;
}): Promise<StatusReport> {
  const { paths: p, manifest, lock, transport } = opts;
  const out: StatusReport = { dirty: [], stale: [], pendingPush: [], ok: [] };

  if (manifest) {
    const listed = await transport.listSkills();
    for (const [name, pin] of Object.entries(manifest.skills ?? {})) {
      const dir = join(p.skillsDir, name);
      const prev = lock[name];
      const local = existsSync(dir) ? hashTree(dir) : null;
      if (local && prev && sha256OfFiles(local) !== sha256OfFiles(prev.files)) out.dirty.push(name);
      else if (!local) out.pendingPush.push(`${name} (not synced)`);
      else out.ok.push(`${name}@${prev?.version ?? "?"}`);
      const hub = listed.find((s) => s.name === name);
      if (hub && pin !== "latest" && hub.version !== pin) out.stale.push(`${name}: pinned ${pin}, hub ${hub.version}`);
      if (hub && pin === "latest" && prev && hub.version !== prev.version) out.stale.push(`${name}: lock ${prev.version}, hub ${hub.version}`);
    }
  }

  if (existsSync(p.skillsDir)) {
    for (const e of readdirSync(p.skillsDir, { withFileTypes: true })) {
      if (e.isDirectory() && existsSync(join(p.skillsDir, e.name, "SKILL.md")) && !lock[e.name]) {
        out.pendingPush.push(e.name);
      }
    }
  }

  return out;
}
