import { db, audit } from "../db.ts";
import {
  publishVersion,
  computeSkillContentHash,
  computeVersionContentHash,
} from "../skills/service.ts";
import { lintSkill } from "../skills/lint.ts";
import { mergeSkillTags } from "../skills/manage.ts";
import {
  fetchSource,
  parseSource,
  buildUpstreamUrl,
  type ParsedSource,
} from "./fetchers.ts";
import {
  scanDir,
  deriveCategoryName,
  extractCategorySegments,
  slugifySegment,
  type FoundSkill,
} from "./scanner.ts";
import * as semver from "semver";

export interface ImportActor {
  kind: "admin" | "user" | "system";
  id: number | null;
}

export interface ImportOptions {
  author?: string;
  namePrefix?: string;
  syncMode?: "all" | "selected";
  requireApproval?: boolean;
  adoptUnlinked?: boolean;
  autoRefreshHours?: number | null;
  sourceId?: number;
  targetSkillId?: number;
  allowPolicyUpdate?: boolean;
  actor?: ImportActor;
}

export interface SourceRecord {
  id: number;
  url: string;
  kind: "github" | "git" | "direct" | "local";
  canonical_key: string | null;
  author: string | null;
  ref: string | null;
  subpath: string | null;
  name_prefix: string;
  sync_mode: "all" | "selected";
  require_approval: number;
  auto_refresh_hours: number | null;
  last_run_at: string | null;
  last_status: string | null;
  last_commit: string | null;
  enabled: number;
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

/** Backfill canonical_key and author for sources created before migration 6. */
export function backfillSources(): void {
  const rows = db
    .prepare("SELECT id, url, author FROM sources WHERE canonical_key IS NULL OR author IS NULL")
    .all() as { id: number; url: string; author: string | null }[];
  for (const row of rows) {
    const parsed = parseSource(row.url);
    const author = row.author ?? resolveSourceAuthor(parsed, undefined);
    try {
      db.prepare("UPDATE sources SET canonical_key = COALESCE(canonical_key, ?), author = COALESCE(author, ?) WHERE id = ?").run(
        parsed.canonicalKey,
        author,
        row.id,
      );
    } catch {
      // Pre-existing duplicate canonical URLs: keep old row intact with author filled if possible.
      try {
        db.prepare("UPDATE sources SET author = COALESCE(author, ?) WHERE id = ?").run(author, row.id);
      } catch {
        /* ignore */
      }
    }
  }
}

export function findExistingSourceByUrl(url: string): SourceRecord | undefined {
  const parsed = parseSource(url);
  return findExistingSource(parsed, undefined);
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

function getOrCreateCategory(name: string): number {
  const existing = db.prepare("SELECT id FROM categories WHERE name = ?").get(name) as { id: number } | undefined;
  if (existing) return existing.id;
  const ins = db.prepare("INSERT INTO categories (name, description) VALUES (?, '')").run(name);
  return Number(ins.lastInsertRowid);
}

function categoryNameById(categoryId: number | null): string | null {
  if (!categoryId) return null;
  const row = db.prepare("SELECT name FROM categories WHERE id = ?").get(categoryId) as { name: string } | undefined;
  return row?.name ?? null;
}

function findExistingSource(parsed: ParsedSource, sourceId?: number): SourceRecord | undefined {
  if (sourceId != null) {
    return db.prepare("SELECT * FROM sources WHERE id = ?").get(sourceId) as unknown as SourceRecord | undefined;
  }
  const byKey = db.prepare("SELECT * FROM sources WHERE canonical_key = ?").get(parsed.canonicalKey) as unknown as SourceRecord | undefined;
  if (byKey) return byKey;
  return db.prepare("SELECT * FROM sources WHERE url = ?").get(parsed.url) as unknown as SourceRecord | undefined;
}

function findOrCreateSource(parsed: ParsedSource, opts: ImportOptions, hasOnlyFilter: boolean): { source: SourceRecord; existedBefore: boolean } {
  const existing = findExistingSource(parsed, opts.sourceId);
  const allowPolicyUpdate = opts.allowPolicyUpdate !== false;

  if (existing) {
    if (allowPolicyUpdate) {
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

function findMatchingSkill(
  sourceId: number | null,
  targetName: string,
  repoRelPath: string,
  targetSkillId?: number,
): ExistingSkillRow | undefined {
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
}

function buildTargetName(rawName: string, prefix: string): string {
  if (!prefix) return rawName;
  return rawName.startsWith(prefix) ? rawName : `${prefix}${rawName}`;
}

function buildEffectiveFrontmatter(f: FoundSkill, effectiveName: string): Record<string, unknown> {
  return { ...f.frontmatter, name: effectiveName };
}

function nonSkillMdFiles(f: FoundSkill): { path: string; content: Buffer }[] {
  return f.files.filter((x) => x.path !== "SKILL.md").map((x) => ({ path: x.path, content: x.content }));
}

function nextAvailableSemver(skillId: number | null, rawExplicitVer: string): string {
  const explicit = rawExplicitVer ? semver.valid(rawExplicitVer) : null;
  if (skillId == null) {
    return explicit ?? "0.1.0";
  }
  const rows = db.prepare("SELECT semver FROM skill_versions WHERE skill_id = ?").all(skillId) as { semver: string }[];
  const existingSet = new Set(rows.map((r) => r.semver));
  if (explicit && !existingSet.has(explicit)) return explicit;

  const validVersions = rows
    .map((r) => semver.valid(r.semver))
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

function classifySkill(
  f: FoundSkill,
  parsed: ParsedSource,
  existingSourceId: number | null,
  author: string | null,
  prefix: string,
  commit?: string,
): PreviewSkillItem {
  const targetName = buildTargetName(f.name, prefix);
  const repoRelPath = fullRepoRelPath(parsed.subpath, f.relPath);
  const catSegments = extractCategorySegments(repoRelPath);
  const category = deriveCategoryName(author, catSegments);
  const tags = buildAutoTags(author, f.frontmatter);
  const upstreamUrl = buildUpstreamUrl(parsed, repoRelPath, commit);
  const rawVer = String((f.frontmatter.metadata as any)?.version ?? f.frontmatter.version ?? "").trim();

  if (f.parse_error) {
    return {
      name: f.name,
      target_name: targetName,
      description: "",
      version: "",
      files: [],
      security_flags: [],
      notes: [],
      upstream_path: repoRelPath,
      upstream_url: upstreamUrl,
      commit,
      author,
      category,
      tags,
      status: "conflict",
      conflict_reason: `invalid SKILL.md frontmatter: ${f.parse_error}`,
    };
  }

  // Match existing skill FIRST so effectiveName matches DB name even after an upstream rename
  // at the same upstream_path (prevents false local_modified & infinite update loops).
  const existing = findMatchingSkill(existingSourceId, targetName, repoRelPath);
  const effectiveName = existing ? existing.name : targetName;
  const files = nonSkillMdFiles(f);
  const fm = buildEffectiveFrontmatter(f, effectiveName);
  const incomingHash = computeSkillContentHash(fm, f.body, files);

  let status: PreviewSkillItem["status"] = "new";
  let conflict_reason: string | undefined;
  let lint_errors: string[] | undefined;
  let local_modified: boolean | undefined;
  let existing_semver: string | null = null;

  if (existing) {
    const latest = db
      .prepare("SELECT id, semver, content_hash FROM skill_versions WHERE skill_id = ? ORDER BY id DESC LIMIT 1")
      .get(existing.id) as { id: number; semver: string; content_hash: string | null } | undefined;
    existing_semver = latest?.semver ?? null;

    if (existingSourceId != null && existing.source_id === existingSourceId) {
      const latestHash = latest ? (latest.content_hash ?? computeVersionContentHash(latest.id)) : null;
      const curRow = existing.current_version_id
        ? (db.prepare("SELECT content_hash FROM skill_versions WHERE id = ?").get(existing.current_version_id) as { content_hash: string | null } | undefined)
        : undefined;
      const curHash = existing.current_version_id ? (curRow?.content_hash ?? computeVersionContentHash(existing.current_version_id)) : null;
      local_modified = Boolean(existing.upstream_content_hash && curHash && curHash !== existing.upstream_content_hash);
      status = latestHash === incomingHash ? "unchanged" : "update";
    } else if (existing.source === "ingest" && existing.source_id == null) {
      status = "adoptable";
    } else if (existing.source_id != null && existing.source_id !== existingSourceId) {
      status = "conflict";
      const other = db.prepare("SELECT url, author FROM sources WHERE id = ?").get(existing.source_id) as
        | { url: string; author: string | null }
        | undefined;
      conflict_reason = `owned by another source (${other?.author || other?.url || `#${existing.source_id}`})`;
    } else {
      status = "conflict";
      conflict_reason = `name collides with existing ${existing.source} skill`;
    }
  } else {
    const lint = lintSkill({
      name: effectiveName,
      frontmatter: fm,
      body: f.body,
      files: files.map((x) => ({ path: x.path, size: x.content.length })),
    });
    if (!lint.ok) {
      lint_errors = lint.report.filter((d) => d.level === "error").map((d) => d.message);
      status = "conflict";
      conflict_reason = `lint failed: ${lint_errors.join("; ")}`;
    }
  }

  return {
    name: f.name,
    target_name: effectiveName,
    description: String(f.frontmatter.description ?? ""),
    version: rawVer,
    files: f.files.map((x) => x.path),
    security_flags: f.security_flags,
    notes: f.notes,
    upstream_path: repoRelPath,
    upstream_url: upstreamUrl,
    commit,
    author,
    category,
    tags,
    status,
    ...(conflict_reason ? { conflict_reason } : {}),
    ...(lint_errors ? { lint_errors } : {}),
    ...(local_modified !== undefined ? { local_modified } : {}),
    ...(existing ? { existing_skill_id: existing.id, existing_semver } : {}),
  };
}

export async function previewImport(url: string, opts: ImportOptions = {}): Promise<PreviewSkillItem[]> {
  const parsed = parseSource(url);
  const existingSource = findExistingSource(parsed, opts.sourceId);
  const author =
    opts.author !== undefined
      ? resolveSourceAuthor(parsed, opts.author)
      : existingSource?.author ?? resolveSourceAuthor(parsed, undefined);
  const prefix =
    opts.namePrefix !== undefined ? normalizeNamePrefix(opts.namePrefix) : existingSource?.name_prefix ?? "";

  const fetched = await fetchSource(parsed);
  try {
    const found = scanDir(fetched.dir);
    return found.map((f) => classifySkill(f, parsed, existingSource?.id ?? null, author, prefix, fetched.commit));
  } finally {
    fetched.cleanup();
  }
}

export async function checkSourceUpdates(sourceId: number): Promise<{
  source: SourceRecord;
  commit?: string;
  items: PreviewSkillItem[];
  removed: RemovedSkillItem[];
  summary: Record<string, number>;
}> {
  const source = db.prepare("SELECT * FROM sources WHERE id = ?").get(sourceId) as unknown as SourceRecord | undefined;
  if (!source) throw new Error("source not found");
  const parsed = parseSource(source.url);
  const author = source.author ?? resolveSourceAuthor(parsed, undefined);
  const prefix = source.name_prefix ?? "";

  const fetched = await fetchSource(parsed);
  let items: PreviewSkillItem[] = [];
  let commit: string | undefined;
  try {
    commit = fetched.commit;
    const found = scanDir(fetched.dir);
    items = found.map((f) => classifySkill(f, parsed, source.id, author, prefix, commit));
  } finally {
    fetched.cleanup();
  }

  const seenSkillIds = new Set<number>(
    items.filter((i) => i.existing_skill_id != null).map((i) => i.existing_skill_id!),
  );
  const linked = db
    .prepare(
      `SELECT s.id, s.name, s.upstream_path, s.status, s.upstream_status, v.semver AS current_semver
       FROM skills s LEFT JOIN skill_versions v ON v.id = s.current_version_id
       WHERE s.source_id = ? ORDER BY s.name`,
    )
    .all(source.id) as unknown as RemovedSkillItem[];
  const removed = linked.filter((s) => !seenSkillIds.has(s.id));

  const summary = {
    new: items.filter((i) => i.status === "new").length,
    update: items.filter((i) => i.status === "update").length,
    unchanged: items.filter((i) => i.status === "unchanged").length,
    adoptable: items.filter((i) => i.status === "adoptable").length,
    conflict: items.filter((i) => i.status === "conflict").length,
    removed: removed.length,
  };

  return { source, commit, items, removed, summary };
}

function maybeUpdateCategory(
  existing: ExistingSkillRow | undefined,
  skillId: number,
  derivedCategory: string | null,
): string | null {
  if (!derivedCategory) {
    return existing ? categoryNameById(existing.category_id) : null;
  }
  if (!existing) {
    const catId = getOrCreateCategory(derivedCategory);
    db.prepare("UPDATE skills SET category_id = ?, upstream_category = ?, category_overridden = 0 WHERE id = ?").run(
      catId,
      derivedCategory,
      skillId,
    );
    return derivedCategory;
  }
  // Preserve manual overrides, including explicit moves to Uncategorized (category_id = NULL).
  if (existing.category_overridden === 1) {
    return categoryNameById(existing.category_id);
  }
  const currentCatName = categoryNameById(existing.category_id);
  const canAutoMove =
    existing.category_id == null ||
    (existing.upstream_category != null && currentCatName === existing.upstream_category);
  if (canAutoMove) {
    const catId = getOrCreateCategory(derivedCategory);
    db.prepare("UPDATE skills SET category_id = ?, upstream_category = ? WHERE id = ?").run(
      catId,
      derivedCategory,
      skillId,
    );
    return derivedCategory;
  }
  return currentCatName;
}

export async function importFromUrl(
  url: string,
  actorId: number | null = null,
  only?: string[],
  opts: ImportOptions = {},
): Promise<{ source: SourceRecord; items: ImportReportItem[]; removed: RemovedSkillItem[] }> {
  if (only) only = [...new Set(only)];
  const parsed = parseSource(url);
  const { source, existedBefore } = findOrCreateSource(parsed, opts, Boolean(only && only.length > 0));
  const fetched = await fetchSource(parsed);
  const items: ImportReportItem[] = [];
  const seenSkillIds = new Set<number>();
  const prefix = source.name_prefix ?? "";
  const author = source.author ?? resolveSourceAuthor(parsed, undefined);
  let removed: RemovedSkillItem[] = [];
  const isPartial = Boolean(only || opts.targetSkillId != null);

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
      const r = await importOne(
        f,
        parsed,
        source,
        author,
        prefix,
        fetched.commit,
        Boolean(opts.adoptUnlinked),
        opts.targetSkillId,
      );
      items.push(r.item);
      if (r.skillId != null) seenSkillIds.add(r.skillId);
    }

    if (items.length === 0 && !isPartial && !(existedBefore && source.sync_mode === "selected")) {
      items.push({ skill: "(none)", action: "error", error: "no SKILL.md found in source" });
    }

    // Never auto-delete skills removed upstream — mark them upstream_status = 'removed'
    if (!isPartial) {
      const linked = db
        .prepare(
          `SELECT s.id, s.name, s.upstream_path, s.status, s.upstream_status, v.semver AS current_semver
           FROM skills s LEFT JOIN skill_versions v ON v.id = s.current_version_id
           WHERE s.source_id = ?`,
        )
        .all(source.id) as unknown as RemovedSkillItem[];
      for (const row of linked) {
        if (!seenSkillIds.has(row.id)) {
          db.prepare("UPDATE skills SET upstream_status = 'removed' WHERE id = ?").run(row.id);
          removed.push({ ...row, upstream_status: "removed" });
        }
      }
      const changedCount = items.filter((i) => i.action === "created" || i.action === "version-added" || i.action === "adopted").length;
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

  const auditActor = opts.actor ?? { kind: "system" as const, id: actorId };
  audit(auditActor.kind, auditActor.id, "ingest.import", { url: source.url, source_id: source.id, count: items.length });
  const freshSource = db.prepare("SELECT * FROM sources WHERE id = ?").get(source.id) as unknown as SourceRecord;
  return { source: freshSource, items, removed };
}

export async function syncSource(
  sourceId: number,
  actorId: number | null = null,
  opts: { only?: string[]; adoptUnlinked?: boolean; targetSkillId?: number; actor?: ImportActor } = {},
): Promise<{ source: SourceRecord; items: ImportReportItem[]; removed: RemovedSkillItem[] }> {
  const source = db.prepare("SELECT * FROM sources WHERE id = ?").get(sourceId) as unknown as SourceRecord | undefined;
  if (!source) throw new Error("source not found");
  const isPartial = Boolean(opts.only || opts.targetSkillId != null);
  try {
    return await importFromUrl(source.url, actorId, opts.only, {
      sourceId: source.id,
      adoptUnlinked: opts.adoptUnlinked,
      targetSkillId: opts.targetSkillId,
      allowPolicyUpdate: false,
      actor: opts.actor,
    });
  } catch (e: any) {
    if (!isPartial) {
      db.prepare("UPDATE sources SET last_run_at = datetime('now'), last_status = ? WHERE id = ?").run(
        `error: ${String(e.message).slice(0, 200)}`,
        source.id,
      );
    }
    throw e;
  }
}

export async function syncSingleSkill(
  skillName: string,
  actorId: number | null = null,
  actor?: ImportActor,
): Promise<{ source: SourceRecord; item: ImportReportItem }> {
  const s = db.prepare("SELECT * FROM skills WHERE name = ?").get(skillName) as ExistingSkillRow | undefined;
  if (!s) throw new Error(`skill '${skillName}' not found`);
  if (!s.source_id) throw new Error(`skill '${skillName}' is not linked to an upstream source`);
  const res = await syncSource(s.source_id, actorId, { targetSkillId: s.id, actor });
  return {
    source: res.source,
    item: res.items[0] ?? { skill: skillName, action: "error", error: "not found in source" },
  };
}

async function importOne(
  f: FoundSkill,
  parsed: ParsedSource,
  source: SourceRecord,
  author: string | null,
  prefix: string,
  commit: string | undefined,
  adoptUnlinked: boolean,
  targetSkillId?: number,
): Promise<{ item: ImportReportItem; skillId: number | null }> {
  const targetName = buildTargetName(f.name, prefix);
  if (f.parse_error) {
    return {
      skillId: null,
      item: {
        skill: targetName,
        source_name: f.name,
        action: "error",
        error: `invalid SKILL.md frontmatter: ${f.parse_error}`,
      },
    };
  }

  const repoRelPath = fullRepoRelPath(parsed.subpath, f.relPath);
  const catSegments = extractCategorySegments(repoRelPath);
  const derivedCategory = deriveCategoryName(author, catSegments);
  const autoTags = buildAutoTags(author, f.frontmatter);
  const upstreamUrl = buildUpstreamUrl(parsed, repoRelPath, commit);
  const files = nonSkillMdFiles(f);

  const existing = findMatchingSkill(source.id, targetName, repoRelPath, targetSkillId);
  const effectiveName = existing ? existing.name : targetName;
  const fm = buildEffectiveFrontmatter(f, effectiveName);
  const incomingHash = computeSkillContentHash(fm, f.body, files);

  let adopting = false;
  if (existing && existing.source_id !== source.id) {
    if (existing.source === "ingest" && existing.source_id == null) {
      if (!adoptUnlinked) {
        return {
          skillId: null,
          item: {
            skill: effectiveName,
            source_name: f.name,
            action: "conflict",
            error: "unlinked imported skill already exists (enable 'Adopt unlinked' or set a name prefix)",
          },
        };
      }
      adopting = true;
    } else if (existing.source_id != null) {
      const other = db.prepare("SELECT url, author FROM sources WHERE id = ?").get(existing.source_id) as
        | { url: string; author: string | null }
        | undefined;
      return {
        skillId: null,
        item: {
          skill: effectiveName,
          source_name: f.name,
          action: "conflict",
          error: `owned by another source (${other?.author || other?.url || `#${existing.source_id}`})`,
        },
      };
    } else {
      return {
        skillId: null,
        item: {
          skill: effectiveName,
          source_name: f.name,
          action: "conflict",
          error: `name collides with existing ${existing.source} skill`,
        },
      };
    }
  }

  // Change detection against the latest version (includes frontmatter, body, and bundled files)
  let latestVer: { id: number; semver: string; content_hash: string | null } | undefined;
  let currentHash: string | null = null;
  if (existing) {
    latestVer = db
      .prepare("SELECT id, semver, content_hash FROM skill_versions WHERE skill_id = ? ORDER BY id DESC LIMIT 1")
      .get(existing.id) as { id: number; semver: string; content_hash: string | null } | undefined;
    const latestHash = latestVer ? (latestVer.content_hash ?? computeVersionContentHash(latestVer.id)) : null;
    const curRow = existing.current_version_id
      ? (db.prepare("SELECT content_hash FROM skill_versions WHERE id = ?").get(existing.current_version_id) as { content_hash: string | null } | undefined)
      : undefined;
    currentHash = existing.current_version_id ? (curRow?.content_hash ?? computeVersionContentHash(existing.current_version_id)) : null;

    if (latestHash === incomingHash) {
      // Unchanged content: refresh provenance/category/tags without bumping version
      db.prepare(
        `UPDATE skills
         SET source_id = ?, upstream_path = ?, upstream_url = ?, upstream_commit = COALESCE(?, upstream_commit), upstream_status = 'ok'
         WHERE id = ?`,
      ).run(source.id, repoRelPath, upstreamUrl ?? null, commit ?? null, existing.id);
      if (adopting) {
        db.prepare("UPDATE skills SET upstream_content_hash = ? WHERE id = ?").run(incomingHash, existing.id);
      }
      const resultingCat = maybeUpdateCategory(existing, existing.id, derivedCategory);
      const mergedTags = mergeSkillTags(existing.id, autoTags);
      return {
        skillId: existing.id,
        item: {
          skill: existing.name,
          source_name: f.name,
          action: adopting ? "adopted" : "skipped",
          semver: latestVer?.semver,
          category: resultingCat,
          tags: mergedTags,
        },
      };
    }
  }

  const rawVer = String((f.frontmatter.metadata as any)?.version ?? f.frontmatter.version ?? "").trim();
  const ver = nextAvailableSemver(existing?.id ?? null, rawVer);

  const localModified = Boolean(
    existing &&
      !adopting &&
      existing.upstream_content_hash &&
      currentHash &&
      currentHash !== existing.upstream_content_hash,
  );
  const needsReview = f.security_flags.length > 0 || Boolean(source.require_approval) || localModified;

  const r = publishVersion({
    skillName: effectiveName,
    semver: ver,
    body: f.body,
    frontmatter: fm,
    bodyAlreadyStripped: true,
    files,
    sourceUrl: upstreamUrl,
    authorKind: "admin",
    source: "ingest",
    createIfMissing: true,
    forcePending: needsReview,
    fromUpstream: true,
  });
  if (!r.ok) {
    return {
      skillId: existing?.id ?? null,
      item: {
        skill: effectiveName,
        source_name: f.name,
        action: "error",
        error: r.error,
        lint_score: r.lint?.score,
        security_flags: f.security_flags,
      },
    };
  }

  const skillRow = db.prepare("SELECT id, status FROM skills WHERE name = ?").get(effectiveName) as {
    id: number;
    status: string;
  };

  if (f.security_flags.length > 0) {
    db.prepare("UPDATE skills SET security_flags_json = ? WHERE id = ?").run(
      JSON.stringify(f.security_flags),
      skillRow.id,
    );
    if (!existing) {
      db.prepare("UPDATE skills SET status = 'draft' WHERE id = ?").run(skillRow.id);
    }
  } else if (!needsReview) {
    if (skillRow.status !== "deprecated") {
      db.prepare("UPDATE skills SET status = 'published' WHERE id = ?").run(skillRow.id);
    }
    db.prepare("UPDATE skills SET upstream_content_hash = ?, security_flags_json = '[]' WHERE id = ?").run(
      incomingHash,
      skillRow.id,
    );
  }

  db.prepare(
    `UPDATE skills
     SET source_id = ?, upstream_path = ?, upstream_url = ?, upstream_commit = COALESCE(?, upstream_commit), upstream_status = 'ok'
     WHERE id = ?`,
  ).run(source.id, repoRelPath, upstreamUrl ?? null, commit ?? null, skillRow.id);

  const resultingCat = maybeUpdateCategory(existing, skillRow.id, derivedCategory);
  const mergedTags = mergeSkillTags(skillRow.id, autoTags);

  const action: ImportReportItem["action"] = adopting
    ? "adopted"
    : existing
      ? "version-added"
      : "created";

  return {
    skillId: skillRow.id,
    item: {
      skill: effectiveName,
      source_name: f.name,
      action,
      semver: ver,
      pending: needsReview,
      lint_score: r.lint?.score,
      ...(f.security_flags.length ? { security_flags: f.security_flags } : {}),
      notes: f.notes,
      category: resultingCat,
      tags: mergedTags,
      ...(localModified ? { local_modified: true } : {}),
    },
  };
}
