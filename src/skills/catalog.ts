import * as semver from "semver";
import type { DatabaseSync } from "node:sqlite";
import { sha256, withTransaction } from "../db.ts";
import { isAdmin, isEditorOrAdmin, isHuman, hasScope, type Actor } from "../auth.ts";
import { parsePin, isVersionAllowedByPin } from "../pin.ts";
import { lintSkill, type LintDiag, type LintResult } from "./lint.ts";
import { safeMatter, stringifySkillMarkdown } from "./frontmatter.ts";

// ---------- Public types & error model ----------

export type CatalogActor = Actor | { kind: "system" } | null | undefined;
export type SkillStatus = "draft" | "published" | "deprecated";
export type VersionStatus = "pending" | "approved" | "rejected";

export type CatalogError =
  | { code: "unauthorized"; message: string }
  | {
      code: "forbidden";
      reason: "role" | "scope" | "ownership" | "not_assigned" | "pin_disallowed";
      message: string;
    }
  | { code: "not_found"; message: string }
  | { code: "conflict"; message: string }
  | { code: "validation"; message: string; lint?: LintResult };

export type CatalogResult<T> = { ok: true; value: T } | { ok: false; error: CatalogError };

export function catalogErrorHttpStatus(code: CatalogError["code"]): 400 | 401 | 403 | 404 | 409 {
  switch (code) {
    case "unauthorized":
      return 401;
    case "forbidden":
      return 403;
    case "not_found":
      return 404;
    case "conflict":
      return 409;
    case "validation":
      return 400;
  }
}

export interface CatalogDeps {
  db: DatabaseSync;
  publicSkillAccess: boolean;
  audit(actor_kind: "admin" | "user" | "token" | "system", actor_id: number | null, action: string, detail?: unknown): void;
}

export interface SkillFileInput {
  path: string;
  content: Buffer | string;
  encoding?: "utf8" | "base64";
}

export interface FileMeta {
  path: string;
  sha256: string;
  size: number;
}

export interface BundleEntry {
  path: string;
  data: Buffer;
}

export interface ResolvedSkill {
  skill_id: number;
  name: string;
  status: string;
  category: string | null;
  tags: string[];
  version_id: number;
  semver: string;
  description: string;
  frontmatter: Record<string, unknown>;
  pin: string;
  author: string | null;
  source_url: string | null;
}

export interface PublishedSkillView {
  skill: ResolvedSkill;
  body: string;
  markdown: string;
  files: FileMeta[];
}

export interface SkillFilter {
  status?: string;
  category_id?: number;
  source_id?: number;
  tag?: string;
  q?: string;
}

export interface SkillListItem {
  id: number;
  name: string;
  status: SkillStatus;
  source: "manual" | "ingest" | "client";
  category_id: number | null;
  owner_user_id: number | null;
  category: string | null;
  security_flags_json: string;
  source_id: number | null;
  source_url: string | null;
  source_author: string | null;
  upstream_path: string | null;
  upstream_url: string | null;
  upstream_commit: string | null;
  upstream_status: "ok" | "removed";
  current_version_id: number | null;
  current_semver: string | null;
  description: string | null;
  updated_at: string;
  tags: string[];
  local_modified: boolean;
}

export interface SkillDetail extends Record<string, any> {
  source_record: Record<string, any> | null;
  local_modified: boolean;
  security_flags: string[];
  tags: string[];
  versions: Record<string, any>[];
  current: {
    body: string;
    frontmatter: Record<string, unknown>;
    lint_report: LintDiag[];
    files: FileMeta[];
  } | null;
}

export interface PublishInput {
  skillName: string;
  semver?: string;
  body: string;
  frontmatter?: Record<string, unknown>;
  files?: SkillFileInput[];
  sourceUrl?: string;
  createIfMissing?: boolean;
  bodyAlreadyStripped?: boolean;
  categoryId?: number | null;
  publish?: boolean;
  tags?: string[];
  emitCreateAudit?: boolean;
}

export interface PublishOutcome {
  skillId: number;
  versionId: number;
  semver: string;
  status: "approved" | "pending";
  lint: LintResult;
}

export interface SkillMetaPatch {
  status?: SkillStatus;
  categoryId?: number | null;
  categoryName?: string;
  createCategory?: boolean;
  tags?: string[];
  removeTag?: string;
  auditAction?: string;
}

export interface CategoryRecord {
  id: number;
  name: string;
  description: string;
}

export interface CollectionRecord {
  id: number;
  name: string;
  description: string;
  skill_ids: number[];
}

export interface TagRecord {
  id: number;
  name: string;
}

export interface TagWithCount extends TagRecord {
  skill_count: number;
}

export interface CatalogStats {
  skills: number;
  published: number;
  pending_versions: number;
  categories: number;
  collections: number;
  tags: number;
}

export interface CatalogSummary {
  categories: string[];
  collections: string[];
  totalSkills: number;
  skills: {
    name: string;
    status: string;
    category: string | null;
    tags: string[];
    flagged: boolean;
    description: string;
  }[];
}

export interface ActorCatalog {
  // Management reads (human only; viewers see published/approved only)
  listSkills(filter?: SkillFilter): CatalogResult<SkillListItem[]>;
  getSkill(name: string): CatalogResult<SkillDetail>;
  readVersionFile(name: string, versionId: number, path: string): CatalogResult<{ path: string; content: Buffer; size: number }>;
  listPendingVersions(): CatalogResult<Record<string, any>[]>;
  stats(): CatalogResult<CatalogStats>;

  // Distribution reads (enforces publicSkillAccess, token assignments, and Pin policy)
  listVisible(search?: string): CatalogResult<ResolvedSkill[]>;
  getPublishedSkill(name: string, version?: string): CatalogResult<PublishedSkillView>;
  readPublishedFile(name: string, path: string, version?: string): CatalogResult<{ content: Buffer; size: number }>;
  getBundleFiles(name: string, version?: string): CatalogResult<{ skill: ResolvedSkill; files: BundleEntry[] }>;
  getCollectionBundleFiles(collection: string): CatalogResult<{ collection: string; files: BundleEntry[] }>;

  // Writes & moderation (atomic transactions)
  publish(input: PublishInput): CatalogResult<PublishOutcome>;
  updateSkill(name: string, patch: SkillMetaPatch): CatalogResult<{ ok: true }>;
  editDescription(versionId: number, description: string): CatalogResult<{ versionId: number }>;
  reviewVersion(versionId: number, decision: "approve" | "reject", opts?: { makeCurrent?: boolean }): CatalogResult<{ ok: true }>;
  deleteSkills(names: string[]): CatalogResult<{ deleted: string[]; missing: string[]; undo_id: number }>;
  undoDelete(undoId: number): CatalogResult<{ restored: string[]; skipped: string[] }>;

  // Taxonomy: Category, Collection, Tag
  listCategories(): CatalogResult<CategoryRecord[]>;
  createCategory(input: { name: string; description?: string }): CatalogResult<CategoryRecord>;
  deleteCategory(id: number): CatalogResult<{ ok: true }>;

  listCollections(): CatalogResult<CollectionRecord[]>;
  createCollection(input: { name: string; description?: string; skill_ids?: number[] }): CatalogResult<{ id: number }>;
  updateCollection(id: number, patch: { name?: string; description?: string; skill_ids?: number[] }): CatalogResult<{ ok: true }>;
  deleteCollection(id: number): CatalogResult<{ ok: true }>;

  listTags(): CatalogResult<TagWithCount[]>;
  createTag(rawName: string): CatalogResult<{ tag: TagRecord; created: boolean }>;
  deleteTag(id: number): CatalogResult<{ ok: true }>;
}

export interface SystemCatalog {
  summary(opts?: { excludeDeprecated?: boolean; limit?: number }): CatalogSummary;
  previewToken(tokenId: number): ResolvedSkill[];
  listUncategorized(): { categories: string[]; skills: { id: number; name: string; description: string }[] };
  listPublishedForReview(): { id: number; name: string; versionId: number; description: string; lintReport: LintDiag[] }[];
}

export interface IngestUpstreamInput {
  skillName: string;
  semver: string;
  body: string;
  frontmatter: Record<string, unknown>;
  files: { path: string; content: Buffer }[];
  sourceUrl?: string;
  forcePending: boolean;
}

export interface IngestCatalog {
  publishUpstreamVersion(
    input: IngestUpstreamInput,
  ): { ok: true; versionId: number; lint: LintResult } | { ok: false; error: string; lint?: LintResult };
  computeContentHash(frontmatter: Record<string, unknown>, body: string, files: { path: string; content: Buffer }[]): string;
  computeVersionContentHash(versionId: number): string | null;
  mergeTags(skillId: number, rawTags: string[]): string[];
  ensureCategory(name: string): number;
  getCategoryName(categoryId: number | null): string | null;
}

