import { test } from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../src/db.ts";
import { createCatalog } from "../src/skills/catalog.ts";
import type { AdminInfo, UserInfo, TokenInfo } from "../src/auth.ts";

const ADMIN: AdminInfo = { kind: "admin", id: 1, name: "admin", role: "admin", via: "token" };
const EDITOR_A: UserInfo = {
  kind: "user",
  id: 10,
  email: "a@example.com",
  display_name: "Editor A",
  role: "editor",
  groups: [],
  has_password: true,
  via: "session",
};
const EDITOR_B: UserInfo = {
  kind: "user",
  id: 11,
  email: "b@example.com",
  display_name: "Editor B",
  role: "editor",
  groups: [],
  has_password: true,
  via: "session",
};
const VIEWER: UserInfo = {
  kind: "user",
  id: 12,
  email: "v@example.com",
  display_name: "Viewer",
  role: "viewer",
  groups: [],
  has_password: true,
  via: "session",
};

function setup(publicSkillAccess = false) {
  const db = openDatabase(":memory:");
  // Seed users matching actor IDs so owner_user_id / author_user_id FKs succeed
  db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (10, 'a@example.com', 'Editor A', 'editor')").run();
  db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (11, 'b@example.com', 'Editor B', 'editor')").run();
  db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (12, 'v@example.com', 'Viewer', 'viewer')").run();
  const auditEvents: { kind: string; id: number | null; action: string; detail: unknown }[] = [];
  const catalog = createCatalog({
    db,
    publicSkillAccess,
    audit: (kind, id, action, detail) => auditEvents.push({ kind, id, action, detail }),
  });
  return { db, catalog, auditEvents };
}

const GOOD_DESC = "Performs a helpful workflow for testing the catalog. Use when verifying invariants.";
const GOOD_BODY = "# Workflow\n\n1. Read input\n2. Produce result";

