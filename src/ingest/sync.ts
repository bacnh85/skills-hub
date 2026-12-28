import type { DatabaseSync } from "node:sqlite";
import * as semver from "semver";
import { isAdmin, isEditorOrAdmin, type Actor } from "../auth.ts";
import type { IngestCatalog } from "../skills/catalog.ts";
import { lintSkill } from "../skills/lint.ts";
import {
  parseSource,
  buildUpstreamUrl,
  type ParsedSource,
  type SourceFetcher,
} from "./fetchers.ts";
import {
  scanDir,
  deriveCategoryName,
  extractCategorySegments,
  slugifySegment,
  type FoundSkill,
} from "./scanner.ts";

// ---------- Public types & error model ----------

export type SyncActor = Actor | { kind: "system" } | null | undefined;
export type SourceKind = "github" | "git" | "direct" | "local";
export type SyncMode = "all" | "selected";

export type SyncError =
  | { code: "unauthorized"; message: string }
  | {
      code: "forbidden";
      reason: "role" | "local_source" | "policy_update" | "auto_refresh";
      message: string;
    }
  | { code: "not_found"; message: string }
  | { code: "conflict"; message: string; existingId?: number }
  | { code: "validation"; message: string }
  | { code: "fetch_failed"; message: string };

export type SyncResult<T> = { ok: true; value: T } | { ok: false; error: SyncError };

export function syncErrorHttpStatus(code: SyncError["code"]): 400 | 401 | 403 | 404 | 409 {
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
    case "fetch_failed":
      return 400;
  }
}

export interface UpstreamSyncDeps {
  db: DatabaseSync;
  catalog: IngestCatalog;
  fetcher: SourceFetcher;
  audit(
    actor_kind: "admin" | "user" | "token" | "system",
    actor_id: number | null,
    action: string,
    detail?: unknown,
  ): void;
}

export interface SourceRecord {
  id: number;
  url: string;
  kind: SourceKind;
  canonical_key: string | null;
  author: string | null;
  ref: string | null;
  subpath: string | null;
  name_prefix: string;
  sync_mode: SyncMode;
  require_approval: number;
  auto_refresh_hours: number | null;
  last_run_at: string | null;
  last_status: string | null;
  last_commit: string | null;
  enabled: number;
}

export interface SourceListItem extends SourceRecord {
  skill_count: number;
  removed_count: number;
  pending_count: number;
}

export interface CreateSourceInput {
  url: string;
  author?: string;
  name_prefix?: string;
  sync_mode?: SyncMode;
  require_approval?: boolean;
  auto_refresh_hours?: number | null;
}

export interface UpdateSourcePatch {
  author?: string | null;
  name_prefix?: string;
  sync_mode?: SyncMode;
  require_approval?: boolean;
  auto_refresh_hours?: number | null;
  enabled?: boolean;
}

export interface PreviewImportInput {
  url: string;
  author?: string;
  name_prefix?: string;
  adopt_unlinked?: boolean;
}

export interface ImportFromUrlInput {
  url: string;
  skills?: string[];
  author?: string;
  name_prefix?: string;
  sync_mode?: SyncMode;
  require_approval?: boolean;
  adopt_unlinked?: boolean;
  auto_refresh_hours?: number | null;
}

export interface SyncSourceInput {
  skills?: string[];
  adopt_unlinked?: boolean;
}

export interface PreviewSkillItem {
  name: string;
  target_name: string;
  description: string;
  version: string;
  files: string[];
  security_flags: string[];
  notes: string[];
  upstream_path: string;
  upstream_url?: string;
  commit?: string;
  author: string | null;
  category: string | null;
  tags: string[];
  status: "new" | "update" | "unchanged" | "adoptable" | "conflict";
  conflict_reason?: string;
  lint_errors?: string[];
  local_modified?: boolean;
  existing_skill_id?: number;
  existing_semver?: string | null;
}

export interface RemovedSkillItem {
  id: number;
  name: string;
  upstream_path: string | null;
  status: string;
  upstream_status: string;
  current_semver: string | null;
}

export interface ImportReportItem {
  skill: string;
  source_name?: string;
  action: "created" | "version-added" | "adopted" | "skipped" | "conflict" | "error";
  semver?: string;
  pending?: boolean;
  lint_score?: number;
  security_flags?: string[];
  notes?: string[];
  category?: string | null;
  tags?: string[];
  local_modified?: boolean;
  error?: string;
}

export interface SyncReport {
  source: SourceRecord;
  items: ImportReportItem[];
  removed: RemovedSkillItem[];
}

export interface SourceCheckReport {
  source: SourceRecord;
  commit?: string;
  items: PreviewSkillItem[];
  removed: RemovedSkillItem[];
  summary: Record<"new" | "update" | "unchanged" | "adoptable" | "conflict" | "removed", number>;
}

export interface SingleSkillSyncReport {
  source: SourceRecord;
  item: ImportReportItem;
}

export interface DueSyncSummary {
  attempted: number;
  succeeded: number;
  failed: number;
  results: { sourceId: number; ok: boolean; error?: string }[];
}

export interface ActorUpstreamSync {
  listSources(): SyncResult<SourceListItem[]>;
  createSource(input: CreateSourceInput): SyncResult<SourceRecord>;
  updateSource(id: number, patch: UpdateSourcePatch): SyncResult<SourceRecord>;
  deleteSource(id: number): SyncResult<{ ok: true }>;

  previewImport(input: PreviewImportInput): Promise<SyncResult<PreviewSkillItem[]>>;
  importFromUrl(input: ImportFromUrlInput): Promise<SyncResult<SyncReport>>;
  checkSourceUpdates(sourceId: number): Promise<SyncResult<SourceCheckReport>>;
  syncSource(sourceId: number, input?: SyncSourceInput): Promise<SyncResult<SyncReport>>;
  syncSkill(skillName: string): Promise<SyncResult<SingleSkillSyncReport>>;
}

export interface SystemUpstreamSync {
  backfillSources(): void;
  syncDueSources(): Promise<DueSyncSummary>;
  enabledSourceCount(): number;
}

export interface UpstreamSync {
  for(actor: SyncActor): ActorUpstreamSync;
  system(): SystemUpstreamSync;
}

// ---------- Shared pure sync planner ----------

export interface ExistingSkillSnapshot {
  id: number;
  name: string;
  source: string;
  source_id: number | null;
  category_id: number | null;
  current_version_id: number | null;
  upstream_content_hash: string | null;
  upstream_category: string | null;
  category_overridden: number;
  latest_semver: string | null;
  latest_hash: string | null;
  current_hash: string | null;
  existing_semvers: string[];
  other_source_label: string | null;
}

