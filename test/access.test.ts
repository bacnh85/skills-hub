import { test } from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../src/db.ts";
import { createCatalog } from "../src/skills/catalog.ts";
import { createAccess } from "../src/access.ts";
import { parsePin, isVersionAllowedByPin } from "../src/pin.ts";
import type { AdminInfo, UserInfo } from "../src/auth.ts";

const ADMIN: AdminInfo = { kind: "admin", id: 1, name: "admin", role: "admin", via: "session" };
const USER_A: UserInfo = {
  kind: "user",
  id: 10,
  email: "a@example.com",
  display_name: "Alice",
  role: "editor",
  groups: ["Platform", "dev-tools"],
  has_password: true,
  via: "session",
};
const USER_B: UserInfo = {
  kind: "user",
  id: 11,
  email: "b@example.com",
  display_name: "Bob",
  role: "viewer",
  groups: [],
  has_password: true,
  via: "session",
};

function setup() {
  const db = openDatabase(":memory:");
  db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (10, 'a@example.com', 'Alice', 'editor')").run();
  db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (11, 'b@example.com', 'Bob', 'viewer')").run();
  const auditEvents: { kind: string; id: number | null; action: string; detail: unknown }[] = [];
  const audit = (kind: "admin" | "user" | "token" | "system", id: number | null, action: string, detail?: unknown) => {
    auditEvents.push({ kind, id, action, detail });
  };
  const catalog = createCatalog({ db, publicSkillAccess: false, audit });
  const access = createAccess({
    db,
    previewToken: (tokenId) => catalog.system().previewToken(tokenId),
    audit,
  });

  // Seed a category, skill, and collection for assignment target_name resolution
  const cat = catalog.for(ADMIN).createCategory({ name: "engineering", description: "Eng skills" });
  assert.equal(cat.ok, true);
  const categoryId = cat.value.id;

  const skill = catalog.for(ADMIN).publish({
    skillName: "test-skill",
    semver: "1.2.3",
    body: "Use this skill to verify access module behavior carefully.\n".repeat(6),
    frontmatter: { description: "A test skill for verifying access token assignments and version pin resolution rules." },
    categoryId,
    publish: true,
    createIfMissing: true,
  });
  assert.equal(skill.ok, true);
  const skillId = skill.value.skillId;

  const col = catalog.for(ADMIN).createCollection({
    name: "starter-pack",
    description: "Starter collection",
    skill_ids: [skillId],
  });
  assert.equal(col.ok, true);
  const collectionId = col.value.id;

  return { db, catalog, access, auditEvents, categoryId, skillId, collectionId };
}

test("parsePin normalizes valid pins and rejects malformed pins", () => {
  assert.deepEqual(parsePin(""), { ok: true, pin: { kind: "latest" }, canonical: "latest" });
  assert.deepEqual(parsePin("latest"), { ok: true, pin: { kind: "latest" }, canonical: "latest" });
  assert.deepEqual(parsePin("  latest  "), { ok: true, pin: { kind: "latest" }, canonical: "latest" });
  assert.deepEqual(parsePin("1.2.3"), { ok: true, pin: { kind: "exact", semver: "1.2.3" }, canonical: "exact:1.2.3" });
  assert.deepEqual(parsePin("exact:1.2.3-beta.1"), {
    ok: true,
    pin: { kind: "exact", semver: "1.2.3-beta.1" },
    canonical: "exact:1.2.3-beta.1",
  });
  assert.deepEqual(parsePin("major:2"), { ok: true, pin: { kind: "major", major: 2 }, canonical: "major:2" });
  assert.deepEqual(parsePin("major:0"), { ok: true, pin: { kind: "major", major: 0 }, canonical: "major:0" });

  for (const bad of ["major:abc", "major:", "major:-1", "major:1.2", "exact:not-a-semver", "exact:v1.2.3", "v1.2.3", "1.2", "garbage"]) {
    const res = parsePin(bad);
    assert.equal(res.ok, false, `expected ${bad} to be rejected`);
  }
});

test("isVersionAllowedByPin enforces latest, major:N, exact:X.Y.Z, and denies malformed pins", () => {
  assert.equal(isVersionAllowedByPin("latest", "2.0.0"), true);
  assert.equal(isVersionAllowedByPin("", "0.1.0"), true);
  assert.equal(isVersionAllowedByPin("major:1", "1.4.2"), true);
  assert.equal(isVersionAllowedByPin("major:1", "2.0.0"), false);
  assert.equal(isVersionAllowedByPin("exact:1.2.3", "1.2.3"), true);
  assert.equal(isVersionAllowedByPin("exact:1.2.3", "1.2.4"), false);
  assert.equal(isVersionAllowedByPin("1.2.3", "1.2.3"), true);
  assert.equal(isVersionAllowedByPin("major:abc", "1.0.0"), false);
  assert.equal(isVersionAllowedByPin("exact:bad", "1.0.0"), false);
});