test("visibility & Pin matrix across anonymous, viewer, editor, admin, and scoped tokens", () => {
  const { db, catalog } = setup(false);
  const adminCat = catalog.for(ADMIN);

  // Create category, published skill (v1.0.0 + v1.2.0 + v2.0.0), draft skill, and collection
  const catRes = adminCat.createCategory({ name: "eng" });
  assert.equal(catRes.ok, true);
  const catId = catRes.value.id;

  const p1 = adminCat.publish({
    skillName: "pin-skill",
    semver: "1.0.0",
    body: GOOD_BODY,
    frontmatter: { description: GOOD_DESC },
    files: [{ path: "references/doc.md", content: "v1.0.0 ref" }],
    categoryId: catId,
    publish: true,
    createIfMissing: true,
  });
  assert.equal(p1.ok, true);
  assert.equal(adminCat.publish({ skillName: "pin-skill", semver: "1.2.0", body: GOOD_BODY + "\nv1.2", frontmatter: { description: GOOD_DESC }, files: [{ path: "references/doc.md", content: "v1.2.0 ref" }] }).ok, true);
  assert.equal(adminCat.publish({ skillName: "pin-skill", semver: "2.0.0", body: GOOD_BODY + "\nv2.0", frontmatter: { description: GOOD_DESC } }).ok, true);

  // Draft skill with a local source URL
  const srcId = Number(
    db.prepare("INSERT INTO sources (url, kind, canonical_key, author) VALUES ('/secret/local/path', 'local', 'local:/secret/local/path', 'local')").run().lastInsertRowid,
  );
  const d1 = adminCat.publish({
    skillName: "draft-secret",
    semver: "0.1.0",
    body: GOOD_BODY,
    frontmatter: { description: GOOD_DESC },
    publish: false,
    createIfMissing: true,
  });
  assert.equal(d1.ok, true);
  db.prepare("UPDATE skills SET source_id = ? WHERE name = 'draft-secret'").run(srcId);

  // Anonymous denied when publicSkillAccess=false
  assert.deepEqual(catalog.for(null).listVisible().ok, false);
  const anonErr = catalog.for(null).getPublishedSkill("pin-skill");
  assert.equal(anonErr.ok, false);
  if (!anonErr.ok) assert.equal(anonErr.error.code, "unauthorized");

  // Viewer sees published skill only, draft returns not_found
  const viewerList = catalog.for(VIEWER).listSkills();
  assert.equal(viewerList.ok, true);
  if (viewerList.ok) assert.deepEqual(viewerList.value.map((s) => s.name), ["pin-skill"]);
  const viewerDraft = catalog.for(VIEWER).getSkill("draft-secret");
  assert.equal(viewerDraft.ok, false);
  if (!viewerDraft.ok) assert.equal(viewerDraft.error.code, "not_found");

  // Editor sees draft, but local source URL is redacted; admin sees raw local path
  const edDetail = catalog.for(EDITOR_A).getSkill("draft-secret");
  assert.equal(edDetail.ok, true);
  if (edDetail.ok) assert.equal(edDetail.value.source_record?.url, null);
  const admDetail = adminCat.getSkill("draft-secret");
  assert.equal(admDetail.ok, true);
  if (admDetail.ok) assert.equal(admDetail.value.source_record?.url, "/secret/local/path");

  // Scoped token with category=latest AND skill=major:1 (more specific skill assignment wins!)
  const tokId = Number(
    db.prepare("INSERT INTO tokens (name, token_hash, prefix, scopes_json) VALUES ('tok', 'h1', 'ct_h1', '[\"skills:read\"]')").run().lastInsertRowid,
  );
  db.prepare("INSERT INTO assignments (token_id, kind, target_id, pin) VALUES (?, 'category', ?, 'latest')").run(tokId, catId);
  db.prepare("INSERT INTO assignments (token_id, kind, target_id, pin) VALUES (?, 'skill', ?, 'major:1')").run(tokId, p1.value.skillId);

  const TOKEN: TokenInfo = { kind: "token", id: tokId, name: "tok", scopes: ["skills:read"], owner_user_id: null, via: "token" };
  const tokCat = catalog.for(TOKEN);

  const vis = tokCat.listVisible();
  assert.equal(vis.ok, true);
  if (vis.ok) {
    assert.equal(vis.value.length, 1);
    assert.equal(vis.value[0].semver, "1.2.0"); // highest approved in major 1
    assert.equal(vis.value[0].pin, "major:1");
  }

  // Allowed version within pin succeeds; v2.0.0 is forbidden(pin_disallowed)
  assert.equal(tokCat.getPublishedSkill("pin-skill", "1.0.0").ok, true);
  assert.equal(tokCat.readPublishedFile("pin-skill", "references/doc.md", "1.0.0").ok, true);
  const dis = tokCat.getPublishedSkill("pin-skill", "2.0.0");
  assert.equal(dis.ok, false);
  if (!dis.ok) {
    assert.equal(dis.error.code, "forbidden");
    if (dis.error.code === "forbidden") assert.equal(dis.error.reason, "pin_disallowed");
  }
  const disBundle = tokCat.getBundleFiles("pin-skill", "2.0.0");
  assert.equal(disBundle.ok, false);
  if (!disBundle.ok) assert.equal(disBundle.error.code, "forbidden");

  // Unassigned skill returns forbidden(not_assigned)
  const unass = tokCat.getPublishedSkill("draft-secret");
  assert.equal(unass.ok, false);
  if (!unass.ok) {
    assert.equal(unass.error.code, "forbidden");
    if (unass.error.code === "forbidden") assert.equal(unass.error.reason, "not_assigned");
  }

  // Unassigned collection returns forbidden(not_assigned)
  const colRes = adminCat.createCollection({ name: "hidden-col", skill_ids: [d1.value.skillId] });
  assert.equal(colRes.ok, true);
  const colDenied = tokCat.getCollectionBundleFiles("hidden-col");
  assert.equal(colDenied.ok, false);
  if (!colDenied.ok) assert.equal(colDenied.error.code, "forbidden");

  // Anonymous allowed when publicSkillAccess=true (published only)
  const pubCatalog = createCatalog({ db, publicSkillAccess: true, audit: () => {} });
  assert.equal(pubCatalog.for(null).getPublishedSkill("pin-skill").ok, true);
  assert.equal(pubCatalog.for(null).getPublishedSkill("draft-secret").ok, false);
  db.close();
});