export interface SkillPlanInput {
  found: FoundSkill;
  parsed: ParsedSource;
  sourceId: number | null;
  author: string | null;
  namePrefix: string;
  requireApproval: boolean;
  commit?: string;
  existing: ExistingSkillSnapshot | null;
  computeHash: (
    frontmatter: Record<string, unknown>,
    body: string,
    files: { path: string; content: Buffer }[],
  ) => string;
}

export type SkillPlanDisposition =
  | { kind: "parse_error"; reason: string }
  | {
      kind: "conflict";
      conflictKind: "other_source" | "name_collision" | "lint";
      reason: string;
      lintErrors?: string[];
      lintScore?: number;
    }
  | {
      kind: "adoptable";
      existingId: number;
      existingSemver: string | null;
      contentChanged: boolean;
      nextSemver?: string;
      needsReview: boolean;
    }
  | {
      kind: "unchanged";
      existingId: number;
      existingSemver: string | null;
      localModified: boolean;
    }
  | {
      kind: "update";
      existingId: number;
      existingSemver: string | null;
      nextSemver: string;
      localModified: boolean;
      needsReview: boolean;
    }
  | {
      kind: "create";
      nextSemver: string;
      needsReview: boolean;
    };

export interface SkillSyncPlan {
  sourceName: string;
  targetName: string;
  effectiveName: string;
  repoRelPath: string;
  upstreamUrl?: string;
  commit?: string;
  author: string | null;
  derivedCategory: string | null;
  autoTags: string[];
  rawVersion: string;
  frontmatter: Record<string, unknown>;
  files: { path: string; content: Buffer }[];
  incomingHash: string;
  disposition: SkillPlanDisposition;
}

export function normalizeNamePrefix(raw?: string | null): string {
  if (!raw) return "";
  const slug = slugifySegment(raw);
  return slug ? `${slug}-` : "";
}

export function resolveSourceAuthor(parsed: ParsedSource, explicitAuthor?: string | null): string | null {
  const chosen = explicitAuthor?.trim() || parsed.defaultAuthor;
  const slug = slugifySegment(chosen);
  return slug || null;
}

function fullRepoRelPath(subpath: string | undefined, skillRelPath: string): string {
  const parts = [subpath, skillRelPath]
    .map((p) => (p ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
    .filter((p) => p && p !== ".");
  return parts.length ? parts.join("/") : ".";
}

function extractFrontmatterTags(fm: Record<string, unknown>): string[] {
  const out: string[] = [];
  const raw = fm.tags ?? (fm.metadata as Record<string, unknown> | undefined)?.tags;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) out.push(item.trim());
    }
  } else if (typeof raw === "string" && raw.trim()) {
    for (const item of raw.split(",")) {
      if (item.trim()) out.push(item.trim());
    }
  }
  return out;
}

function buildAutoTags(author: string | null, fm: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (author) out.push(`author:${author}`);
  for (const t of extractFrontmatterTags(fm)) out.push(t);
  return out;
}

function buildTargetName(rawName: string, prefix: string): string {
  if (!prefix) return rawName;
  return rawName.startsWith(prefix) ? rawName : `${prefix}${rawName}`;
}

function nextAvailableSemver(existingSemvers: string[], rawExplicitVer: string): string {
  const explicit = rawExplicitVer ? semver.valid(rawExplicitVer) : null;
  if (existingSemvers.length === 0) {
    return explicit ?? "0.1.0";
  }
  const existingSet = new Set(existingSemvers);
  if (explicit && !existingSet.has(explicit)) return explicit;

  const validVersions = existingSemvers
    .map((v) => semver.valid(v))
    .filter((v): v is string => Boolean(v))
    .sort((a, b) => semver.rcompare(a, b));
  let candidate = validVersions[0] ?? "0.1.0";
  if (existingSet.has(candidate)) {
    candidate = semver.inc(candidate, "patch") ?? "0.1.1";
  }
  while (existingSet.has(candidate)) {
    candidate = semver.inc(candidate, "patch") ?? `${candidate}-1`;
  }
  return candidate;
}

export function planSkillSync(input: SkillPlanInput): SkillSyncPlan {
  const { found: f, parsed, sourceId, author, namePrefix, requireApproval, commit, existing } = input;
  const targetName = buildTargetName(f.name, namePrefix);
  const repoRelPath = fullRepoRelPath(parsed.subpath, f.relPath);
  const catSegments = extractCategorySegments(repoRelPath);
  const derivedCategory = deriveCategoryName(author, catSegments);
  const autoTags = buildAutoTags(author, f.frontmatter);
  const upstreamUrl = buildUpstreamUrl(parsed, repoRelPath, commit);
  const rawVersion = String((f.frontmatter.metadata as any)?.version ?? f.frontmatter.version ?? "").trim();

  if (f.parse_error) {
    return {
      sourceName: f.name,
      targetName,
      effectiveName: targetName,
      repoRelPath,
      upstreamUrl,
      commit,
      author,
      derivedCategory,
      autoTags,
      rawVersion: "",
      frontmatter: {},
      files: [],
      incomingHash: "",
      disposition: { kind: "parse_error", reason: `invalid SKILL.md frontmatter: ${f.parse_error}` },
    };
  }

  // Match existing skill FIRST so effectiveName matches DB name even after an upstream rename
  // at the same upstream_path (prevents false local_modified & infinite update loops).
  const effectiveName = existing ? existing.name : targetName;
  const files = f.files
    .filter((x) => x.path !== "SKILL.md")
    .map((x) => ({ path: x.path, content: x.content }));
  const frontmatter = { ...f.frontmatter, name: effectiveName };
  const incomingHash = input.computeHash(frontmatter, f.body, files);

  const base: Omit<SkillSyncPlan, "disposition"> = {
    sourceName: f.name,
    targetName,
    effectiveName,
    repoRelPath,
    upstreamUrl,
    commit,
    author,
    derivedCategory,
    autoTags,
    rawVersion,
    frontmatter,
    files,
    incomingHash,
  };

  const checkLint = (): SkillSyncPlan["disposition"] | null => {
    const lint = lintSkill({
      name: effectiveName,
      frontmatter,
      body: f.body,
      files: files.map((x) => ({ path: x.path, size: x.content.length })),
    });
    if (!lint.ok) {
      const lintErrors = lint.report.filter((d) => d.level === "error").map((d) => d.message);
      return {
        kind: "conflict",
        conflictKind: "lint",
        reason: `lint failed: ${lintErrors.join("; ")}`,
        lintErrors,
        lintScore: lint.score,
      };
    }
    return null;
  };

  if (existing) {
    if (sourceId != null && existing.source_id === sourceId) {
      const localModified = Boolean(
        existing.upstream_content_hash &&
          existing.current_hash &&
          existing.current_hash !== existing.upstream_content_hash,
      );
      if (existing.latest_hash === incomingHash) {
        return {
          ...base,
          disposition: {
            kind: "unchanged",
            existingId: existing.id,
            existingSemver: existing.latest_semver,
            localModified,
          },
        };
      }
      const lintFailure = checkLint();
      if (lintFailure) return { ...base, disposition: lintFailure };
      const nextSemver = nextAvailableSemver(existing.existing_semvers, rawVersion);
      const needsReview = f.security_flags.length > 0 || requireApproval || localModified;
      return {
        ...base,
        disposition: {
          kind: "update",
          existingId: existing.id,
          existingSemver: existing.latest_semver,
          nextSemver,
          localModified,
          needsReview,
        },
      };
    }

    if (existing.source === "ingest" && existing.source_id == null) {
      const contentChanged = existing.latest_hash !== incomingHash;
      if (contentChanged) {
        const lintFailure = checkLint();
        if (lintFailure) return { ...base, disposition: lintFailure };
      }
      const needsReview = f.security_flags.length > 0 || requireApproval;
      return {
        ...base,
        disposition: {
          kind: "adoptable",
          existingId: existing.id,
          existingSemver: existing.latest_semver,
          contentChanged,
          ...(contentChanged ? { nextSemver: nextAvailableSemver(existing.existing_semvers, rawVersion) } : {}),
          needsReview,
        },
      };
    }

    if (existing.source_id != null && existing.source_id !== sourceId) {
      const owner = existing.other_source_label || `#${existing.source_id}`;
      return {
        ...base,
        disposition: {
          kind: "conflict",
          conflictKind: "other_source",
          reason: `owned by another source (${owner})`,
        },
      };
    }

    return {
      ...base,
      disposition: {
        kind: "conflict",
        conflictKind: "name_collision",
        reason: `name collides with existing ${existing.source} skill`,
      },
    };
  }

  const lintFailure = checkLint();
  if (lintFailure) return { ...base, disposition: lintFailure };

  return {
    ...base,
    disposition: {
      kind: "create",
      nextSemver: nextAvailableSemver([], rawVersion),
      needsReview: f.security_flags.length > 0 || requireApproval,
    },
  };
}