export interface Catalog {
  for(actor: CatalogActor): ActorCatalog;
  system(): SystemCatalog;
  readonly ingest: IngestCatalog;
  clearUndo(): void;
}

// ---------- Pure helpers ----------

function canonicalizeValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalizeValue);
  if (v && typeof v === "object" && !(v instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const val = (v as Record<string, unknown>)[k];
      if (val !== undefined) out[k] = canonicalizeValue(val);
    }
    return out;
  }
  if (v instanceof Date) return v.toISOString();
  return v;
}

function computeSkillContentHashFromHashes(
  frontmatter: Record<string, unknown>,
  body: string,
  fileHashes: { path: string; sha256: string }[],
): string {
  const normalizedFiles = fileHashes
    .filter((f) => f.path !== "SKILL.md")
    .map((f) => ({ path: f.path, sha256: f.sha256 }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return sha256(
    JSON.stringify({
      frontmatter: canonicalizeValue(frontmatter),
      body: body.trim(),
      files: normalizedFiles,
    }),
  );
}

export function computeSkillContentHash(
  frontmatter: Record<string, unknown>,
  body: string,
  files: { path: string; content: Buffer }[],
): string {
  return computeSkillContentHashFromHashes(
    frontmatter,
    body,
    files.map((f) => ({ path: f.path, sha256: sha256(f.content) })),
  );
}

export function normalizeTag(raw: string): string {
  return String(raw)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9:-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/:+/g, ":")
    .replace(/^[-:]+|[-:]+$/g, "");
}

function renderSkillMarkdown(
  name: string,
  description: string,
  body: string,
  frontmatter: Record<string, unknown> = {},
): string {
  return stringifySkillMarkdown(body, { ...frontmatter, name, description });
}

function resolvedAuthor(sourceAuthor: string | null | undefined, fm: Record<string, unknown>): string | null {
  if (sourceAuthor) return sourceAuthor;
  const metaAuthor = (fm.metadata as Record<string, unknown> | undefined)?.author;
  if (typeof metaAuthor === "string" && metaAuthor.trim()) return metaAuthor.trim();
  if (typeof fm.author === "string" && fm.author.trim()) return fm.author.trim();
  return null;
}

function isSafeRelativePath(path: string): boolean {
  return Boolean(path) && !path.startsWith("/") && !path.includes("..") && !path.includes("\\");
}

function ok<T>(value: T): CatalogResult<T> {
  return { ok: true, value };
}

function err<T = never>(error: CatalogError): CatalogResult<T> {
  return { ok: false, error };
}

function runTx<T>(db: DatabaseSync, fn: () => CatalogResult<T>): CatalogResult<T> {
  return withTransaction(db, fn, (res) => res.ok);
}

interface SkillSnapshot {
  skill: Record<string, any>;
  versions: Record<string, any>[];
  tags: string[];
  collectionIds: number[];
  assignments: { token_id: number; pin: string }[];
  groupAssignments: { group_name: string; pin: string }[];
}

interface UndoEntry {
  id: number;
  snapshots: SkillSnapshot[];
  actorKey: string;
}

// ---------- Factory ----------

export function createCatalog(deps: CatalogDeps): Catalog {
  const { db, publicSkillAccess, audit } = deps;

  let undoSeq = 0;
  const undoByActor = new Map<string, UndoEntry[]>();

  const clearUndo = () => {
    undoByActor.clear();
  };

  const actorKeyOf = (actor: CatalogActor): string => {
    if (!actor) return "anon:null";
    if (actor.kind === "system") return "system:null";
    return `${actor.kind}:${actor.id ?? "null"}`;
  };

  const auditFor = (actor: CatalogActor, action: string, detail: unknown = {}) => {
    if (!actor || actor.kind === "system") {
      audit("system", null, action, detail);
      return;
    }
    audit(actor.kind, actor.id, action, detail);
  };

  const isPrivilegedHuman = (actor: CatalogActor): boolean =>
    Boolean(actor && actor.kind !== "system" && isEditorOrAdmin(actor));

  const isAdminActor = (actor: CatalogActor): boolean =>
    Boolean(actor && (actor.kind === "system" || isAdmin(actor)));

  const isHumanActor = (actor: CatalogActor): actor is Actor =>
    Boolean(actor && actor.kind !== "system" && isHuman(actor));

  const tagsOf = (skillId: number): string[] =>
    (
      db
        .prepare("SELECT t.name FROM skill_tags st JOIN tags t ON t.id = st.tag_id WHERE st.skill_id = ? ORDER BY t.name")
        .all(skillId) as { name: string }[]
    ).map((r) => r.name);

  const listVersionFiles = (versionId: number): FileMeta[] =>
    db
      .prepare("SELECT path, sha256, size FROM skill_files WHERE skill_version_id = ? ORDER BY path")
      .all(versionId) as unknown as FileMeta[];

  const getVersionFile = (versionId: number, path: string): { content: Buffer } | null => {
    const r = db
      .prepare("SELECT content FROM skill_files WHERE skill_version_id = ? AND path = ?")
      .get(versionId, path) as { content: Uint8Array } | undefined;
    return r ? { content: Buffer.from(r.content) } : null;
  };

  const storeFiles = (versionId: number, files: SkillFileInput[]) => {
    for (const f of files) {
      const buf = Buffer.isBuffer(f.content)
        ? f.content
        : f.encoding === "base64"
          ? Buffer.from(String(f.content), "base64")
          : Buffer.from(String(f.content), "utf8");
      db.prepare(
        "INSERT INTO skill_files (skill_version_id, path, content, sha256, size) VALUES (?,?,?,?,?)",
      ).run(versionId, f.path, buf, sha256(buf), buf.length);
    }
  };

  const computeVersionContentHash = (versionId: number): string | null => {
    const v = db
      .prepare("SELECT body, frontmatter_json FROM skill_versions WHERE id = ?")
      .get(versionId) as { body: string; frontmatter_json: string } | undefined;
    if (!v) return null;
    let fm: Record<string, unknown> = {};
    try {
      fm = JSON.parse(v.frontmatter_json || "{}");
    } catch {
      fm = {};
    }
    const files = db
      .prepare("SELECT path, sha256 FROM skill_files WHERE skill_version_id = ? ORDER BY path")
      .all(versionId) as { path: string; sha256: string }[];
    return computeSkillContentHashFromHashes(fm, v.body, files);
  };

  const isLocalModified = (
    sourceId: number | null,
    upstreamContentHash: string | null,
    currentVersionId: number | null,
    currentContentHash: string | null,
  ): boolean => {
    if (sourceId == null || !upstreamContentHash || !currentVersionId) return false;
    const curHash = currentContentHash ?? computeVersionContentHash(currentVersionId);
    return Boolean(curHash && curHash !== upstreamContentHash);
  };

  const mergeTags = (skillId: number, rawTags: string[]): string[] => {
    const added: string[] = [];
    for (const raw of rawTags) {
      const t = normalizeTag(raw);
      if (!t) continue;
      const row = db.prepare("SELECT id FROM tags WHERE name = ?").get(t) as { id: number } | undefined;
      let tagId: number;
      if (row) {
        tagId = Number(row.id);
      } else {
        const ins = db.prepare("INSERT INTO tags (name) VALUES (?)").run(t);
        tagId = Number(ins.lastInsertRowid);
      }
      db.prepare("INSERT OR IGNORE INTO skill_tags (skill_id, tag_id) VALUES (?,?)").run(skillId, tagId);
      if (!added.includes(t)) added.push(t);
    }
    return added;
  };

  const ensureCategory = (name: string): number => {
    const existing = db.prepare("SELECT id FROM categories WHERE name = ?").get(name) as { id: number } | undefined;
    if (existing) return existing.id;
    const ins = db.prepare("INSERT INTO categories (name, description) VALUES (?, '')").run(name);
    return Number(ins.lastInsertRowid);
  };

  const getCategoryName = (categoryId: number | null): string | null => {
    if (!categoryId) return null;
    const row = db.prepare("SELECT name FROM categories WHERE id = ?").get(categoryId) as { name: string } | undefined;
    return row?.name ?? null;
  };

  const resolveVersion = (
    skillId: number,
    currentVersionId: number | null,
    pin: string,
  ): { id: number; semver: string } | null => {
    const parsed = parsePin(pin);
    if (!parsed.ok) return null;
    if (parsed.pin.kind === "latest") {
      if (!currentVersionId) return null;
      return (
        (db.prepare("SELECT id, semver FROM skill_versions WHERE id = ?").get(currentVersionId) as
          | { id: number; semver: string }
          | undefined) ?? null
      );
    }
    if (parsed.pin.kind === "major") {
      const targetMajor = parsed.pin.major;
      const rows = db
        .prepare("SELECT id, semver FROM skill_versions WHERE skill_id = ? AND status = 'approved'")
        .all(skillId) as { id: number; semver: string }[];
      const matching = rows
        .map((r) => ({ ...r, parsed: semver.parse(r.semver) }))
        .filter((r) => r.parsed && r.parsed.major === targetMajor)
        .sort((a, b) => semver.rcompare(a.parsed!, b.parsed!));
      return matching[0] ? { id: matching[0].id, semver: matching[0].semver } : null;
    }
    return (
      (db
        .prepare("SELECT id, semver FROM skill_versions WHERE skill_id = ? AND semver = ? AND status = 'approved'")
        .get(skillId, parsed.pin.semver) as { id: number; semver: string } | undefined) ?? null
    );
  };

  const hydrateResolved = (s: any, v: { id: number; semver: string }, pin: string): ResolvedSkill => {
    const full = db
      .prepare("SELECT frontmatter_json, source_url FROM skill_versions WHERE id = ?")
      .get(v.id) as { frontmatter_json: string; source_url: string | null };
    const fm = JSON.parse(full.frontmatter_json);
    return {
      skill_id: s.id,
      name: s.name,
      status: s.status,
      category: s.category ?? null,
      tags: tagsOf(s.id),
      version_id: v.id,
      semver: v.semver,
      description: String(fm.description ?? ""),
      frontmatter: fm,
      pin,
      author: resolvedAuthor(s.source_author, fm),
      source_url: s.upstream_url ?? full.source_url ?? null,
    };
  };

  const resolveAllPublished = (): ResolvedSkill[] => {
    const rows = db
      .prepare(
        `SELECT s.id, s.name, s.status, s.current_version_id, s.upstream_url, c.name AS category, src.author AS source_author
         FROM skills s
         LEFT JOIN categories c ON c.id = s.category_id
         LEFT JOIN sources src ON src.id = s.source_id
         WHERE s.status = 'published' ORDER BY s.name`,
      )
      .all() as any[];
    const out: ResolvedSkill[] = [];
    for (const s of rows) {
      const v = resolveVersion(s.id, s.current_version_id, "latest");
      if (v) out.push(hydrateResolved(s, v, "latest"));
    }
    return out;
  };

  const resolveVisibleForToken = (tokenId: number): ResolvedSkill[] => {
    const assigns = db
      .prepare(
        "SELECT kind, target_id, pin FROM assignments WHERE token_id = ? ORDER BY CASE kind WHEN 'skill' THEN 0 WHEN 'collection' THEN 1 ELSE 2 END, id",
      )
      .all(tokenId) as { kind: string; target_id: number; pin: string }[];
    const skillIds = new Map<number, string>();
    for (const a of assigns) {
      if (a.kind === "skill") {
        if (!skillIds.has(a.target_id)) skillIds.set(a.target_id, a.pin);
      } else if (a.kind === "category") {
        const rows = db.prepare("SELECT id FROM skills WHERE category_id = ?").all(a.target_id) as { id: number }[];
        for (const r of rows) if (!skillIds.has(r.id)) skillIds.set(r.id, a.pin);
      } else if (a.kind === "collection") {
        const rows = db.prepare("SELECT skill_id FROM collection_items WHERE collection_id = ?").all(a.target_id) as { skill_id: number }[];
        for (const r of rows) if (!skillIds.has(r.skill_id)) skillIds.set(r.skill_id, a.pin);
      }
    }
    const out: ResolvedSkill[] = [];
    for (const [skillId, pin] of skillIds) {
      const s = db
        .prepare(
          `SELECT s.id, s.name, s.status, s.current_version_id, s.upstream_url, c.name AS category, src.author AS source_author
           FROM skills s
           LEFT JOIN categories c ON c.id = s.category_id
           LEFT JOIN sources src ON src.id = s.source_id
           WHERE s.id = ?`,
        )
        .get(skillId) as any;
      if (!s || s.status !== "published") continue;
      const v = resolveVersion(skillId, s.current_version_id, pin);
      if (v) out.push(hydrateResolved(s, v, pin));
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  };

  const getResolvedPublished = (
    skillName: string,
    version?: string,
    pin = "latest",
  ): { resolved: ResolvedSkill; body: string } | null => {
    const s = db
      .prepare(
        `SELECT s.id, s.name, s.status, s.current_version_id, s.upstream_url, c.name AS category, src.author AS source_author
         FROM skills s
         LEFT JOIN categories c ON c.id = s.category_id
         LEFT JOIN sources src ON src.id = s.source_id
         WHERE s.name = ? AND s.status = 'published'`,
      )
      .get(skillName) as any;
    if (!s) return null;
    const v = version
      ? (db
          .prepare("SELECT id, semver FROM skill_versions WHERE skill_id = ? AND semver = ? AND status = 'approved'")
          .get(s.id, version) as { id: number; semver: string } | undefined)
      : s.current_version_id
        ? (db
            .prepare("SELECT id, semver FROM skill_versions WHERE id = ? AND status = 'approved'")
            .get(s.current_version_id) as { id: number; semver: string } | undefined)
        : undefined;
    if (!v) return null;
    const full = db
      .prepare("SELECT body FROM skill_versions WHERE id = ?")
      .get(v.id) as { body: string };
    return {
      resolved: hydrateResolved(s, v, pin),
      body: full.body,
    };
  };

  const buildBundleForSkill = (name: string, version?: string): { resolved: ResolvedSkill; files: BundleEntry[] } | null => {
    const r = getResolvedPublished(name, version);
    if (!r) return null;
    const files: BundleEntry[] = [
      {
        path: `${r.resolved.name}/SKILL.md`,
        data: Buffer.from(renderSkillMarkdown(r.resolved.name, r.resolved.description, r.body, r.resolved.frontmatter), "utf8"),
      },
    ];
    for (const f of listVersionFiles(r.resolved.version_id)) {
      const c = getVersionFile(r.resolved.version_id, f.path);
      if (c) files.push({ path: `${r.resolved.name}/${f.path}`, data: c.content });
    }
    return { resolved: r.resolved, files };
  };

  const resolveAccessible = (
    actor: CatalogActor,
    name: string,
    requestedVersion?: string,
  ): CatalogResult<{ resolved: ResolvedSkill; body: string }> => {
    let pin = "latest";
    if (!actor) {
      if (!publicSkillAccess) return err({ code: "unauthorized", message: "unauthorized" });
    } else if (actor.kind === "token") {
      const vis = resolveVisibleForToken(actor.id).find((s) => s.name === name);
      if (!vis) {
        return err({
          code: "forbidden",
          reason: "not_assigned",
          message: `skill '${name}' is not assigned to your token`,
        });
      }
      pin = vis.pin;
      if (requestedVersion) {
        if (!isVersionAllowedByPin(vis.pin, requestedVersion)) {
          return err({
            code: "forbidden",
            reason: "pin_disallowed",
            message: `version '${requestedVersion}' is disallowed by pin '${vis.pin}'`,
          });
        }
      } else {
        requestedVersion = vis.semver;
      }
    }
    const r = getResolvedPublished(name, requestedVersion, pin);
    if (!r) return err({ code: "not_found", message: `skill '${name}' not found` });
    return ok(r);
  };

  const snapshotSkill = (name: string): SkillSnapshot | null => {
    const s = db.prepare("SELECT * FROM skills WHERE name = ?").get(name) as Record<string, any> | undefined;
    if (!s) return null;
    const versions = (db.prepare("SELECT * FROM skill_versions WHERE skill_id = ?").all(s.id) as Record<string, any>[]).map((v) => ({
      ...v,
      files: db.prepare("SELECT path, content, sha256, size FROM skill_files WHERE skill_version_id = ?").all(v.id),
    }));
    return {
      skill: s,
      versions,
      tags: tagsOf(s.id),
      collectionIds: (
        db.prepare("SELECT collection_id FROM collection_items WHERE skill_id = ?").all(s.id) as { collection_id: number }[]
      ).map((r) => r.collection_id),
      assignments: db
        .prepare("SELECT token_id, pin FROM assignments WHERE kind = 'skill' AND target_id = ?")
        .all(s.id) as { token_id: number; pin: string }[],
      groupAssignments: db
        .prepare("SELECT group_name, pin FROM group_assignments WHERE kind = 'skill' AND target_id = ?")
        .all(s.id) as { group_name: string; pin: string }[],
    };
  };

  const restoreSkill = (snap: SkillSnapshot): boolean => {
    if (db.prepare("SELECT id FROM skills WHERE name = ?").get(snap.skill.name)) return false;
    const s = snap.skill;
    const categoryId =
      s.category_id && db.prepare("SELECT id FROM categories WHERE id = ?").get(s.category_id) ? s.category_id : null;
    const sourceId =
      s.source_id && db.prepare("SELECT id FROM sources WHERE id = ?").get(s.source_id) ? s.source_id : null;
    const validUserId = (id: number | null | undefined) =>
      id && db.prepare("SELECT id FROM users WHERE id = ?").get(id) ? id : null;
    const validTokenId = (id: number | null | undefined) =>
      id && db.prepare("SELECT id FROM tokens WHERE id = ?").get(id) ? id : null;
    const r = db
      .prepare(
        `INSERT INTO skills (
          id, name, category_id, owner_user_id, status, source, security_flags_json,
          source_id, upstream_path, upstream_url, upstream_commit, upstream_content_hash, upstream_category, upstream_status, category_overridden,
          created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        s.id,
        s.name,
        categoryId,
        validUserId(s.owner_user_id),
        s.status,
        s.source,
        s.security_flags_json,
        sourceId,
        s.upstream_path ?? null,
        s.upstream_url ?? null,
        s.upstream_commit ?? null,
        s.upstream_content_hash ?? null,
        s.upstream_category ?? null,
        s.upstream_status ?? "ok",
        s.category_overridden ?? 0,
        s.created_at,
        s.updated_at,
      );
    const skillId = Number(r.lastInsertRowid);
    for (const v of snap.versions as any[]) {
      const vr = db
        .prepare(
          `INSERT INTO skill_versions (
            id, skill_id, semver, body, frontmatter_json, lint_score, lint_report_json,
            status, author_kind, author_token_id, author_user_id, reviewed_by_user_id,
            source_url, from_upstream, content_hash, created_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          v.id,
          skillId,
          v.semver,
          v.body,
          v.frontmatter_json,
          v.lint_score,
          v.lint_report_json,
          v.status,
          v.author_kind,
          validTokenId(v.author_token_id),
          validUserId(v.author_user_id),
          validUserId(v.reviewed_by_user_id),
          v.source_url,
          v.from_upstream ?? 0,
          v.content_hash ?? null,
          v.created_at,
        );
      const versionId = Number(vr.lastInsertRowid);
      for (const f of v.files as any[]) {
        db.prepare(
          "INSERT INTO skill_files (skill_version_id, path, content, sha256, size) VALUES (?,?,?,?,?)",
        ).run(versionId, f.path, f.content, f.sha256, f.size);
      }
    }
    db.prepare("UPDATE skills SET current_version_id = ? WHERE id = ?").run(s.current_version_id, skillId);
    for (const tag of snap.tags) {
      db.prepare("INSERT OR IGNORE INTO tags (name) VALUES (?)").run(tag);
      db.prepare("INSERT OR IGNORE INTO skill_tags (skill_id, tag_id) SELECT ?, id FROM tags WHERE name = ?").run(
        skillId,
        tag,
      );
    }
    for (const cid of snap.collectionIds) {
      db.prepare(
        "INSERT OR IGNORE INTO collection_items (collection_id, skill_id) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM collections WHERE id = ?)",
      ).run(cid, skillId, cid);
    }
    for (const a of snap.assignments) {
      db.prepare(
        "INSERT OR IGNORE INTO assignments (token_id, kind, target_id, pin) SELECT ?, 'skill', ?, ? WHERE EXISTS (SELECT 1 FROM tokens WHERE id = ?)",
      ).run(a.token_id, skillId, a.pin, a.token_id);
    }
    for (const ga of snap.groupAssignments ?? []) {
      db.prepare(
        "INSERT OR IGNORE INTO group_assignments (group_name, kind, target_id, pin) VALUES (?, 'skill', ?, ?)",
      ).run(ga.group_name, skillId, ga.pin);
    }
    return true;
  };

  const publishInternal = (params: {
    skillName: string;
    semver: string;
    body: string;
    frontmatter?: Record<string, unknown>;
    files?: SkillFileInput[];
    sourceUrl?: string;
    authorKind: "admin" | "token";
    authorTokenId?: number;
    authorUserId?: number;
    createIfMissing?: boolean;
    source?: "manual" | "ingest" | "client";
    bodyAlreadyStripped?: boolean;
    forcePending?: boolean;
    fromUpstream?: boolean;
    categoryId?: number | null;
    publish?: boolean;
    tags?: string[];
    emitCreateAudit?: boolean;
  }): CatalogResult<PublishOutcome> =>
    runTx(db, () => {
      let skill = db.prepare("SELECT id, status, current_version_id FROM skills WHERE name = ?").get(params.skillName) as
        | { id: number; status: string; current_version_id: number | null }
        | undefined;
      let createdSkill = false;

      if (!skill) {
        if (!params.createIfMissing) {
          return err({ code: "not_found", message: `skill '${params.skillName}' not found` });
        }
        db.prepare("INSERT INTO skills (name, source, owner_user_id) VALUES (?, ?, ?)").run(
          params.skillName,
          params.source ?? (params.authorKind === "token" ? "client" : "manual"),
          params.authorUserId ?? null,
        );
        skill = db.prepare("SELECT id, status, current_version_id FROM skills WHERE name = ?").get(params.skillName) as {
          id: number;
          status: string;
          current_version_id: number | null;
        };
        createdSkill = true;
      }

      let fm: Record<string, unknown> = { ...(params.frontmatter ?? {}) };
      let body = params.body;
      if (!params.bodyAlreadyStripped) {
        const raw = params.body.trimStart();
        if (raw.startsWith("---")) {
          try {
            const parsed = safeMatter(params.body);
            fm = { ...fm, ...parsed.data };
            body = parsed.content;
          } catch (e: any) {
            return err({ code: "validation", message: `invalid frontmatter: ${e.message}` });
          }
        }
      }
      if (!fm.name) fm.name = params.skillName;

      if (!fm.description) {
        const prev = db
          .prepare(
            "SELECT frontmatter_json FROM skill_versions WHERE skill_id = ? AND status = 'approved' ORDER BY id DESC LIMIT 1",
          )
          .get(skill.id) as { frontmatter_json: string } | undefined;
        if (prev) {
          const prevFm = JSON.parse(prev.frontmatter_json);
          if (prevFm.description) fm.description = prevFm.description;
          if (prevFm.license && !fm.license) fm.license = prevFm.license;
          if (prevFm.compatibility && !fm.compatibility) fm.compatibility = prevFm.compatibility;
          if (prevFm.metadata && !fm.metadata) fm.metadata = prevFm.metadata;
        }
      }

      const lint = lintSkill({
        name: params.skillName,
        frontmatter: fm,
        body,
        files: params.files?.map((f) => ({
          path: f.path,
          size: Buffer.isBuffer(f.content)
            ? f.content.length
            : f.encoding === "base64"
              ? Buffer.from(String(f.content), "base64").length
              : Buffer.byteLength(String(f.content)),
        })),
      });
      if (!lint.ok) {
        return err({ code: "validation", message: "lint failed", lint });
      }

      const status: "approved" | "pending" = params.forcePending
        ? "pending"
        : params.authorKind === "admin"
          ? "approved"
          : "pending";

      let versionId: number;
      try {
        const r = db
          .prepare(
            `INSERT INTO skill_versions (
              skill_id, semver, body, frontmatter_json, lint_score, lint_report_json,
              status, author_kind, author_token_id, author_user_id, source_url, from_upstream
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            skill.id,
            params.semver,
            body,
            JSON.stringify(fm),
            lint.score,
            JSON.stringify(lint.report),
            status,
            params.authorKind,
            params.authorTokenId ?? null,
            params.authorUserId ?? null,
            params.sourceUrl ?? null,
            params.fromUpstream ? 1 : 0,
          );
        versionId = Number(r.lastInsertRowid);
      } catch (e: any) {
        if (String(e.message).includes("UNIQUE")) {
          return err({ code: "conflict", message: `version ${params.semver} already exists` });
        }
        throw e;
      }

      if (params.files?.length) {
        storeFiles(versionId, params.files);
      } else {
        const prev = db
          .prepare(
            "SELECT id FROM skill_versions WHERE skill_id = ? AND id != ? AND status = 'approved' ORDER BY id DESC LIMIT 1",
          )
          .get(skill.id, versionId) as { id: number } | undefined;
        if (prev) {
          const inherited = db
            .prepare("SELECT path, content FROM skill_files WHERE skill_version_id = ?")
            .all(prev.id) as { path: string; content: Uint8Array }[];
          if (inherited.length) {
            storeFiles(
              versionId,
              inherited.map((f) => ({ path: f.path, content: Buffer.from(f.content) })),
            );
          }
        }
      }

      const contentHash = computeVersionContentHash(versionId);
      if (contentHash) {
        db.prepare("UPDATE skill_versions SET content_hash = ? WHERE id = ?").run(contentHash, versionId);
      }

      if (status === "approved") {
        const cur = db.prepare("SELECT status FROM skills WHERE id = ?").get(skill.id) as { status: string };
        const nextStatus =
          params.publish !== undefined
            ? params.publish
              ? "published"
              : "draft"
            : cur.status === "deprecated"
              ? "deprecated"
              : "published";
        db.prepare(
          "UPDATE skills SET current_version_id = ?, status = ?, updated_at = datetime('now') WHERE id = ?",
        ).run(versionId, nextStatus, skill.id);
      }

      if (params.categoryId !== undefined && params.authorKind === "admin") {
        db.prepare("UPDATE skills SET category_id = ? WHERE id = ?").run(params.categoryId, skill.id);
      }
      if (params.tags && params.authorKind === "admin") {
        db.prepare("DELETE FROM skill_tags WHERE skill_id = ?").run(skill.id);
        mergeTags(skill.id, params.tags);
      }

      const auditKind = params.authorUserId != null ? "user" : params.authorKind;
      const auditId = params.authorUserId != null ? params.authorUserId : (params.authorTokenId ?? null);
      audit(auditKind, auditId, "skill.publish", {
        skill: params.skillName,
        semver: params.semver,
        status,
        lint_score: lint.score,
      });
      if (createdSkill && params.emitCreateAudit) {
        audit(auditKind, auditId, "skill.create", { name: params.skillName, semver: params.semver });
      }

      return ok({ skillId: skill.id, versionId, semver: params.semver, status, lint });
    });

  // ---------- Actor-bound Catalog ----------

  const bindActor = (actor: CatalogActor): ActorCatalog => {
    const requireHumanActor = (): CatalogResult<Actor> => {
      if (!actor) return err({ code: "unauthorized", message: "unauthorized" });
      if (!isHumanActor(actor)) {
        return err({ code: "forbidden", reason: "role", message: "forbidden: user or admin session required" });
      }
      return ok(actor);
    };

    const requireEditorActor = (): CatalogResult<Actor> => {
      if (!actor) return err({ code: "unauthorized", message: "unauthorized" });
      if (actor.kind === "system" || !isEditorOrAdmin(actor)) {
        return err({ code: "forbidden", reason: "role", message: "forbidden: editor or admin role required" });
      }
      return ok(actor);
    };

    const requireAdminActor = (): CatalogResult<CatalogActor> => {
      if (!actor) return err({ code: "unauthorized", message: "unauthorized" });
      if (!isAdminActor(actor)) {
        return err({ code: "forbidden", reason: "role", message: "forbidden: admin role required" });
      }
      return ok(actor);
    };

    const listVisibleInternal = (): CatalogResult<ResolvedSkill[]> => {
      if (!actor) {
        if (!publicSkillAccess) return err({ code: "unauthorized", message: "unauthorized" });
        return ok(resolveAllPublished());
      }
      if (actor.kind === "token") return ok(resolveVisibleForToken(actor.id));
      return ok(resolveAllPublished());
    };

    return {
      listSkills(filter = {}) {
        const guard = requireHumanActor();
        if (!guard.ok) return guard;
        const human = guard.value;
        let sql = `SELECT s.id, s.name, s.status, s.source, s.category_id, s.owner_user_id, c.name AS category, s.security_flags_json,
          s.source_id, src.url AS source_url, src.author AS source_author, src.kind AS source_kind,
          s.upstream_path, s.upstream_url, s.upstream_commit, s.upstream_content_hash, s.upstream_status,
          s.current_version_id, v.semver AS current_semver, v.content_hash AS current_content_hash,
          json_extract(v.frontmatter_json, '$.description') AS description, s.updated_at
          FROM skills s
          LEFT JOIN categories c ON c.id = s.category_id
          LEFT JOIN sources src ON src.id = s.source_id
          LEFT JOIN skill_versions v ON v.id = s.current_version_id WHERE 1=1`;
        const args: any[] = [];
        if (!isEditorOrAdmin(human)) {
          sql += " AND s.status = 'published'";
        } else if (filter.status) {
          sql += " AND s.status = ?";
          args.push(filter.status);
        }
        if (filter.category_id) {
          sql += " AND s.category_id = ?";
          args.push(filter.category_id);
        }
        if (filter.source_id) {
          sql += " AND s.source_id = ?";
          args.push(filter.source_id);
        }
        if (filter.q) {
          sql += " AND s.name LIKE ?";
          args.push(`%${filter.q}%`);
        }
        if (filter.tag) {
          sql += " AND s.id IN (SELECT st.skill_id FROM skill_tags st JOIN tags t ON t.id = st.tag_id WHERE t.name = ?)";
          args.push(filter.tag.toLowerCase());
        }
        sql += " ORDER BY s.name";
        const rows = db.prepare(sql).all(...args) as any[];
        if (rows.length === 0) return ok([]);
        const tagRows = db
          .prepare(
            `SELECT st.skill_id, t.name FROM skill_tags st JOIN tags t ON t.id = st.tag_id
             WHERE st.skill_id IN (${rows.map(() => "?").join(",")}) ORDER BY t.name`,
          )
          .all(...rows.map((r) => r.id)) as { skill_id: number; name: string }[];
        const bySkill = new Map<number, string[]>();
        for (const t of tagRows) {
          if (!bySkill.has(t.skill_id)) bySkill.set(t.skill_id, []);
          bySkill.get(t.skill_id)!.push(t.name);
        }
        return ok(
          rows.map((r) => {
            const local_modified = isLocalModified(
              r.source_id,
              r.upstream_content_hash,
              r.current_version_id,
              r.current_content_hash,
            );
            const { upstream_content_hash: _drop, current_content_hash: _drop2, source_kind: srcKind, ...rest } = r;
            const safeSourceUrl = !isAdmin(human) && srcKind === "local" ? null : rest.source_url;
            return { ...rest, source_url: safeSourceUrl, tags: bySkill.get(r.id) ?? [], local_modified };
          }),
        );
      },

      getSkill(name) {
        const guard = requireHumanActor();
        if (!guard.ok) return guard;
        const human = guard.value;
        const s = db
          .prepare(
            `SELECT s.*, c.name AS category, v.semver AS current_semver, u.email AS owner_email
             FROM skills s
             LEFT JOIN categories c ON c.id = s.category_id
             LEFT JOIN skill_versions v ON v.id = s.current_version_id
             LEFT JOIN users u ON u.id = s.owner_user_id
             WHERE s.name = ?`,
          )
          .get(name) as any;
        if (!s) return err({ code: "not_found", message: "not found" });
        if (!isEditorOrAdmin(human) && s.status !== "published") {
          return err({ code: "not_found", message: "not found" });
        }
        const rawSource = s.source_id
          ? ((db.prepare("SELECT * FROM sources WHERE id = ?").get(s.source_id) as any) ?? null)
          : null;
        let sourceRecord: any = null;
        if (rawSource) {
          if (isAdmin(human)) {
            sourceRecord = rawSource;
          } else if (isEditorOrAdmin(human)) {
            sourceRecord = rawSource.kind === "local" ? { ...rawSource, url: null } : rawSource;
          } else {
            sourceRecord = { id: rawSource.id, kind: rawSource.kind, author: rawSource.author, ref: rawSource.ref };
          }
        }
        const cur = s.current_version_id
          ? (db
              .prepare("SELECT body, frontmatter_json, lint_report_json, content_hash FROM skill_versions WHERE id = ?")
              .get(s.current_version_id) as any)
          : null;
        const local_modified = isLocalModified(
          s.source_id,
          s.upstream_content_hash,
          s.current_version_id,
          cur?.content_hash ?? null,
        );
        const versions = db
          .prepare(
            `SELECT v.id, v.semver, v.status, v.author_kind, v.author_user_id, u.email AS author_email,
                    v.lint_score, v.source_url, v.created_at
             FROM skill_versions v
             LEFT JOIN users u ON u.id = v.author_user_id
             WHERE v.skill_id = ? ${isEditorOrAdmin(human) ? "" : "AND v.status = 'approved'"}
             ORDER BY v.created_at DESC, v.id DESC`,
          )
          .all(s.id) as Record<string, any>[];
        return ok({
          ...s,
          source_record: sourceRecord,
          local_modified,
          security_flags: JSON.parse(s.security_flags_json ?? "[]"),
          tags: tagsOf(s.id),
          versions,
          current: cur
            ? {
                body: cur.body,
                frontmatter: JSON.parse(cur.frontmatter_json),
                lint_report: JSON.parse(cur.lint_report_json),
                files: listVersionFiles(s.current_version_id),
              }
            : null,
        });
      },

      readVersionFile(name, versionId, path) {
        const guard = requireHumanActor();
        if (!guard.ok) return guard;
        const human = guard.value;
        if (!path || path.includes("..")) {
          return err({ code: "validation", message: "bad path" });
        }
        const s = db.prepare("SELECT id, status FROM skills WHERE name = ?").get(name) as any;
        if (!s || (!isEditorOrAdmin(human) && s.status !== "published")) {
          return err({ code: "not_found", message: "skill not found" });
        }
        const v = db.prepare("SELECT skill_id, status FROM skill_versions WHERE id = ?").get(versionId) as any;
        if (!v || v.skill_id !== s.id || (!isEditorOrAdmin(human) && v.status !== "approved")) {
          return err({ code: "not_found", message: "version not found" });
        }
        const f = getVersionFile(versionId, path);
        if (!f) return err({ code: "not_found", message: "file not found" });
        return ok({ path, content: f.content, size: f.content.length });
      },

      listPendingVersions() {
        const guard = requireAdminActor();
        if (!guard.ok) return guard;
        return ok(
          db
            .prepare(
              `SELECT v.id, v.semver, v.lint_score, v.created_at, s.name AS skill, v.author_token_id, t.name AS token_name, v.source_url
               FROM skill_versions v JOIN skills s ON s.id = v.skill_id LEFT JOIN tokens t ON t.id = v.author_token_id
               WHERE v.status = 'pending' ORDER BY v.created_at DESC`,
            )
            .all() as Record<string, any>[],
        );
      },

      stats() {
        const guard = requireHumanActor();
        if (!guard.ok) return guard;
        const human = guard.value;
        const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
        return ok({
          skills: isEditorOrAdmin(human)
            ? one("SELECT COUNT(*) n FROM skills")
            : one("SELECT COUNT(*) n FROM skills WHERE status = 'published'"),
          published: one("SELECT COUNT(*) n FROM skills WHERE status = 'published'"),
          pending_versions: isAdmin(human) ? one("SELECT COUNT(*) n FROM skill_versions WHERE status = 'pending'") : 0,
          categories: one("SELECT COUNT(*) n FROM categories"),
          collections: one("SELECT COUNT(*) n FROM collections"),
          tags: one("SELECT COUNT(*) n FROM tags"),
        });
      },

      listVisible(search) {
        const res = listVisibleInternal();
        if (!res.ok) return res;
        if (!search) return res;
        const q = search.toLowerCase();
        return ok(
          res.value.filter(
            (s) =>
              s.name.toLowerCase().includes(q) ||
              s.description.toLowerCase().includes(q) ||
              s.category?.toLowerCase().includes(q) ||
              s.author?.toLowerCase().includes(q) ||
              s.source_url?.toLowerCase().includes(q) ||
              s.tags.some((t) => t.toLowerCase().includes(q)) ||
              JSON.stringify(s.frontmatter.metadata ?? {})
                .toLowerCase()
                .includes(q),
          ),
        );
      },

      getPublishedSkill(name, version) {
        const r = resolveAccessible(actor, name, version);
        if (!r.ok) return r;
        const { resolved, body } = r.value;
        return ok({
          skill: resolved,
          body,
          markdown: renderSkillMarkdown(resolved.name, resolved.description, body, resolved.frontmatter),
          files: listVersionFiles(resolved.version_id),
        });
      },

      readPublishedFile(name, path, version) {
        const r = resolveAccessible(actor, name, version);
        if (!r.ok) return r;
        if (!isSafeRelativePath(path)) {
          return err({ code: "validation", message: "invalid path" });
        }
        const f = getVersionFile(r.value.resolved.version_id, path);
        if (!f) return err({ code: "not_found", message: `file '${path}' not found in ${name}` });
        return ok({ content: f.content, size: f.content.length });
      },

      getBundleFiles(name, version) {
        const r = resolveAccessible(actor, name, version);
        if (!r.ok) return r;
        const bundle = buildBundleForSkill(name, r.value.resolved.semver);
        if (!bundle) return err({ code: "not_found", message: `skill '${name}' not found` });
        return ok({ skill: bundle.resolved, files: bundle.files });
      },

      getCollectionBundleFiles(collection) {
        if (!actor && !publicSkillAccess) {
          return err({ code: "unauthorized", message: "unauthorized" });
        }
        const col = db.prepare("SELECT id FROM collections WHERE name = ?").get(collection) as { id: number } | undefined;
        if (!col) return err({ code: "not_found", message: "collection not found" });
        const names = (
          db
            .prepare(
              "SELECT s.name FROM collection_items ci JOIN skills s ON s.id = ci.skill_id WHERE ci.collection_id = ? AND s.status = 'published' ORDER BY s.name",
            )
            .all(col.id) as { name: string }[]
        ).map((r) => r.name);
        const files: BundleEntry[] = [];
        if (actor?.kind === "token") {
          const visibleMap = new Map(resolveVisibleForToken(actor.id).map((s) => [s.name, s]));
          const allowedNames = names.filter((n) => visibleMap.has(n));
          if (allowedNames.length === 0) {
            return err({
              code: "forbidden",
              reason: "not_assigned",
              message: "collection not assigned to this token",
            });
          }
          for (const n of allowedNames) {
            const vis = visibleMap.get(n)!;
            const b = buildBundleForSkill(n, vis.semver);
            if (b) files.push(...b.files);
          }
        } else {
          for (const n of names) {
            const b = buildBundleForSkill(n);
            if (b) files.push(...b.files);
          }
        }
        if (files.length === 0) return err({ code: "not_found", message: "collection empty or not found" });
        return ok({ collection, files });
      },

      publish(input) {
        if (!actor) return err({ code: "unauthorized", message: "unauthorized" });
        if (actor.kind === "system") {
          return err({ code: "forbidden", reason: "role", message: "system actor must use catalog.ingest" });
        }
        if (!hasScope(actor, "skills:write")) {
          return err({
            code: "forbidden",
            reason: "scope",
            message: "your token does not have skills:write scope. Ask the hub admin to grant it.",
          });
        }
        const asDirect = isEditorOrAdmin(actor);
        let ver = input.semver?.trim();
        if (!ver) {
          const existing = db.prepare("SELECT id FROM skills WHERE name = ?").get(input.skillName) as
            | { id: number }
            | undefined;
          if (existing) {
            const last = db
              .prepare("SELECT semver FROM skill_versions WHERE skill_id = ? ORDER BY id DESC LIMIT 1")
              .get(existing.id) as { semver: string } | undefined;
            ver = last ? (semver.inc(last.semver, "patch") ?? "0.1.0") : "0.1.0";
          } else {
            ver = "0.1.0";
          }
        }
        return publishInternal({
          skillName: input.skillName,
          semver: ver,
          body: input.body,
          frontmatter: input.frontmatter,
          files: input.files,
          sourceUrl: input.sourceUrl,
          authorKind: asDirect ? "admin" : "token",
          authorTokenId: asDirect ? undefined : actor.kind === "token" ? actor.id : undefined,
          authorUserId: actor.kind === "user" ? actor.id : undefined,
          source: asDirect ? "manual" : "client",
          createIfMissing: input.createIfMissing,
          bodyAlreadyStripped: input.bodyAlreadyStripped,
          categoryId: input.categoryId,
          publish: input.publish,
          tags: input.tags,
          emitCreateAudit: input.emitCreateAudit,
        });
      },

      updateSkill(name, patch) {
        const guard = requireEditorActor();
        if (!guard.ok) return guard;
        return runTx(db, () => {
          const s = db.prepare("SELECT id FROM skills WHERE name = ?").get(name) as { id: number } | undefined;
          if (!s) return err({ code: "not_found", message: "not found" });

          let resolvedCatId: number | null | undefined = patch.categoryId;
          if (patch.categoryName !== undefined) {
            let cat = db.prepare("SELECT id FROM categories WHERE name = ?").get(patch.categoryName) as
              | { id: number }
              | undefined;
            if (!cat) {
              if (!patch.createCategory) {
                return err({
                  code: "not_found",
                  message: `category '${patch.categoryName}' does not exist (pass create:true to make it)`,
                });
              }
              const r = db.prepare("INSERT INTO categories (name) VALUES (?)").run(patch.categoryName);
              cat = { id: Number(r.lastInsertRowid) };
            }
            resolvedCatId = cat.id;
          }

          if (resolvedCatId !== undefined) {
            db.prepare("UPDATE skills SET category_id = ?, category_overridden = 1 WHERE id = ?").run(resolvedCatId, s.id);
          }
          if (patch.status) {
            db.prepare("UPDATE skills SET status = ?, updated_at = datetime('now') WHERE id = ?").run(patch.status, s.id);
          }
          if (patch.tags) {
            db.prepare("DELETE FROM skill_tags WHERE skill_id = ?").run(s.id);
            mergeTags(s.id, patch.tags);
          }
          if (patch.removeTag !== undefined) {
            db.prepare(
              "DELETE FROM skill_tags WHERE skill_id = ? AND tag_id = (SELECT id FROM tags WHERE name = ?)",
            ).run(s.id, patch.removeTag.toLowerCase());
          }
          if (patch.auditAction !== "" && patch.removeTag === undefined) {
            const action = patch.auditAction ?? "skill.update";
            const detail =
              action === "ai.apply.categorize"
                ? { skill: name, category: patch.categoryName, create: Boolean(patch.createCategory) }
                : { name, ...(patch.categoryId !== undefined ? { category_id: patch.categoryId } : {}), ...(patch.status ? { status: patch.status } : {}), ...(patch.tags ? { tags: patch.tags } : {}) };
            auditFor(actor, action, detail);
          }
          return ok({ ok: true as const });
        });
      },

      editDescription(versionId, description) {
        const guard = requireEditorActor();
        if (!guard.ok) return guard;
        return runTx(db, () => {
          const v = db
            .prepare("SELECT id, frontmatter_json FROM skill_versions WHERE id = ?")
            .get(versionId) as { id: number; frontmatter_json: string } | undefined;
          if (!v) return err({ code: "not_found", message: "version not found" });
          const fm = JSON.parse(v.frontmatter_json);
          fm.description = description;
          db.prepare("UPDATE skill_versions SET frontmatter_json = ? WHERE id = ?").run(JSON.stringify(fm), versionId);
          const newHash = computeVersionContentHash(versionId);
          if (newHash) {
            db.prepare("UPDATE skill_versions SET content_hash = ? WHERE id = ?").run(newHash, versionId);
          }
          auditFor(actor, "ai.apply.description", { version_id: versionId });
          return ok({ versionId });
        });
      },

      reviewVersion(versionId, decision, opts) {
        const guard = requireAdminActor();
        if (!guard.ok) return guard;
        const reviewerUserId = actor?.kind === "user" ? actor.id : null;
        if (decision === "reject") {
          const r = db
            .prepare("UPDATE skill_versions SET status = 'rejected', reviewed_by_user_id = ? WHERE id = ?")
            .run(reviewerUserId, versionId);
          if (Number(r.changes) === 0) return err({ code: "not_found", message: "not found" });
          auditFor(actor, "skill.version.reject", { version_id: versionId });
          return ok({ ok: true as const });
        }
        const makeCurrent = opts?.makeCurrent ?? true;
        return runTx(db, () => {
          const v = db.prepare("SELECT * FROM skill_versions WHERE id = ?").get(versionId) as any;
          if (!v) return err({ code: "not_found", message: "not found" });
          db.prepare("UPDATE skill_versions SET status = 'approved', reviewed_by_user_id = ? WHERE id = ?").run(
            reviewerUserId,
            versionId,
          );
          if (makeCurrent || !v.skill_id) {
            db.prepare(
              "UPDATE skills SET current_version_id = ?, status = 'published', security_flags_json = '[]', updated_at = datetime('now') WHERE id = ?",
            ).run(versionId, v.skill_id);
            const skillRow = db.prepare("SELECT source_id FROM skills WHERE id = ?").get(v.skill_id) as
              | { source_id: number | null }
              | undefined;
            if (skillRow?.source_id != null && (v.from_upstream === 1 || v.source_url)) {
              const hash = v.content_hash ?? computeVersionContentHash(versionId);
              if (hash) {
                db.prepare("UPDATE skills SET upstream_content_hash = ? WHERE id = ?").run(hash, v.skill_id);
              }
            }
          } else {
            const s = db.prepare("SELECT status FROM skills WHERE id = ?").get(v.skill_id) as { status: string } | undefined;
            if (s && s.status === "draft") {
              db.prepare("UPDATE skills SET status = 'published' WHERE id = ?").run(v.skill_id);
            }
          }
          auditFor(actor, "skill.version.approve", { version_id: versionId, make_current: makeCurrent });
          return ok({ ok: true as const });
        });
      },

      deleteSkills(names) {
        const guard = requireEditorActor();
        if (!guard.ok) return guard;
        const human = guard.value;
        return runTx(db, () => {
          // Atomic ownership pre-check across every target skill BEFORE deleting anything
          if (!isAdmin(human)) {
            for (const name of names) {
              const row = db
                .prepare("SELECT owner_user_id FROM skills WHERE name = ?")
                .get(name) as { owner_user_id: number | null } | undefined;
              if (row && row.owner_user_id !== human.id) {
                return err({
                  code: "forbidden",
                  reason: "ownership",
                  message:
                    names.length === 1
                      ? "only admins or the skill owner can delete this skill"
                      : `only admins or the owner can delete '${name}'`,
                });
              }
            }
          }
          const missing: string[] = [];
          const snapshots: SkillSnapshot[] = [];
          for (const name of names) {
            const snap = snapshotSkill(name);
            if (!snap) {
              missing.push(name);
              continue;
            }
            db.prepare("DELETE FROM assignments WHERE kind = 'skill' AND target_id = ?").run(snap.skill.id);
            db.prepare("DELETE FROM group_assignments WHERE kind = 'skill' AND target_id = ?").run(snap.skill.id);
            db.prepare("DELETE FROM skills WHERE name = ?").run(name);
            snapshots.push(snap);
          }
          if (snapshots.length === 0) {
            return ok({ deleted: [], missing, undo_id: 0 });
          }
          const key = actorKeyOf(human);
          const entry: UndoEntry = { id: ++undoSeq, snapshots, actorKey: key };
          const list = undoByActor.get(key) ?? [];
          list.unshift(entry);
          if (list.length > 10) list.pop();
          undoByActor.set(key, list);
          auditFor(human, "skill.delete.batch", { names, deleted: snapshots.length, missing });
          return ok({ deleted: snapshots.map((s) => s.skill.name), missing, undo_id: entry.id });
        });
      },

      undoDelete(undoId) {
        const guard = requireEditorActor();
        if (!guard.ok) return guard;
        const human = guard.value;
        const key = actorKeyOf(human);
        const list = undoByActor.get(key);
        const entry = list?.find((u) => u.id === undoId);
        if (!entry) return err({ code: "not_found", message: "undo window expired" });
        const res = runTx(db, () => {
          const restored: string[] = [];
          const skipped: string[] = [];
          for (const snap of entry.snapshots) {
            if (restoreSkill(snap)) restored.push(snap.skill.name);
            else skipped.push(snap.skill.name);
          }
          auditFor(human, "skill.restore", { restored, skipped });
          return ok({ restored, skipped });
        });
        if (res.ok && list) {
          const next = list.filter((u) => u.id !== undoId);
          if (next.length) undoByActor.set(key, next);
          else undoByActor.delete(key);
        }
        return res;
      },

      listCategories() {
        const guard = requireHumanActor();
        if (!guard.ok) return guard;
        return ok(db.prepare("SELECT * FROM categories ORDER BY name").all() as unknown as CategoryRecord[]);
      },

      createCategory(input) {
        const guard = requireEditorActor();
        if (!guard.ok) return guard;
        const desc = input.description ?? "";
        try {
          const r = db.prepare("INSERT INTO categories (name, description) VALUES (?,?)").run(input.name, desc);
          auditFor(guard.value, "category.create", { name: input.name, description: desc });
          return ok({ id: Number(r.lastInsertRowid), name: input.name, description: desc });
        } catch {
          return err({ code: "conflict", message: "category exists" });
        }
      },

      deleteCategory(id) {
        const guard = requireAdminActor();
        if (!guard.ok) return guard;
        return runTx(db, () => {
          db.prepare("UPDATE skills SET category_id = NULL WHERE category_id = ?").run(id);
          db.prepare("DELETE FROM assignments WHERE kind = 'category' AND target_id = ?").run(id);
          db.prepare("DELETE FROM group_assignments WHERE kind = 'category' AND target_id = ?").run(id);
          db.prepare("DELETE FROM categories WHERE id = ?").run(id);
          auditFor(actor, "category.delete", { id });
          return ok({ ok: true as const });
        });
      },

      listCollections() {
        const guard = requireHumanActor();
        if (!guard.ok) return guard;
        const cols = db.prepare("SELECT * FROM collections ORDER BY name").all() as any[];
        for (const c of cols) {
          c.skill_ids = (
            db.prepare("SELECT skill_id FROM collection_items WHERE collection_id = ?").all(c.id) as { skill_id: number }[]
          ).map((r) => r.skill_id);
        }
        return ok(cols as CollectionRecord[]);
      },

      createCollection(input) {
        const guard = requireEditorActor();
        if (!guard.ok) return guard;
        const desc = input.description ?? "";
        const skillIds = input.skill_ids ?? [];
        try {
          return runTx(db, () => {
            const r = db.prepare("INSERT INTO collections (name, description) VALUES (?,?)").run(input.name, desc);
            const id = Number(r.lastInsertRowid);
            for (const sid of skillIds) {
              db.prepare("INSERT OR IGNORE INTO collection_items (collection_id, skill_id) VALUES (?,?)").run(id, sid);
            }
            auditFor(guard.value, "collection.create", { name: input.name, description: desc, skill_ids: skillIds });
            return ok({ id });
          });
        } catch {
          return err({ code: "conflict", message: "collection exists" });
        }
      },

      updateCollection(id, patch) {
        const guard = requireEditorActor();
        if (!guard.ok) return guard;
        return runTx(db, () => {
          if (patch.name) db.prepare("UPDATE collections SET name = ? WHERE id = ?").run(patch.name, id);
          if (patch.description !== undefined) {
            db.prepare("UPDATE collections SET description = ? WHERE id = ?").run(patch.description, id);
          }
          if (patch.skill_ids) {
            db.prepare("DELETE FROM collection_items WHERE collection_id = ?").run(id);
            for (const sid of patch.skill_ids) {
              db.prepare("INSERT OR IGNORE INTO collection_items (collection_id, skill_id) VALUES (?,?)").run(id, sid);
            }
          }
          auditFor(guard.value, "collection.update", { id, ...patch });
          return ok({ ok: true as const });
        });
      },

      deleteCollection(id) {
        const guard = requireAdminActor();
        if (!guard.ok) return guard;
        return runTx(db, () => {
          db.prepare("DELETE FROM assignments WHERE kind = 'collection' AND target_id = ?").run(id);
          db.prepare("DELETE FROM group_assignments WHERE kind = 'collection' AND target_id = ?").run(id);
          db.prepare("DELETE FROM collections WHERE id = ?").run(id);
          auditFor(actor, "collection.delete", { id });
          return ok({ ok: true as const });
        });
      },

      listTags() {
        const guard = requireHumanActor();
        if (!guard.ok) return guard;
        return ok(
          db
            .prepare(
              `SELECT t.id, t.name, COUNT(st.skill_id) AS skill_count
               FROM tags t LEFT JOIN skill_tags st ON st.tag_id = t.id
               GROUP BY t.id ORDER BY t.name`,
            )
            .all() as unknown as TagWithCount[],
        );
      },

      createTag(rawName) {
        const guard = requireEditorActor();
        if (!guard.ok) return guard;
        const name = normalizeTag(rawName);
        if (!name) return err({ code: "validation", message: "tag needs letters or digits" });
        const existing = db.prepare("SELECT id, name FROM tags WHERE name = ?").get(name) as TagRecord | undefined;
        if (existing) return ok({ tag: existing, created: false });
        const r = db.prepare("INSERT INTO tags (name) VALUES (?)").run(name);
        auditFor(guard.value, "tag.create", { name });
        return ok({ tag: { id: Number(r.lastInsertRowid), name }, created: true });
      },

      deleteTag(id) {
        const guard = requireAdminActor();
        if (!guard.ok) return guard;
        db.prepare("DELETE FROM tags WHERE id = ?").run(id);
        auditFor(actor, "tag.delete", { id });
        return ok({ ok: true as const });
      },
    };
  };

  const system: SystemCatalog = {
    summary(opts = {}) {
      const cats = (db.prepare("SELECT name FROM categories ORDER BY name").all() as { name: string }[]).map((c) => c.name);
      const cols = (db.prepare("SELECT name FROM collections ORDER BY name").all() as { name: string }[]).map((c) => c.name);
      const where = opts.excludeDeprecated ? "WHERE s.status != 'deprecated'" : "";
      const rows = db
        .prepare(
          `SELECT s.id, s.name, s.status, s.security_flags_json,
                  c.name AS category,
                  json_extract(v.frontmatter_json, '$.description') AS description
           FROM skills s
           LEFT JOIN categories c ON c.id = s.category_id
           LEFT JOIN skill_versions v ON v.id = s.current_version_id
           ${where}
           ORDER BY s.name`,
        )
        .all() as any[];
      const tagRows = rows.length
        ? (db
            .prepare(
              `SELECT st.skill_id, t.name FROM skill_tags st JOIN tags t ON t.id = st.tag_id
               WHERE st.skill_id IN (${rows.map(() => "?").join(",")}) ORDER BY t.name`,
            )
            .all(...rows.map((r) => r.id)) as { skill_id: number; name: string }[])
        : [];
      const bySkill = new Map<number, string[]>();
      for (const t of tagRows) {
        if (!bySkill.has(t.skill_id)) bySkill.set(t.skill_id, []);
        bySkill.get(t.skill_id)!.push(t.name);
      }
      const sliced = opts.limit != null ? rows.slice(0, opts.limit) : rows;
      return {
        categories: cats,
        collections: cols,
        totalSkills: rows.length,
        skills: sliced.map((r) => ({
          name: r.name,
          status: r.status,
          category: r.category ?? null,
          tags: bySkill.get(r.id) ?? [],
          flagged: JSON.parse(r.security_flags_json ?? "[]").length > 0,
          description: String(r.description ?? ""),
        })),
      };
    },
    previewToken(tokenId: number) {
      return resolveVisibleForToken(tokenId);
    },
    listUncategorized() {
      const categories = (db.prepare("SELECT name FROM categories").all() as { name: string }[]).map((c) => c.name);
      const rows = db
        .prepare(
          `SELECT s.id, s.name, v.frontmatter_json
           FROM skills s
           LEFT JOIN skill_versions v ON v.id = s.current_version_id
           WHERE s.category_id IS NULL AND s.status != 'deprecated'`,
        )
        .all() as { id: number; name: string; frontmatter_json: string | null }[];
      return {
        categories,
        skills: rows.map((r) => ({
          id: r.id,
          name: r.name,
          description: r.frontmatter_json ? String(JSON.parse(r.frontmatter_json).description ?? "") : "",
        })),
      };
    },
    listPublishedForReview() {
      const rows = db
        .prepare(
          `SELECT s.id, s.name, v.id AS vid, v.frontmatter_json, v.lint_report_json
           FROM skills s
           JOIN skill_versions v ON v.id = s.current_version_id
           WHERE s.status = 'published'`,
        )
        .all() as { id: number; name: string; vid: number; frontmatter_json: string; lint_report_json: string | null }[];
      return rows.map((r) => {
        const fm = JSON.parse(r.frontmatter_json);
        return {
          id: r.id,
          name: r.name,
          versionId: r.vid,
          description: String(fm.description ?? ""),
          lintReport: JSON.parse(r.lint_report_json ?? "[]") as LintDiag[],
        };
      });
    },
  };

  const ingest: IngestCatalog = {
    publishUpstreamVersion(input) {
      const res = publishInternal({
        skillName: input.skillName,
        semver: input.semver,
        body: input.body,
        frontmatter: input.frontmatter,
        bodyAlreadyStripped: true,
        files: input.files,
        sourceUrl: input.sourceUrl,
        authorKind: "admin",
        source: "ingest",
        createIfMissing: true,
        forcePending: input.forcePending,
        fromUpstream: true,
      });
      if (!res.ok) {
        return {
          ok: false,
          error: res.error.message,
          lint: res.error.code === "validation" ? res.error.lint : undefined,
        };
      }
      return { ok: true, versionId: res.value.versionId, lint: res.value.lint };
    },
    computeContentHash: computeSkillContentHash,
    computeVersionContentHash,
    mergeTags,
    ensureCategory,
    getCategoryName,
  };

  return {
    for: bindActor,
    system: () => system,
    ingest,
    clearUndo,
  };
}