test("deleteSkills enforces ownership atomically (MCP bypass regression)", () => {
  const { db, catalog } = setup();
  const aCat = catalog.for(EDITOR_A);
  const bCat = catalog.for(EDITOR_B);

  const sa = aCat.publish({
    skillName: "owned-by-a",
    body: GOOD_BODY,
    frontmatter: { description: GOOD_DESC },
    createIfMissing: true,
  });
  const sb = bCat.publish({
    skillName: "owned-by-b",
    body: GOOD_BODY,
    frontmatter: { description: GOOD_DESC },
    createIfMissing: true,
  });
  assert.equal(sa.ok, true);
  assert.equal(sb.ok, true);

  // Editor A cannot delete Editor B's skill, even inside a batch starting with their own skill
  const batchDenied = aCat.deleteSkills(["owned-by-a", "owned-by-b"]);
  assert.equal(batchDenied.ok, false);
  if (!batchDenied.ok) {
    assert.equal(batchDenied.error.code, "forbidden");
    if (batchDenied.error.code === "forbidden") assert.equal(batchDenied.error.reason, "ownership");
  }
  // Neither skill was deleted
  assert.equal(aCat.getSkill("owned-by-a").ok, true);
  assert.equal(bCat.getSkill("owned-by-b").ok, true);

  // Editor A can delete their own skill
  const ownDel = aCat.deleteSkills(["owned-by-a"]);
  assert.equal(ownDel.ok, true);
  assert.equal(catalog.for(ADMIN).getSkill("owned-by-a").ok, false);

  // Admin can delete Editor B's skill
  const admDel = catalog.for(ADMIN).deleteSkills(["owned-by-b"]);
  assert.equal(admDel.ok, true);
  assert.equal(catalog.for(ADMIN).getSkill("owned-by-b").ok, false);
  db.close();
});

test("deleteSkills & undoDelete snapshot and restore assignments and group_assignments", () => {
  const { db, catalog } = setup();
  const adminCat = catalog.for(ADMIN);

  const pub = adminCat.publish({
    skillName: "undo-me",
    body: GOOD_BODY,
    frontmatter: { description: GOOD_DESC },
    tags: ["Alpha", "beta"],
    files: [{ path: "references/notes.md", content: "important notes" }],
    createIfMissing: true,
  });
  assert.equal(pub.ok, true);
  const skillId = pub.value.skillId;

  const col = adminCat.createCollection({ name: "core", skill_ids: [skillId] });
  assert.equal(col.ok, true);
  const tokId = Number(
    db.prepare("INSERT INTO tokens (name, token_hash, prefix, scopes_json) VALUES ('t', 'h2', 'ct_h2', '[\"skills:read\"]')").run().lastInsertRowid,
  );
  db.prepare("INSERT INTO assignments (token_id, kind, target_id, pin) VALUES (?, 'skill', ?, 'exact:0.1.0')").run(tokId, skillId);
  db.prepare("INSERT INTO group_assignments (group_name, kind, target_id, pin) VALUES ('devs', 'skill', ?, 'major:0')").run(skillId);

  const del = adminCat.deleteSkills(["undo-me"]);
  assert.equal(del.ok, true);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM assignments WHERE kind = 'skill' AND target_id = ?").get(skillId) as any).n, 0);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM group_assignments WHERE kind = 'skill' AND target_id = ?").get(skillId) as any).n, 0);

  // Another actor cannot redeem Admin's undo_id
  const foreignUndo = catalog.for(EDITOR_A).undoDelete(del.value.undo_id);
  assert.equal(foreignUndo.ok, false);
  if (!foreignUndo.ok) assert.equal(foreignUndo.error.code, "not_found");

  // Admin restores everything including group_assignments
  const restored = adminCat.undoDelete(del.value.undo_id);
  assert.equal(restored.ok, true);
  if (restored.ok) assert.deepEqual(restored.value.restored, ["undo-me"]);

  assert.equal((db.prepare("SELECT COUNT(*) n FROM assignments WHERE kind = 'skill' AND target_id = ?").get(skillId) as any).n, 1);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM group_assignments WHERE kind = 'skill' AND target_id = ?").get(skillId) as any).n, 1);
  const detail = adminCat.getSkill("undo-me");
  assert.equal(detail.ok, true);
  if (detail.ok) {
    assert.deepEqual(detail.value.tags, ["alpha", "beta"]);
    assert.equal(detail.value.current?.files.length, 1);
  }
  db.close();
});