// ---------- Helpers ----------

function ok<T>(value: T): SyncResult<T> {
  return { ok: true, value };
}

function err<T = never>(error: SyncError): SyncResult<T> {
  return { ok: false, error };
}

function isAdminLike(actor: SyncActor): boolean {
  return Boolean(actor && (actor.kind === "system" || isAdmin(actor)));
}

function planToPreviewItem(plan: SkillSyncPlan, found: FoundSkill): PreviewSkillItem {
  const d = plan.disposition;
  let status: PreviewSkillItem["status"];
  let conflict_reason: string | undefined;
  let lint_errors: string[] | undefined;
  let local_modified: boolean | undefined;
  let existing_skill_id: number | undefined;
  let existing_semver: string | null | undefined;

  switch (d.kind) {
    case "parse_error":
      status = "conflict";
      conflict_reason = d.reason;
      return {
        name: plan.sourceName,
        target_name: plan.targetName,
        description: "",
        version: "",
        files: [],
        security_flags: [],
        notes: [],
        upstream_path: plan.repoRelPath,
        upstream_url: plan.upstreamUrl,
        commit: plan.commit,
        author: plan.author,
        category: plan.derivedCategory,
        tags: plan.autoTags,
        status,
        conflict_reason,
      };
    case "conflict":
      status = "conflict";
      conflict_reason = d.reason;
      lint_errors = d.lintErrors;
      break;
    case "adoptable":
      status = "adoptable";
      existing_skill_id = d.existingId;
      existing_semver = d.existingSemver;
      break;
    case "unchanged":
      status = "unchanged";
      existing_skill_id = d.existingId;
      existing_semver = d.existingSemver;
      local_modified = d.localModified;
      break;
    case "update":
      status = "update";
      existing_skill_id = d.existingId;
      existing_semver = d.existingSemver;
      local_modified = d.localModified;
      break;
    case "create":
      status = "new";
      break;
  }

  return {
    name: plan.sourceName,
    target_name: plan.effectiveName,
    description: String(found.frontmatter.description ?? ""),
    version: plan.rawVersion,
    files: found.files.map((x) => x.path),
    security_flags: found.security_flags,
    notes: found.notes,
    upstream_path: plan.repoRelPath,
    upstream_url: plan.upstreamUrl,
    commit: plan.commit,
    author: plan.author,
    category: plan.derivedCategory,
    tags: plan.autoTags,
    status,
    ...(conflict_reason ? { conflict_reason } : {}),
    ...(lint_errors ? { lint_errors } : {}),
    ...(local_modified !== undefined ? { local_modified } : {}),
    ...(existing_skill_id !== undefined ? { existing_skill_id, existing_semver } : {}),
  };
}

function summarize(items: PreviewSkillItem[], removed: RemovedSkillItem[]): SourceCheckReport["summary"] {
  return {
    new: items.filter((i) => i.status === "new").length,
    update: items.filter((i) => i.status === "update").length,
    unchanged: items.filter((i) => i.status === "unchanged").length,
    adoptable: items.filter((i) => i.status === "adoptable").length,
    conflict: items.filter((i) => i.status === "conflict").length,
    removed: removed.length,
  };
}

interface ExistingSkillRow {
  id: number;
  name: string;
  source: string;
  source_id: number | null;
  category_id: number | null;
  current_version_id: number | null;
  status: string;
  upstream_path: string | null;
  upstream_content_hash: string | null;
  upstream_category: string | null;
  upstream_status: string;
  category_overridden: number;
}

// ---------- Factory ----------