test("token minting enforces RBAC, auto-applies case-insensitive group defaults, and records audit action", () => {
  const { access, auditEvents, skillId, categoryId } = setup();

  // Admin creates group defaults (mixed case)
  assert.equal(
    access.for(ADMIN).setGroupAssignment({ group_name: "platform", kind: "skill", target_id: skillId, pin: "1.2.3" }).ok,
    true,
  );
  assert.equal(
    access.for(ADMIN).setGroupAssignment({ group_name: "DEV-TOOLS", kind: "category", target_id: categoryId, pin: "major:1" }).ok,
    true,
  );

  // Viewer cannot mint skills:write tokens
  const deniedWrite = access.for(USER_B).mintToken({ name: "bob-write", scopes: ["skills:read", "skills:write"] });
  assert.equal(deniedWrite.ok, false);
  assert.equal(deniedWrite.error.code, "forbidden");

  // Viewer can mint skills:read tokens
  const bobTok = access.for(USER_B).mintToken({ name: "bob-read", scopes: ["skills:read"] });
  assert.equal(bobTok.ok, true);
  assert.match(bobTok.value.token, /^ct_/);
  assert.equal(auditEvents.at(-1)?.action, "token.create");

  // Editor in groups ["Platform", "dev-tools"] gets both group defaults auto-applied on CLI mint
  const aliceCli = access.for(USER_A).mintToken({
    name: "alice-cli",
    scopes: ["skills:read", "skills:write"],
    auditAction: "token.create.cli",
  });
  assert.equal(aliceCli.ok, true);
  assert.equal(auditEvents.at(-1)?.action, "token.create.cli");

  const assigns = access.for(USER_A).listAssignments(aliceCli.value.id);
  assert.equal(assigns.ok, true);
  assert.equal(assigns.value.length, 2);
  assert.equal(assigns.value.find((a) => a.kind === "skill")?.pin, "exact:1.2.3");
  assert.equal(assigns.value.find((a) => a.kind === "category")?.pin, "major:1");

  const preview = access.for(USER_A).previewToken(aliceCli.value.id);
  assert.equal(preview.ok, true);
  assert.equal(preview.value.length, 1);
  assert.equal(preview.value[0].name, "test-skill");
  assert.equal(preview.value[0].semver, "1.2.3");
});

test("ownership isolation, revoke-before-purge, and uniform 404 on missing/purged tokens", () => {
  const { access, skillId } = setup();

  const aliceTok = access.for(USER_A).mintToken({ name: "alice-tok" });
  const bobTok = access.for(USER_B).mintToken({ name: "bob-tok" });
  assert.equal(aliceTok.ok && bobTok.ok, true);
  if (!aliceTok.ok || !bobTok.ok) return;

  // Add an assignment to Alice's token
  const added = access.for(USER_A).setAssignment(aliceTok.value.id, { kind: "skill", target_id: skillId, pin: "latest" });
  assert.equal(added.ok, true);

  // Scoped listing and counts
  const bobList = access.for(USER_B).listTokens();
  assert.equal(bobList.ok, true);
  assert.equal(bobList.value.length, 1);
  assert.equal(bobList.value[0].name, "bob-tok");
  assert.deepEqual(access.for(USER_B).activeTokenCount(), { ok: true, value: 1 });
  assert.deepEqual(access.for(ADMIN).activeTokenCount(), { ok: true, value: 2 });

  // User B cannot access User A's token on any operation
  assert.equal(access.for(USER_B).revokeToken(aliceTok.value.id).ok, false);
  assert.equal(access.for(USER_B).purgeToken(aliceTok.value.id).ok, false);
  assert.equal(access.for(USER_B).listAssignments(aliceTok.value.id).ok, false);
  assert.equal(access.for(USER_B).setAssignment(aliceTok.value.id, { kind: "skill", target_id: skillId }).ok, false);
  assert.equal(access.for(USER_B).deleteAssignment(aliceTok.value.id, 1).ok, false);
  assert.equal(access.for(USER_B).previewToken(aliceTok.value.id).ok, false);

  for (const res of [
    access.for(USER_B).revokeToken(aliceTok.value.id),
    access.for(USER_B).purgeToken(aliceTok.value.id),
    access.for(USER_B).listAssignments(aliceTok.value.id),
    access.for(USER_B).setAssignment(aliceTok.value.id, { kind: "skill", target_id: skillId }),
    access.for(USER_B).deleteAssignment(aliceTok.value.id, 1),
    access.for(USER_B).previewToken(aliceTok.value.id),
  ]) {
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "forbidden");
  }

  // Purge refuses active token (409 conflict)
  const earlyPurge = access.for(ADMIN).purgeToken(aliceTok.value.id);
  assert.equal(earlyPurge.ok, false);
  assert.equal(earlyPurge.error.code, "conflict");

  // Admin can revoke and purge User A's token
  assert.equal(access.for(ADMIN).revokeToken(aliceTok.value.id).ok, true);
  assert.equal(access.for(ADMIN).purgeToken(aliceTok.value.id).ok, true);

  // All 6 per-token operations return 404 not_found for both purged and nonexistent token IDs
  for (const missingId of [aliceTok.value.id, 999999]) {
    for (const res of [
      access.for(ADMIN).revokeToken(missingId),
      access.for(ADMIN).purgeToken(missingId),
      access.for(ADMIN).listAssignments(missingId),
      access.for(ADMIN).setAssignment(missingId, { kind: "skill", target_id: skillId }),
      access.for(ADMIN).deleteAssignment(missingId, 1),
      access.for(ADMIN).previewToken(missingId),
    ]) {
      assert.equal(res.ok, false);
      assert.equal(res.error.code, "not_found");
    }
  }
});