test("deleting a Category or Collection cleans up assignments and group_assignments", () => {
  const { db, catalog } = setup();
  const adminCat = catalog.for(ADMIN);

  const cat = adminCat.createCategory({ name: "ops" });
  const col = adminCat.createCollection({ name: "starter" });
  assert.equal(cat.ok, true);
  assert.equal(col.ok, true);

  const pub = adminCat.publish({
    skillName: "ops-skill",
    body: GOOD_BODY,
    frontmatter: { description: GOOD_DESC },
    categoryId: cat.value.id,
    createIfMissing: true,
  });
  assert.equal(pub.ok, true);

  const tokId = Number(
    db.prepare("INSERT INTO tokens (name, token_hash, prefix, scopes_json) VALUES ('t', 'h3', 'ct_h3', '[\"skills:read\"]')").run().lastInsertRowid,
  );
  db.prepare("INSERT INTO assignments (token_id, kind, target_id, pin) VALUES (?, 'category', ?, 'latest')").run(tokId, cat.value.id);
  db.prepare("INSERT INTO group_assignments (group_name, kind, target_id, pin) VALUES ('ops', 'category', ?, 'latest')").run(cat.value.id);
  db.prepare("INSERT INTO assignments (token_id, kind, target_id, pin) VALUES (?, 'collection', ?, 'latest')").run(tokId, col.value.id);
  db.prepare("INSERT INTO group_assignments (group_name, kind, target_id, pin) VALUES ('ops', 'collection', ?, 'latest')").run(col.value.id);

  assert.equal(adminCat.deleteCategory(cat.value.id).ok, true);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM assignments WHERE kind = 'category'").get() as any).n, 0);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM group_assignments WHERE kind = 'category'").get() as any).n, 0);
  const afterCatDel = adminCat.getSkill("ops-skill");
  assert.equal(afterCatDel.ok, true);
  if (afterCatDel.ok) assert.equal(afterCatDel.value.category_id, null);

  assert.equal(adminCat.deleteCollection(col.value.id).ok, true);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM assignments WHERE kind = 'collection'").get() as any).n, 0);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM group_assignments WHERE kind = 'collection'").get() as any).n, 0);
  db.close();
});

test("atomic publish, auto-bump, token pending status, editDescription hash flip, and category_overridden", () => {
  const { db, catalog } = setup();
  const adminCat = catalog.for(ADMIN);

  // Lint failure rolls back completely (no orphan skill row created)
  const bad = adminCat.publish({
    skillName: "bad-skill",
    body: "",
    frontmatter: { description: GOOD_DESC },
    createIfMissing: true,
  });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.error.code, "validation");
  assert.equal(adminCat.getSkill("bad-skill").ok, false);

  // Create draft with tags and category atomically
  const cat = adminCat.createCategory({ name: "docs" });
  assert.equal(cat.ok, true);
  const created = adminCat.publish({
    skillName: "doc-writer",
    body: GOOD_BODY,
    frontmatter: { description: GOOD_DESC },
    categoryId: cat.value.id,
    tags: ["Writing", "DOCS"],
    publish: false,
    createIfMissing: true,
  });
  assert.equal(created.ok, true);
  if (created.ok) assert.equal(created.value.semver, "0.1.0");
  const detail = adminCat.getSkill("doc-writer");
  assert.equal(detail.ok, true);
  if (detail.ok) {
    assert.equal(detail.value.status, "draft");
    assert.equal(detail.value.category, "docs");
    assert.deepEqual(detail.value.tags, ["docs", "writing"]);
  }

  // Client token with skills:write lands pending and auto patch-bumps to 0.1.1
  const tok: TokenInfo = { kind: "token", id: 99, name: "writer", scopes: ["skills:read", "skills:write"], owner_user_id: null, via: "token" };
  const tokPub = catalog.for(tok).publish({
    skillName: "doc-writer",
    body: GOOD_BODY + "\nclient edit",
    frontmatter: { description: GOOD_DESC },
  });
  assert.equal(tokPub.ok, true);
  if (tokPub.ok) {
    assert.equal(tokPub.value.status, "pending");
    assert.equal(tokPub.value.semver, "0.1.1");
  }

  // Mark doc-writer as upstream-synced, then editDescription flips local_modified to true
  const srcId = Number(
    db.prepare("INSERT INTO sources (url, kind, canonical_key, author) VALUES ('https://example.com/r', 'git', 'git:r', 'ex')").run().lastInsertRowid,
  );
  const initialHash = catalog.ingest.computeVersionContentHash(created.value.versionId);
  db.prepare("UPDATE skills SET source_id = ?, upstream_content_hash = ? WHERE id = ?").run(srcId, initialHash, created.value.skillId);

  const beforeEdit = adminCat.getSkill("doc-writer");
  assert.equal(beforeEdit.ok && beforeEdit.value.local_modified, false);

  const editRes = adminCat.editDescription(created.value.versionId, "Updated description for local override. Use when editing docs.");
  assert.equal(editRes.ok, true);

  const afterEdit = adminCat.getSkill("doc-writer");
  assert.equal(afterEdit.ok && afterEdit.value.local_modified, true);

  // updateSkill by categoryName honors createCategory flag and sets category_overridden = 1
  const missingCat = adminCat.updateSkill("doc-writer", { categoryName: "brand-new", createCategory: false });
  assert.equal(missingCat.ok, false);
  if (!missingCat.ok) assert.equal(missingCat.error.code, "not_found");

  const okCat = adminCat.updateSkill("doc-writer", { categoryName: "brand-new", createCategory: true });
  assert.equal(okCat.ok, true);
  const row = db.prepare("SELECT category_overridden FROM skills WHERE id = ?").get(created.value.skillId) as { category_overridden: number };
  assert.equal(row.category_overridden, 1);

  db.close();
});