export function createUpstreamSync(deps: UpstreamSyncDeps): UpstreamSync {
  const { db, catalog, fetcher, audit } = deps;

  const auditFor = (actor: SyncActor, action: string, detail: unknown = {}) => {
    if (!actor || actor.kind === "system") {
      audit("system", null, action, detail);
      return;
    }
    audit(actor.kind, actor.id, action, detail);
  };

  const findExistingSource = (parsed: ParsedSource, sourceId?: number): SourceRecord | undefined => {
    if (sourceId != null) {
      return db.prepare("SELECT * FROM sources WHERE id = ?").get(sourceId) as unknown as SourceRecord | undefined;
    }
    const byKey = db
      .prepare("SELECT * FROM sources WHERE canonical_key = ?")
      .get(parsed.canonicalKey) as unknown as SourceRecord | undefined;
    if (byKey) return byKey;
    return db.prepare("SELECT * FROM sources WHERE url = ?").get(parsed.url) as unknown as SourceRecord | undefined;
  };

  const findOrCreateSource = (
    parsed: ParsedSource,
    opts: {
      sourceId?: number;
      author?: string;
      namePrefix?: string;
      syncMode?: SyncMode;
      requireApproval?: boolean;
      autoRefreshHours?: number | null;
      allowPolicyUpdate: boolean;
    },
    hasOnlyFilter: boolean,
  ): { source: SourceRecord; existedBefore: boolean } => {
    const existing = findExistingSource(parsed, opts.sourceId);

    if (existing) {
      if (opts.allowPolicyUpdate) {
        const author =
          opts.author !== undefined
            ? resolveSourceAuthor(parsed, opts.author)
            : existing.author ?? resolveSourceAuthor(parsed, undefined);
        const prefix =
          opts.namePrefix !== undefined ? normalizeNamePrefix(opts.namePrefix) : existing.name_prefix ?? "";
        const syncMode = opts.syncMode ?? existing.sync_mode ?? (hasOnlyFilter ? "selected" : "all");
        const requireApproval =
          opts.requireApproval !== undefined ? (opts.requireApproval ? 1 : 0) : existing.require_approval ?? 0;
        const autoRefreshHours =
          opts.autoRefreshHours !== undefined ? opts.autoRefreshHours : existing.auto_refresh_hours ?? null;

        try {
          db.prepare(
            `UPDATE sources
             SET canonical_key = COALESCE(canonical_key, ?),
                 author = ?,
                 ref = COALESCE(?, ref),
                 subpath = COALESCE(?, subpath),
                 name_prefix = ?,
                 sync_mode = ?,
                 require_approval = ?,
                 auto_refresh_hours = ?
             WHERE id = ?`,
          ).run(
            parsed.canonicalKey,
            author,
            parsed.ref ?? null,
            parsed.subpath ?? null,
            prefix,
            syncMode,
            requireApproval,
            autoRefreshHours,
            existing.id,
          );
        } catch {
          // Guard against pre-existing duplicate canonical_key on legacy DBs
          db.prepare(
            `UPDATE sources
             SET author = ?,
                 ref = COALESCE(?, ref),
                 subpath = COALESCE(?, subpath),
                 name_prefix = ?,
                 sync_mode = ?,
                 require_approval = ?,
                 auto_refresh_hours = ?
             WHERE id = ?`,
          ).run(
            author,
            parsed.ref ?? null,
            parsed.subpath ?? null,
            prefix,
            syncMode,
            requireApproval,
            autoRefreshHours,
            existing.id,
          );
        }
      }
      return {
        source: db.prepare("SELECT * FROM sources WHERE id = ?").get(existing.id) as unknown as SourceRecord,
        existedBefore: true,
      };
    }

    const author = resolveSourceAuthor(parsed, opts.author);
    const prefix = normalizeNamePrefix(opts.namePrefix);
    const syncMode = opts.syncMode ?? (hasOnlyFilter ? "selected" : "all");
    const requireApproval = opts.requireApproval ? 1 : 0;
    const autoRefreshHours = opts.autoRefreshHours ?? null;

    const ins = db
      .prepare(
        `INSERT INTO sources (
          url, kind, canonical_key, author, ref, subpath, name_prefix, sync_mode, require_approval, auto_refresh_hours, enabled
        ) VALUES (?,?,?,?,?,?,?,?,?,?,1)`,
      )
      .run(
        parsed.url,
        parsed.kind,
        parsed.canonicalKey,
        author,
        parsed.ref ?? null,
        parsed.subpath ?? null,
        prefix,
        syncMode,
        requireApproval,
        autoRefreshHours,
      );
    return {
      source: db.prepare("SELECT * FROM sources WHERE id = ?").get(Number(ins.lastInsertRowid)) as unknown as SourceRecord,
      existedBefore: false,
    };
  };

  const findMatchingSkillRow = (
    sourceId: number | null,
    targetName: string,
    repoRelPath: string,
    targetSkillId?: number,
  ): ExistingSkillRow | undefined => {
    if (targetSkillId != null) {
      const byId = db.prepare("SELECT * FROM skills WHERE id = ?").get(targetSkillId) as ExistingSkillRow | undefined;
      if (byId) return byId;
    }
    if (sourceId != null) {
      const bySourceAndName = db
        .prepare("SELECT * FROM skills WHERE source_id = ? AND name = ?")
        .get(sourceId, targetName) as ExistingSkillRow | undefined;
      if (bySourceAndName) return bySourceAndName;
      if (repoRelPath && repoRelPath !== ".") {
        const bySourceAndPath = db
          .prepare("SELECT * FROM skills WHERE source_id = ? AND upstream_path = ?")
          .get(sourceId, repoRelPath) as ExistingSkillRow | undefined;
        if (bySourceAndPath) return bySourceAndPath;
      }
    }
    return db.prepare("SELECT * FROM skills WHERE name = ?").get(targetName) as ExistingSkillRow | undefined;
  };

  const loadSnapshot = (
    row: ExistingSkillRow | undefined,
    actor: SyncActor,
  ): ExistingSkillSnapshot | null => {
    if (!row) return null;
    const versions = db
      .prepare("SELECT id, semver, content_hash FROM skill_versions WHERE skill_id = ? ORDER BY id ASC")
      .all(row.id) as { id: number; semver: string; content_hash: string | null }[];
    const latest = versions[versions.length - 1];
    const latestHash = latest ? (latest.content_hash ?? catalog.computeVersionContentHash(latest.id)) : null;
    const curVer = row.current_version_id
      ? versions.find((v) => v.id === row.current_version_id)
      : undefined;
    const currentHash = row.current_version_id
      ? (curVer?.content_hash ?? catalog.computeVersionContentHash(row.current_version_id))
      : null;

    let otherSourceLabel: string | null = null;
    if (row.source_id != null) {
      const other = db
        .prepare("SELECT url, author, kind FROM sources WHERE id = ?")
        .get(row.source_id) as { url: string; author: string | null; kind: string } | undefined;
      if (other) {
        const safeUrl = other.kind === "local" && !isAdminLike(actor) ? null : other.url;
        otherSourceLabel = other.author || safeUrl || `#${row.source_id}`;
      }
    }

    return {
      id: row.id,
      name: row.name,
      source: row.source,
      source_id: row.source_id,
      category_id: row.category_id,
      current_version_id: row.current_version_id,
      upstream_content_hash: row.upstream_content_hash,
      upstream_category: row.upstream_category,
      category_overridden: row.category_overridden,
      latest_semver: latest?.semver ?? null,
      latest_hash: latestHash,
      current_hash: currentHash,
      existing_semvers: versions.map((v) => v.semver),
      other_source_label: otherSourceLabel,
    };
  };

  const maybeUpdateCategory = (
    existing: ExistingSkillRow | undefined,
    skillId: number,
    derivedCategory: string | null,
  ): string | null => {
    if (!derivedCategory) {
      return existing ? catalog.getCategoryName(existing.category_id) : null;
    }
    if (!existing) {
      const catId = catalog.ensureCategory(derivedCategory);
      db.prepare("UPDATE skills SET category_id = ?, upstream_category = ?, category_overridden = 0 WHERE id = ?").run(
        catId,
        derivedCategory,
        skillId,
      );
      return derivedCategory;
    }
    // Preserve manual overrides, including explicit moves to Uncategorized (category_id = NULL).
    if (existing.category_overridden === 1) {
      return catalog.getCategoryName(existing.category_id);
    }
    const currentCatName = catalog.getCategoryName(existing.category_id);
    const canAutoMove =
      existing.category_id == null ||
      (existing.upstream_category != null && currentCatName === existing.upstream_category);
    if (canAutoMove) {
      const catId = catalog.ensureCategory(derivedCategory);
      db.prepare("UPDATE skills SET category_id = ?, upstream_category = ? WHERE id = ?").run(
        catId,
        derivedCategory,
        skillId,
      );
      return derivedCategory;
    }
    return currentCatName;
  };

  const applyPlan = (
    plan: SkillSyncPlan,
    found: FoundSkill,
    source: SourceRecord,
    adoptUnlinked: boolean,
    existingRow: ExistingSkillRow | undefined,
  ): { item: ImportReportItem; skillId: number | null } => {
    const d = plan.disposition;

    if (d.kind === "parse_error") {
      return {
        skillId: null,
        item: { skill: plan.targetName, source_name: plan.sourceName, action: "error", error: d.reason },
      };
    }

    if (d.kind === "conflict") {
      if (d.conflictKind === "lint") {
        return {
          skillId: null,
          item: {
            skill: plan.effectiveName,
            source_name: plan.sourceName,
            action: "error",
            error: "lint failed",
            lint_score: d.lintScore,
            security_flags: found.security_flags,
          },
        };
      }
      return {
        skillId: null,
        item: { skill: plan.effectiveName, source_name: plan.sourceName, action: "conflict", error: d.reason },
      };
    }

    if (d.kind === "adoptable" && !adoptUnlinked) {
      return {
        skillId: null,
        item: {
          skill: plan.effectiveName,
          source_name: plan.sourceName,
          action: "conflict",
          error: "unlinked imported skill already exists (enable 'Adopt unlinked' or set a name prefix)",
        },
      };
    }

    if (d.kind === "unchanged" || (d.kind === "adoptable" && !d.contentChanged)) {
      db.prepare(
        `UPDATE skills
         SET source_id = ?, upstream_path = ?, upstream_url = ?, upstream_commit = COALESCE(?, upstream_commit), upstream_status = 'ok'
         WHERE id = ?`,
      ).run(source.id, plan.repoRelPath, plan.upstreamUrl ?? null, plan.commit ?? null, d.existingId);
      if (d.kind === "adoptable") {
        db.prepare("UPDATE skills SET upstream_content_hash = ? WHERE id = ?").run(plan.incomingHash, d.existingId);
      }
      const resultingCat = maybeUpdateCategory(existingRow, d.existingId, plan.derivedCategory);
      const mergedTags = catalog.mergeTags(d.existingId, plan.autoTags);
      return {
        skillId: d.existingId,
        item: {
          skill: plan.effectiveName,
          source_name: plan.sourceName,
          action: d.kind === "adoptable" ? "adopted" : "skipped",
          semver: d.existingSemver ?? undefined,
          category: resultingCat,
          tags: mergedTags,
        },
      };
    }

    const ver = d.kind === "adoptable" ? (d.nextSemver ?? "0.1.0") : d.nextSemver;
    const needsReview = d.needsReview;
    const localModified = d.kind === "update" ? d.localModified : false;

    const r = catalog.publishUpstreamVersion({
      skillName: plan.effectiveName,
      semver: ver,
      body: found.body,
      frontmatter: plan.frontmatter,
      files: plan.files,
      sourceUrl: plan.upstreamUrl,
      forcePending: needsReview,
    });
    if (!r.ok) {
      return {
        skillId: existingRow?.id ?? null,
        item: {
          skill: plan.effectiveName,
          source_name: plan.sourceName,
          action: "error",
          error: r.error,
          lint_score: r.lint?.score,
          security_flags: found.security_flags,
        },
      };
    }

    const skillRow = db.prepare("SELECT id, status FROM skills WHERE name = ?").get(plan.effectiveName) as {
      id: number;
      status: string;
    };

    if (found.security_flags.length > 0) {
      db.prepare("UPDATE skills SET security_flags_json = ? WHERE id = ?").run(
        JSON.stringify(found.security_flags),
        skillRow.id,
      );
      if (!existingRow) {
        db.prepare("UPDATE skills SET status = 'draft' WHERE id = ?").run(skillRow.id);
      }
    } else if (!needsReview) {
      if (skillRow.status !== "deprecated") {
        db.prepare("UPDATE skills SET status = 'published' WHERE id = ?").run(skillRow.id);
      }
      db.prepare("UPDATE skills SET upstream_content_hash = ?, security_flags_json = '[]' WHERE id = ?").run(
        plan.incomingHash,
        skillRow.id,
      );
    }

    db.prepare(
      `UPDATE skills
       SET source_id = ?, upstream_path = ?, upstream_url = ?, upstream_commit = COALESCE(?, upstream_commit), upstream_status = 'ok'
       WHERE id = ?`,
    ).run(source.id, plan.repoRelPath, plan.upstreamUrl ?? null, plan.commit ?? null, skillRow.id);

    const resultingCat = maybeUpdateCategory(existingRow, skillRow.id, plan.derivedCategory);
    const mergedTags = catalog.mergeTags(skillRow.id, plan.autoTags);
    const action: ImportReportItem["action"] =
      d.kind === "adoptable" ? "adopted" : d.kind === "update" ? "version-added" : "created";

    return {
      skillId: skillRow.id,
      item: {
        skill: plan.effectiveName,
        source_name: plan.sourceName,
        action,
        semver: ver,
        pending: needsReview,
        lint_score: r.lint?.score,
        ...(found.security_flags.length ? { security_flags: found.security_flags } : {}),
        notes: found.notes,
        category: resultingCat,
        tags: mergedTags,
        ...(localModified ? { local_modified: true } : {}),
      },
    };
  };

  const listLinkedSkills = (sourceId: number): RemovedSkillItem[] =>
    db
      .prepare(
        `SELECT s.id, s.name, s.upstream_path, s.status, s.upstream_status, v.semver AS current_semver
         FROM skills s LEFT JOIN skill_versions v ON v.id = s.current_version_id
         WHERE s.source_id = ? ORDER BY s.name`,
      )
      .all(sourceId) as unknown as RemovedSkillItem[];

  const executeSync = async (
    actor: SyncActor,
    url: string,
    opts: {
      sourceId?: number;
      only?: string[];
      targetSkillId?: number;
      author?: string;
      namePrefix?: string;
      syncMode?: SyncMode;
      requireApproval?: boolean;
      adoptUnlinked?: boolean;
      autoRefreshHours?: number | null;
      allowPolicyUpdate: boolean;
    },
  ): Promise<SyncResult<SyncReport>> => {
    const only = opts.only ? [...new Set(opts.only)] : undefined;
    const isPartial = Boolean(only || opts.targetSkillId != null);
    let parsed: ParsedSource;
    try {
      parsed = parseSource(url);
    } catch (e: any) {
      return err({ code: "validation", message: String(e.message) });
    }

    const existingSource = findExistingSource(parsed, opts.sourceId);

    // Pre-fetch RBAC checks
    if (!isAdminLike(actor)) {
      if (opts.autoRefreshHours != null) {
        return err({
          code: "forbidden",
          reason: "auto_refresh",
          message: "auto-refresh schedules are restricted to admins",
        });
      }
      if (parsed.kind === "local" || existingSource?.kind === "local") {
        return err({
          code: "forbidden",
          reason: "local_source",
          message: "local path import is restricted to admins",
        });
      }
      const attemptsPolicyChange =
        opts.author !== undefined ||
        opts.namePrefix !== undefined ||
        opts.syncMode !== undefined ||
        opts.requireApproval !== undefined ||
        opts.autoRefreshHours !== undefined;
      if (existingSource && attemptsPolicyChange) {
        return err({
          code: "forbidden",
          reason: "policy_update",
          message: "modifying existing source settings is restricted to admins",
        });
      }
    }

    // Fetch BEFORE inserting a brand-new Source row so failed fetches never leave orphans
    let fetched;
    try {
      fetched = await fetcher.fetch(parsed);
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (existingSource && !isPartial) {
        db.prepare("UPDATE sources SET last_run_at = datetime('now'), last_status = ? WHERE id = ?").run(
          `error: ${msg.slice(0, 200)}`,
          existingSource.id,
        );
      }
      return err({ code: "fetch_failed", message: msg });
    }

    const { source, existedBefore } = findOrCreateSource(
      parsed,
      {
        sourceId: opts.sourceId,
        author: opts.author,
        namePrefix: opts.namePrefix,
        syncMode: opts.syncMode,
        requireApproval: opts.requireApproval,
        autoRefreshHours: opts.autoRefreshHours,
        allowPolicyUpdate: opts.allowPolicyUpdate,
      },
      Boolean(only && only.length > 0),
    );

    const items: ImportReportItem[] = [];
    const seenSkillIds = new Set<number>();
    const prefix = source.name_prefix ?? "";
    const author = source.author ?? resolveSourceAuthor(parsed, undefined);
    const removed: RemovedSkillItem[] = [];

    try {
      let found = scanDir(fetched.dir);
      if (opts.targetSkillId != null) {
        const target = db.prepare("SELECT * FROM skills WHERE id = ?").get(opts.targetSkillId) as ExistingSkillRow | undefined;
        found = found.filter((f) => {
          if (!target) return false;
          const repoRelPath = fullRepoRelPath(parsed.subpath, f.relPath);
          const targetName = buildTargetName(f.name, prefix);
          return (
            (target.upstream_path && target.upstream_path !== "." && repoRelPath === target.upstream_path) ||
            targetName === target.name ||
            f.name === target.name
          );
        });
      } else if (only) {
        const want = new Set(only);
        const picked = found.filter((f) => want.has(f.name) || want.has(buildTargetName(f.name, prefix)));
        for (const name of only) {
          if (!picked.some((f) => f.name === name || buildTargetName(f.name, prefix) === name)) {
            items.push({ skill: name, action: "error", error: "not found in source" });
          }
        }
        found = picked;
      } else if (existedBefore && source.sync_mode === "selected") {
        // On full sync of an existing selected-mode source, only upgrade skills already tracked from this source.
        found = found.filter((f) => {
          const targetName = buildTargetName(f.name, prefix);
          const repoRelPath = fullRepoRelPath(parsed.subpath, f.relPath);
          const match = db
            .prepare("SELECT id FROM skills WHERE source_id = ? AND (name = ? OR upstream_path = ?)")
            .get(source.id, targetName, repoRelPath);
          return Boolean(match);
        });
      }

      for (const f of found) {
        const targetName = buildTargetName(f.name, prefix);
        const repoRelPath = fullRepoRelPath(parsed.subpath, f.relPath);
        const existingRow = findMatchingSkillRow(source.id, targetName, repoRelPath, opts.targetSkillId);
        const plan = planSkillSync({
          found: f,
          parsed,
          sourceId: source.id,
          author,
          namePrefix: prefix,
          requireApproval: Boolean(source.require_approval),
          commit: fetched.commit,
          existing: loadSnapshot(existingRow, actor),
          computeHash: catalog.computeContentHash,
        });
        const applied = applyPlan(plan, f, source, Boolean(opts.adoptUnlinked), existingRow);
        items.push(applied.item);
        if (applied.skillId != null) seenSkillIds.add(applied.skillId);
      }

      if (items.length === 0 && !isPartial && !(existedBefore && source.sync_mode === "selected")) {
        items.push({ skill: "(none)", action: "error", error: "no SKILL.md found in source" });
      }

      // Never auto-delete skills removed upstream — mark them upstream_status = 'removed'
      if (!isPartial) {
        for (const row of listLinkedSkills(source.id)) {
          if (!seenSkillIds.has(row.id)) {
            db.prepare("UPDATE skills SET upstream_status = 'removed' WHERE id = ?").run(row.id);
            removed.push({ ...row, upstream_status: "removed" });
          }
        }
        const changedCount = items.filter(
          (i) => i.action === "created" || i.action === "version-added" || i.action === "adopted",
        ).length;
        const conflictCount = items.filter((i) => i.action === "conflict").length;
        const statusParts = [`ok: ${changedCount} synced`];
        if (conflictCount) statusParts.push(`${conflictCount} conflict`);
        if (removed.length) statusParts.push(`${removed.length} removed`);
        db.prepare(
          "UPDATE sources SET last_run_at = datetime('now'), last_commit = COALESCE(?, last_commit), last_status = ? WHERE id = ?",
        ).run(fetched.commit ?? null, statusParts.join(", "), source.id);
      } else if (fetched.commit) {
        // Partial sync preserves last_run_at and last_status from the last full sync.
        db.prepare("UPDATE sources SET last_commit = ? WHERE id = ?").run(fetched.commit, source.id);
      }
    } finally {
      fetched.cleanup();
    }

    auditFor(actor, "ingest.import", { url: source.url, source_id: source.id, count: items.length });
    const freshSource = db.prepare("SELECT * FROM sources WHERE id = ?").get(source.id) as unknown as SourceRecord;
    return ok({ source: freshSource, items, removed });
  };

  const requireEditorActor = (actor: SyncActor): SyncResult<SyncActor> => {
    if (!actor) return err({ code: "unauthorized", message: "unauthorized" });
    if (actor.kind !== "system" && !isEditorOrAdmin(actor)) {
      return err({ code: "forbidden", reason: "role", message: "forbidden: editor or admin role required" });
    }
    return ok(actor);
  };

  const requireAdminActor = (actor: SyncActor): SyncResult<SyncActor> => {
    if (!actor) return err({ code: "unauthorized", message: "unauthorized" });
    if (!isAdminLike(actor)) {
      return err({ code: "forbidden", reason: "role", message: "forbidden: admin role required" });
    }
    return ok(actor);
  };

  const planDirectory = (
    actor: SyncActor,
    dir: string,
    parsed: ParsedSource,
    sourceId: number | null,
    author: string | null,
    prefix: string,
    requireApproval: boolean,
    commit?: string,
  ): PreviewSkillItem[] => {
    const found = scanDir(dir);
    return found.map((f) => {
      const targetName = buildTargetName(f.name, prefix);
      const repoRelPath = fullRepoRelPath(parsed.subpath, f.relPath);
      const existingRow = findMatchingSkillRow(sourceId, targetName, repoRelPath);
      const plan = planSkillSync({
        found: f,
        parsed,
        sourceId,
        author,
        namePrefix: prefix,
        requireApproval,
        commit,
        existing: loadSnapshot(existingRow, actor),
        computeHash: catalog.computeContentHash,
      });
      return planToPreviewItem(plan, f);
    });
  };

  const bindActor = (actor: SyncActor): ActorUpstreamSync => ({
    listSources() {
      const guard = requireEditorActor(actor);
      if (!guard.ok) return guard;
      const rows = db
        .prepare(
          `SELECT src.*,
             (SELECT COUNT(*) FROM skills s WHERE s.source_id = src.id) AS skill_count,
             (SELECT COUNT(*) FROM skills s WHERE s.source_id = src.id AND s.upstream_status = 'removed') AS removed_count,
             (SELECT COUNT(*) FROM skill_versions v JOIN skills s ON s.id = v.skill_id WHERE s.source_id = src.id AND v.status = 'pending') AS pending_count
           FROM sources src
           ORDER BY src.id DESC`,
        )
        .all() as unknown as SourceListItem[];
      if (isAdminLike(actor)) return ok(rows);
      return ok(rows.map((r) => (r.kind === "local" ? { ...r, url: "(local source — admin only)" } : r)));
    },

    createSource(input) {
      const guard = requireAdminActor(actor);
      if (!guard.ok) return guard;
      let parsed: ParsedSource;
      try {
        parsed = parseSource(input.url);
      } catch (e: any) {
        return err({ code: "validation", message: String(e.message) });
      }
      const existing = db
        .prepare("SELECT id FROM sources WHERE canonical_key = ? OR url = ?")
        .get(parsed.canonicalKey, input.url) as { id: number } | undefined;
      if (existing) {
        return err({ code: "conflict", message: "source already exists", existingId: existing.id });
      }
      const author = resolveSourceAuthor(parsed, input.author);
      const prefix = normalizeNamePrefix(input.name_prefix);
      const syncMode: SyncMode = input.sync_mode ?? "all";
      const reqApproval = input.require_approval ? 1 : 0;
      const autoRefresh = input.auto_refresh_hours ?? null;
      const ins = db
        .prepare(
          `INSERT INTO sources (
            url, kind, canonical_key, author, ref, subpath, name_prefix, sync_mode, require_approval, auto_refresh_hours
          ) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          input.url,
          parsed.kind,
          parsed.canonicalKey,
          author,
          parsed.ref ?? null,
          parsed.subpath ?? null,
          prefix,
          syncMode,
          reqApproval,
          autoRefresh,
        );
      auditFor(actor, "source.create", { url: input.url, kind: parsed.kind, author });
      return ok(db.prepare("SELECT * FROM sources WHERE id = ?").get(Number(ins.lastInsertRowid)) as unknown as SourceRecord);
    },

    updateSource(id, patch) {
      const guard = requireAdminActor(actor);
      if (!guard.ok) return guard;
      const src = db.prepare("SELECT * FROM sources WHERE id = ?").get(id) as unknown as SourceRecord | undefined;
      if (!src) return err({ code: "not_found", message: "not found" });
      const parsed = parseSource(src.url);
      if (patch.author !== undefined) {
        const author = patch.author
          ? resolveSourceAuthor(parsed, patch.author)
          : resolveSourceAuthor(parsed, undefined);
        db.prepare("UPDATE sources SET author = ? WHERE id = ?").run(author, id);
      }
      if (patch.name_prefix !== undefined) {
        db.prepare("UPDATE sources SET name_prefix = ? WHERE id = ?").run(normalizeNamePrefix(patch.name_prefix), id);
      }
      if (patch.sync_mode !== undefined) {
        db.prepare("UPDATE sources SET sync_mode = ? WHERE id = ?").run(patch.sync_mode, id);
      }
      if (patch.require_approval !== undefined) {
        db.prepare("UPDATE sources SET require_approval = ? WHERE id = ?").run(patch.require_approval ? 1 : 0, id);
      }
      if (patch.auto_refresh_hours !== undefined) {
        db.prepare("UPDATE sources SET auto_refresh_hours = ? WHERE id = ?").run(patch.auto_refresh_hours, id);
      }
      if (patch.enabled !== undefined) {
        db.prepare("UPDATE sources SET enabled = ? WHERE id = ?").run(patch.enabled ? 1 : 0, id);
      }
      auditFor(actor, "source.update", { id, ...patch });
      return ok(db.prepare("SELECT * FROM sources WHERE id = ?").get(id) as unknown as SourceRecord);
    },

    deleteSource(id) {
      const guard = requireAdminActor(actor);
      if (!guard.ok) return guard;
      db.prepare("DELETE FROM sources WHERE id = ?").run(id);
      auditFor(actor, "source.delete", { id });
      return ok({ ok: true as const });
    },

    async previewImport(input) {
      const guard = requireEditorActor(actor);
      if (!guard.ok) return guard;
      let parsed: ParsedSource;
      try {
        parsed = parseSource(input.url);
      } catch (e: any) {
        return err({ code: "validation", message: String(e.message) });
      }
      if (parsed.kind === "local" && !isAdminLike(actor)) {
        return err({
          code: "forbidden",
          reason: "local_source",
          message: "local path import is restricted to admins",
        });
      }
      const existingSource = findExistingSource(parsed, undefined);
      const author =
        input.author !== undefined
          ? resolveSourceAuthor(parsed, input.author)
          : existingSource?.author ?? resolveSourceAuthor(parsed, undefined);
      const prefix =
        input.name_prefix !== undefined ? normalizeNamePrefix(input.name_prefix) : existingSource?.name_prefix ?? "";

      let fetched;
      try {
        fetched = await fetcher.fetch(parsed);
      } catch (e: any) {
        return err({ code: "fetch_failed", message: String(e?.message ?? e) });
      }
      try {
        return ok(
          planDirectory(
            actor,
            fetched.dir,
            parsed,
            existingSource?.id ?? null,
            author,
            prefix,
            Boolean(existingSource?.require_approval),
            fetched.commit,
          ),
        );
      } finally {
        fetched.cleanup();
      }
    },

    async importFromUrl(input) {
      const guard = requireEditorActor(actor);
      if (!guard.ok) return guard;
      return executeSync(actor, input.url, {
        only: input.skills,
        author: input.author,
        namePrefix: input.name_prefix,
        syncMode: input.sync_mode,
        requireApproval: input.require_approval,
        adoptUnlinked: input.adopt_unlinked,
        autoRefreshHours: input.auto_refresh_hours,
        allowPolicyUpdate: isAdminLike(actor),
      });
    },

    async checkSourceUpdates(sourceId) {
      const guard = requireEditorActor(actor);
      if (!guard.ok) return guard;
      const source = db.prepare("SELECT * FROM sources WHERE id = ?").get(sourceId) as unknown as SourceRecord | undefined;
      if (!source) return err({ code: "not_found", message: "not found" });
      if (source.kind === "local" && !isAdminLike(actor)) {
        return err({
          code: "forbidden",
          reason: "local_source",
          message: "local path sync is restricted to admins",
        });
      }
      const parsed = parseSource(source.url);
      const author = source.author ?? resolveSourceAuthor(parsed, undefined);
      const prefix = source.name_prefix ?? "";

      let fetched;
      try {
        fetched = await fetcher.fetch(parsed);
      } catch (e: any) {
        return err({ code: "fetch_failed", message: String(e?.message ?? e) });
      }
      let items: PreviewSkillItem[];
      let commit: string | undefined;
      try {
        commit = fetched.commit;
        items = planDirectory(
          actor,
          fetched.dir,
          parsed,
          source.id,
          author,
          prefix,
          Boolean(source.require_approval),
          commit,
        );
      } finally {
        fetched.cleanup();
      }

      const seenSkillIds = new Set<number>(
        items.filter((i) => i.existing_skill_id != null).map((i) => i.existing_skill_id!),
      );
      const removed = listLinkedSkills(source.id).filter((s) => !seenSkillIds.has(s.id));
      return ok({ source, commit, items, removed, summary: summarize(items, removed) });
    },

    async syncSource(sourceId, input = {}) {
      const guard = requireEditorActor(actor);
      if (!guard.ok) return guard;
      const source = db.prepare("SELECT * FROM sources WHERE id = ?").get(sourceId) as unknown as SourceRecord | undefined;
      if (!source) return err({ code: "not_found", message: "not found" });
      if (source.kind === "local" && !isAdminLike(actor)) {
        return err({
          code: "forbidden",
          reason: "local_source",
          message: "local path sync is restricted to admins",
        });
      }
      return executeSync(actor, source.url, {
        sourceId: source.id,
        only: input.skills,
        adoptUnlinked: input.adopt_unlinked,
        allowPolicyUpdate: false,
      });
    },

    async syncSkill(skillName) {
      const guard = requireEditorActor(actor);
      if (!guard.ok) return guard;
      const s = db.prepare("SELECT id, source_id FROM skills WHERE name = ?").get(skillName) as
        | { id: number; source_id: number | null }
        | undefined;
      if (!s) return err({ code: "not_found", message: `skill '${skillName}' not found` });
      if (!s.source_id) {
        return err({ code: "validation", message: `skill '${skillName}' is not linked to an upstream source` });
      }
      const source = db.prepare("SELECT * FROM sources WHERE id = ?").get(s.source_id) as unknown as SourceRecord | undefined;
      if (!source) return err({ code: "not_found", message: "source not found" });
      if (source.kind === "local" && !isAdminLike(actor)) {
        return err({
          code: "forbidden",
          reason: "local_source",
          message: "local path sync is restricted to admins",
        });
      }
      const res = await executeSync(actor, source.url, {
        sourceId: source.id,
        targetSkillId: s.id,
        allowPolicyUpdate: false,
      });
      if (!res.ok) return res;
      return ok({
        source: res.value.source,
        item: res.value.items[0] ?? { skill: skillName, action: "error", error: "not found in source" },
      });
    },
  });

  const system: SystemUpstreamSync = {
    backfillSources() {
      const rows = db
        .prepare("SELECT id, url, author FROM sources WHERE canonical_key IS NULL OR author IS NULL")
        .all() as { id: number; url: string; author: string | null }[];
      for (const row of rows) {
        const parsed = parseSource(row.url);
        const author = row.author ?? resolveSourceAuthor(parsed, undefined);
        try {
          db.prepare(
            "UPDATE sources SET canonical_key = COALESCE(canonical_key, ?), author = COALESCE(author, ?) WHERE id = ?",
          ).run(parsed.canonicalKey, author, row.id);
        } catch {
          try {
            db.prepare("UPDATE sources SET author = COALESCE(author, ?) WHERE id = ?").run(author, row.id);
          } catch {
            /* ignore */
          }
        }
      }
    },

    async syncDueSources() {
      const due = db
        .prepare(
          `SELECT id FROM sources WHERE enabled = 1 AND auto_refresh_hours IS NOT NULL
           AND (last_run_at IS NULL OR last_run_at < datetime('now', '-' || auto_refresh_hours || ' hours'))`,
        )
        .all() as { id: number }[];
      const sysSync = bindActor({ kind: "system" });
      const results: DueSyncSummary["results"] = [];
      let succeeded = 0;
      let failed = 0;
      for (const row of due) {
        const res = await sysSync.syncSource(row.id);
        if (res.ok) {
          succeeded++;
          results.push({ sourceId: row.id, ok: true });
        } else {
          failed++;
          results.push({ sourceId: row.id, ok: false, error: res.error.message });
        }
      }
      return { attempted: due.length, succeeded, failed, results };
    },

    enabledSourceCount() {
      return (db.prepare("SELECT COUNT(*) n FROM sources WHERE enabled = 1").get() as { n: number }).n;
    },
  };

  return {
    for: bindActor,
    system: () => system,
  };
}