test("assignments and group assignments validate pins, resolve target_name, and enforce admin RBAC", () => {
  const { access, categoryId, collectionId, skillId } = setup();

  const tok = access.for(USER_A).mintToken({ name: "targets" });
  assert.equal(tok.ok, true);
  if (!tok.ok) return;

  // Validation rejects invalid pins on both token and group assignments
  const badAssign = access.for(USER_A).setAssignment(tok.value.id, { kind: "skill", target_id: skillId, pin: "major:nope" });
  assert.equal(badAssign.ok, false);
  assert.equal(badAssign.error.code, "validation");

  const badGroup = access.for(ADMIN).setGroupAssignment({ group_name: "ops", kind: "skill", target_id: skillId, pin: "exact:bad" });
  assert.equal(badGroup.ok, false);
  assert.equal(badGroup.error.code, "validation");

  // Bare semver normalized to exact:
  const bare = access.for(USER_A).setAssignment(tok.value.id, { kind: "skill", target_id: skillId, pin: "1.0.0" });
  assert.deepEqual(bare, { ok: true, value: { ok: true, pin: "exact:1.0.0" } });
  assert.equal(access.for(USER_A).setAssignment(tok.value.id, { kind: "category", target_id: categoryId, pin: "latest" }).ok, true);
  assert.equal(access.for(USER_A).setAssignment(tok.value.id, { kind: "collection", target_id: collectionId, pin: "" }).ok, true);

  const list = access.for(USER_A).listAssignments(tok.value.id);
  assert.equal(list.ok, true);
  assert.equal(list.value.find((a) => a.kind === "category")?.target_name, "engineering");
  assert.equal(list.value.find((a) => a.kind === "collection")?.target_name, "starter-pack");
  assert.equal(list.value.find((a) => a.kind === "skill")?.target_name, "test-skill");
  assert.equal(list.value.find((a) => a.kind === "collection")?.pin, "latest");

  // Group assignments are admin-only
  assert.equal(access.for(USER_A).listGroupAssignments().ok, false);
  assert.equal(access.for(USER_A).setGroupAssignment({ group_name: "ops", kind: "skill", target_id: skillId }).ok, false);
  assert.equal(access.for(USER_A).deleteGroupAssignment(1).ok, false);

  assert.equal(access.for(ADMIN).setGroupAssignment({ group_name: "ops", kind: "category", target_id: categoryId, pin: "1.0.0" }).ok, true);
  assert.equal(access.for(ADMIN).setGroupAssignment({ group_name: "ops", kind: "collection", target_id: collectionId }).ok, true);
  assert.equal(access.for(ADMIN).setGroupAssignment({ group_name: "ops", kind: "skill", target_id: skillId, pin: "major:1" }).ok, true);

  const gList = access.for(ADMIN).listGroupAssignments();
  assert.equal(gList.ok, true);
  assert.equal(gList.value.find((g) => g.kind === "category")?.target_name, "engineering");
  assert.equal(gList.value.find((g) => g.kind === "category")?.pin, "exact:1.0.0");
  assert.equal(gList.value.find((g) => g.kind === "collection")?.target_name, "starter-pack");
  assert.equal(gList.value.find((g) => g.kind === "skill")?.target_name, "test-skill");
});