test("per-actor undo buffer isolation, no empty undo entries on 404, deleted-user FK guard, and preserved pin", () => {
  const { db, catalog, auditEvents } = setup();
  const adminCat = catalog.for(ADMIN);
  const editorCat = catalog.for(EDITOR_A);

  // Create a skill owned by EDITOR_A
  const owned = editorCat.publish({
    skillName: "editor-undo-skill",
    semver: "1.0.0",
    body: GOOD_BODY,
    frontmatter: { description: GOOD_DESC },
    createIfMissing: true,
  });
  assert.equal(owned.ok, true);
  if (!owned.ok) return;

  // Token pinned to major:1 must report pin === "major:1" from getPublishedSkill
  const tokRow = db
    .prepare("INSERT INTO tokens (name, token_hash, prefix, scopes_json) VALUES ('pin-tok', 'hash-pin', 'ct_pin', '[\"skills:read\"]')")
    .run();
  const tokId = Number(tokRow.lastInsertRowid);
  db.prepare("INSERT INTO assignments (token_id, kind, target_id, pin) VALUES (?, 'skill', ?, 'major:1')").run(tokId, owned.value.skillId);
  const tok: TokenInfo = { kind: "token", id: tokId, name: "pin-tok", scopes: ["skills:read"], owner_user_id: null, via: "token" };
  const fetched = catalog.for(tok).getPublishedSkill("editor-undo-skill");
  assert.equal(fetched.ok, true);
  if (fetched.ok) assert.equal(fetched.value.skill.pin, "major:1");

  // Delete editor-undo-skill as EDITOR_A -> undo entry captured
  const edDel = editorCat.deleteSkills(["editor-undo-skill"]);
  assert.equal(edDel.ok, true);
  if (!edDel.ok) return;

  // 12 deletes by ADMIN must NOT evict EDITOR_A's undo entry
  for (let i = 0; i < 12; i++) {
    const s = adminCat.publish({
      skillName: `admin-tmp-${i}`,
      semver: "1.0.0",
      body: GOOD_BODY,
      frontmatter: { description: GOOD_DESC },
      createIfMissing: true,
    });
    assert.equal(s.ok, true);
    assert.equal(adminCat.deleteSkills([`admin-tmp-${i}`]).ok, true);
  }

  // Deleting a nonexistent skill returns undo_id: 0 and logs no skill.delete.batch audit
  const auditsBefore = auditEvents.filter((e) => e.action === "skill.delete.batch").length;
  const noopDel = editorCat.deleteSkills(["does-not-exist"]);
  assert.equal(noopDel.ok, true);
  if (noopDel.ok) {
    assert.equal(noopDel.value.undo_id, 0);
    assert.deepEqual(noopDel.value.deleted, []);
  }
  assert.equal(auditEvents.filter((e) => e.action === "skill.delete.batch").length, auditsBefore);

  // Deleting the referenced user before undoDelete nulls FKs cleanly instead of throwing
  db.prepare("DELETE FROM users WHERE id = ?").run(EDITOR_A.id);
  const restored = editorCat.undoDelete(edDel.value.undo_id);
  assert.equal(restored.ok, true);
  if (restored.ok) assert.deepEqual(restored.value.restored, ["editor-undo-skill"]);
  const restoredRow = db.prepare("SELECT owner_user_id FROM skills WHERE name = 'editor-undo-skill'").get() as {
    owner_user_id: number | null;
  };
  assert.equal(restoredRow.owner_user_id, null);

  db.close();
});
