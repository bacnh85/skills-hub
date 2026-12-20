import { db, audit } from "../db.ts";
import { deleteSkillWithSnapshot, restoreSkill, approveVersion, rejectVersion, type SkillSnapshot } from "./service.ts";

// Single consolidated undo buffer for the last deletes across REST and MCP.
let undoSeq = 0;
let undoBuffer: { id: number; snapshots: SkillSnapshot[]; actorKey: string }[] = [];

export function actorKeyOf(kind: "admin" | "user", id: number | null): string {
  return `${kind}:${id ?? "null"}`;
}

export function deleteSkills(
  names: string[],
  actorId: number | null,
  actorKind: "admin" | "user" = "admin",
): { deleted: string[]; missing: string[]; undo_id: number } {
  const missing: string[] = [];
  const snapshots: SkillSnapshot[] = [];
  for (const name of names) {
    const r = deleteSkillWithSnapshot(name);
    if (!r) { missing.push(name); continue; }
    snapshots.push(r.snapshot);
  }
  const entry = { id: ++undoSeq, snapshots, actorKey: actorKeyOf(actorKind, actorId) };
  undoBuffer.unshift(entry);
  if (undoBuffer.length > 10) undoBuffer.pop();
  audit(actorKind, actorId, "skill.delete.batch", { names, deleted: snapshots.length, missing });
  return { deleted: snapshots.map((s) => s.skill.name), missing, undo_id: entry.id };
}

export function undoDelete(
  undoId: number,
  actorId: number | null,
  actorKind: "admin" | "user" = "admin",
): { restored: string[]; skipped: string[] } | null {
  const key = actorKeyOf(actorKind, actorId);
  const entry = undoBuffer.find((u) => u.id === undoId && u.actorKey === key);
  if (!entry) return null;
  const restored: string[] = [];
  const skipped: string[] = [];
  for (const snap of entry.snapshots) {
    if (restoreSkill(snap)) restored.push(snap.skill.name);
    else skipped.push(snap.skill.name);
  }
  undoBuffer = undoBuffer.filter((u) => u.id !== undoId);
  audit(actorKind, actorId, "skill.restore", { restored, skipped });
  return { restored, skipped };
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

export function mergeSkillTags(skillId: number, rawTags: string[]): string[] {
  const added: string[] = [];
  for (const raw of rawTags) {
    const t = normalizeTag(raw);
    if (!t) continue;
    let row = db.prepare("SELECT id FROM tags WHERE name = ?").get(t) as any;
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
}

export function updateSkillMeta(
  name: string,
  patch: { status?: "draft" | "published" | "deprecated"; tags?: string[]; category_id?: number | null },
  actorId: number | null,
  actorKind: "admin" | "user" = "admin",
): boolean {
  const s = db.prepare("SELECT id FROM skills WHERE name = ?").get(name) as any;
  if (!s) return false;
  if (patch.category_id !== undefined) {
    db.prepare("UPDATE skills SET category_id = ?, category_overridden = 1 WHERE id = ?").run(patch.category_id, s.id);
  }
  if (patch.status) db.prepare("UPDATE skills SET status = ?, updated_at = datetime('now') WHERE id = ?").run(patch.status, s.id);
  if (patch.tags) {
    db.prepare("DELETE FROM skill_tags WHERE skill_id = ?").run(s.id);
    mergeSkillTags(s.id, patch.tags);
  }
  audit(actorKind, actorId, "skill.update", { name, ...patch });
  return true;
}

export { approveVersion, rejectVersion };
