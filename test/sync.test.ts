import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openDatabase } from "../src/db.ts";
import { createCatalog } from "../src/skills/catalog.ts";
import { createHub } from "../src/hub.ts";
import {
  parseSource,
  buildUpstreamUrl,
  isBlockedIp,
  createLiveSourceFetcher,
  type SourceFetcher,
} from "../src/ingest/fetchers.ts";
import { createUpstreamSync, planSkillSync } from "../src/ingest/sync.ts";
import type { FoundSkill } from "../src/ingest/scanner.ts";
import type { AdminInfo, UserInfo, TokenInfo } from "../src/auth.ts";

const ADMIN: AdminInfo = { kind: "admin", id: 1, name: "admin", role: "admin", via: "token" };
const EDITOR: UserInfo = {
  kind: "user",
  id: 10,
  email: "ed@example.com",
  display_name: "Editor",
  role: "editor",
  groups: [],
  has_password: true,
  via: "session",
};
const VIEWER: UserInfo = {
  kind: "user",
  id: 11,
  email: "vi@example.com",
  display_name: "Viewer",
  role: "viewer",
  groups: [],
  has_password: true,
  via: "session",
};
const TOKEN: TokenInfo = {
  kind: "token",
  id: 20,
  name: "ci",
  scopes: ["skills:read", "skills:write"],
  owner_user_id: null,
  via: "token",
};

function createFixtureFetcher(
  repos: Record<string, { commit?: string; files: Record<string, string> } | Error>,
): SourceFetcher {
  return {
    async fetch(parsed) {
      const entry = repos[parsed.canonicalKey];
      if (!entry) throw new Error(`missing fixture for ${parsed.canonicalKey}`);
      if (entry instanceof Error) throw entry;
      const dir = mkdtempSync(join(tmpdir(), "sync-fixture-"));
      for (const [rel, content] of Object.entries(entry.files)) {
        const full = join(dir, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, "utf8");
      }
      return {
        dir,
        kind: parsed.kind,
        commit: entry.commit,
        cleanup: () => rmSync(dir, { recursive: true, force: true }),
      };
    },
  };
}

const GOOD_SKILL_MD = (name: string, extra = "") =>
  `---\nname: ${name}\ndescription: Helpful skill for ${name}. Use when testing upstream sync workflows.\n---\n# ${name}\n\nFollow steps carefully.${extra}\n`;

// ---------- 1. Pure URL parsing & SSRF guards ----------

test("parseSource and buildUpstreamUrl handle GitHub, git, direct, local, and traversal", () => {
  const ghShort = parseSource("Acme/My-Skills");
  assert.equal(ghShort.kind, "github");
  assert.equal(ghShort.canonicalKey, "github:acme/my-skills@");
  assert.equal(
    buildUpstreamUrl(ghShort, "skills/review", "abc1234"),
    "https://github.com/Acme/My-Skills/tree/abc1234/skills/review",
  );

  const ghTree = parseSource("https://github.com/Acme/Repo/tree/Main/skills/ops");
  assert.equal(ghTree.kind, "github");
  assert.equal(ghTree.ref, "Main");
  assert.equal(ghTree.subpath, "skills/ops");
  assert.equal(ghTree.canonicalKey, "github:acme/repo@Main:skills/ops");

  const ghTraversal = parseSource("https://github.com/Acme/Repo/tree/main/a%5Cb");
  assert.equal(ghTraversal.kind, "git"); // encoded backslash segment rejected by GitHub parser

  const gitUrl = parseSource("https://gitlab.com/team/skills.git");
  assert.equal(gitUrl.kind, "git");
  assert.equal(gitUrl.canonicalKey, "git:https://gitlab.com/team/skills");

  const direct = parseSource("https://example.com/bundle.tgz");
  assert.equal(direct.kind, "direct");

  const local = parseSource("./skills");
  assert.equal(local.kind, "local");
  assert.equal(buildUpstreamUrl(local, "foo"), undefined);
});

test("isBlockedIp blocks loopback, private, CGNAT, metadata, and IPv6-mapped ranges", () => {
  for (const blocked of [
    "127.0.0.1",
    "10.0.0.5",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.1",
    "100.64.0.1",
    "169.254.169.254",
    "224.0.0.1",
    "::1",
    "fe80::1",
    "fc00::1",
    "fd12::1",
    "::ffff:127.0.0.1",
  ]) {
    assert.equal(isBlockedIp(blocked), true, `expected ${blocked} to be blocked`);
  }
  for (const allowed of ["1.1.1.1", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111"]) {
    assert.equal(isBlockedIp(allowed), false, `expected ${allowed} to be allowed`);
  }
});

test("createLiveSourceFetcher blocks SSRF redirects via dnsLookup, rejects .zip, and gates local paths", async () => {
  const ssrfFetcher = createLiveSourceFetcher({
    allowLocalIngest: false,
    dnsLookup: async (host) =>
      host === "evil.example" ? [{ address: "169.254.169.254" }] : [{ address: "93.184.216.34" }],
    fetch: async () =>
      new Response(null, { status: 302, headers: { location: "http://evil.example/latest/meta-data" } }),
  });

  await assert.rejects(
    () => ssrfFetcher.fetch(parseSource("https://public.example/skill.md")),
    /blocked private\/metadata IP/,
  );

  const zipFetcher = createLiveSourceFetcher({
    allowLocalIngest: false,
    dnsLookup: async () => [{ address: "93.184.216.34" }],
    fetch: async () => new Response(Buffer.from("PK\x03\x04"), { status: 200 }),
  });
  await assert.rejects(
    () => zipFetcher.fetch(parseSource("https://public.example/skills.zip")),
    /zip ingest is not enabled/,
  );

  await assert.rejects(
    () => ssrfFetcher.fetch(parseSource("./local-skills")),
    /local path import is disabled/,
  );
});

// ---------- 2. Pure planner parity ----------

test("planSkillSync handles all dispositions and preserves renamed skill names", () => {
  const parsed = parseSource("acme/skills");
  const computeHash = (fm: Record<string, unknown>, body: string) => JSON.stringify({ fm, body });
  const baseFound: FoundSkill = {
    name: "new-name",
    dir: "/tmp/x",
    relPath: "skills/ops/triage",
    categorySegments: ["ops"],
    frontmatter: {
      name: "new-name",
      description: "Triages incidents quickly. Use when responding to alerts.",
    },
    body: "# Triage\n\nCheck logs.",
    files: [],
    security_flags: [],
    notes: [],
  };

  // Rename preservation: existing name "old-name" wins over upstream "new-name"
  const renamedPlan = planSkillSync({
    found: baseFound,
    parsed,
    sourceId: 1,
    author: "acme",
    namePrefix: "",
    requireApproval: false,
    existing: {
      id: 7,
      name: "old-name",
      source: "ingest",
      source_id: 1,
      category_id: null,
      current_version_id: 1,
      upstream_content_hash: computeHash({ ...baseFound.frontmatter, name: "old-name" }, baseFound.body),
      upstream_category: "acme/ops",
      category_overridden: 0,
      latest_semver: "1.0.0",
      latest_hash: computeHash({ ...baseFound.frontmatter, name: "old-name" }, baseFound.body),
      current_hash: computeHash({ ...baseFound.frontmatter, name: "old-name" }, baseFound.body),
      existing_semvers: ["1.0.0"],
      other_source_label: "acme",
    },
    computeHash,
  });
  assert.equal(renamedPlan.effectiveName, "old-name");
  assert.equal(renamedPlan.disposition.kind, "unchanged");

  // Update with local modification forces needsReview=true
  const modPlan = planSkillSync({
    found: { ...baseFound, body: "# Triage\n\nUpstream change." },
    parsed,
    sourceId: 1,
    author: "acme",
    namePrefix: "",
    requireApproval: false,
    existing: {
      id: 7,
      name: "old-name",
      source: "ingest",
      source_id: 1,
      category_id: null,
      current_version_id: 1,
      upstream_content_hash: "upstream-orig",
      upstream_category: "acme/ops",
      category_overridden: 0,
      latest_semver: "1.0.0",
      latest_hash: "upstream-orig",
      current_hash: "locally-edited",
      existing_semvers: ["1.0.0"],
      other_source_label: "acme",
    },
    computeHash,
  });
  assert.equal(modPlan.disposition.kind, "update");
  if (modPlan.disposition.kind === "update") {
    assert.equal(modPlan.disposition.localModified, true);
    assert.equal(modPlan.disposition.needsReview, true);
    assert.equal(modPlan.disposition.nextSemver, "1.0.1");
  }

  // Update to an existing tracked skill that fails lint returns lint conflict (aligns preview & sync)
  const badUpdatePlan = planSkillSync({
    found: { ...baseFound, body: "   " },
    parsed,
    sourceId: 1,
    author: "acme",
    namePrefix: "",
    requireApproval: false,
    existing: {
      id: 7,
      name: "old-name",
      source: "ingest",
      source_id: 1,
      category_id: null,
      current_version_id: 1,
      upstream_content_hash: "upstream-orig",
      upstream_category: "acme/ops",
      category_overridden: 0,
      latest_semver: "1.0.0",
      latest_hash: "upstream-orig",
      current_hash: "upstream-orig",
      existing_semvers: ["1.0.0"],
      other_source_label: "acme",
    },
    computeHash,
  });
  assert.equal(badUpdatePlan.disposition.kind, "conflict");
  if (badUpdatePlan.disposition.kind === "conflict") {
    assert.equal(badUpdatePlan.disposition.conflictKind, "lint");
  }

  // Parse error
  const parseErrPlan = planSkillSync({
    found: { ...baseFound, parse_error: "bad yaml" },
    parsed,
    sourceId: null,
    author: "acme",
    namePrefix: "",
    requireApproval: false,
    existing: null,
    computeHash,
  });
  assert.equal(parseErrPlan.disposition.kind, "parse_error");

  // Lint failure on new skill
  const lintPlan = planSkillSync({
    found: { ...baseFound, body: "" },
    parsed,
    sourceId: null,
    author: "acme",
    namePrefix: "",
    requireApproval: false,
    existing: null,
    computeHash,
  });
  assert.equal(lintPlan.disposition.kind, "conflict");
  if (lintPlan.disposition.kind === "conflict") {
    assert.equal(lintPlan.disposition.conflictKind, "lint");
  }
});

// ---------- 3. Full in-memory Upstream Sync lifecycle + RBAC + scheduler ----------

test("Upstream Sync lifecycle, RBAC, redaction, and due-source scheduling via fixture SourceFetcher", async () => {
  const db = openDatabase(":memory:");
  const auditEvents: string[] = [];
  const catalog = createCatalog({
    db,
    publicSkillAccess: false,
    audit: (_k, _id, action) => auditEvents.push(action),
  });

  const fixtures: Record<string, { commit?: string; files: Record<string, string> } | Error> = {
    "github:acme/skills@": {
      commit: "aaa1111",
      files: {
        "skills/ops/alpha/SKILL.md": GOOD_SKILL_MD("alpha"),
        "skills/ops/beta/SKILL.md": GOOD_SKILL_MD("beta"),
      },
    },
    "github:broken/repo@": new Error("upstream 500"),
  };

  const sync = createUpstreamSync({
    db,
    catalog: catalog.ingest,
    fetcher: createFixtureFetcher(fixtures),
    audit: (_k, _id, action) => auditEvents.push(action),
  });

  // Viewer & token denied
  assert.equal((await sync.for(VIEWER).previewImport({ url: "acme/skills" })).ok, false);
  assert.equal((await sync.for(TOKEN).previewImport({ url: "acme/skills" })).ok, false);

  // Failed fetch on brand-new URL leaves zero orphan Source rows
  const badNew = await sync.for(ADMIN).importFromUrl({ url: "broken/repo" });
  assert.equal(badNew.ok, false);
  if (!badNew.ok) assert.equal(badNew.error.code, "fetch_failed");
  assert.equal((db.prepare("SELECT COUNT(*) n FROM sources").get() as any).n, 0);

  // Preview matches import (selective mode)
  const prev = await sync.for(EDITOR).previewImport({ url: "acme/skills" });
  assert.equal(prev.ok, true);
  if (prev.ok) {
    assert.deepEqual(prev.value.map((i) => i.status), ["new", "new"]);
  }

  const imp = await sync.for(EDITOR).importFromUrl({ url: "acme/skills", skills: ["alpha"], sync_mode: "selected" });
  assert.equal(imp.ok, true);
  const srcId = imp.ok ? imp.value.source.id : 0;

  // Editor cannot overwrite policy on existing Source or set auto_refresh_hours
  const policyDeny = await sync.for(EDITOR).importFromUrl({ url: "acme/skills", require_approval: true });
  assert.equal(policyDeny.ok, false);
  if (!policyDeny.ok && policyDeny.error.code === "forbidden") {
    assert.equal(policyDeny.error.reason, "policy_update");
  }
  const schedDeny = await sync.for(EDITOR).importFromUrl({ url: "acme/skills", auto_refresh_hours: 6 });
  assert.equal(schedDeny.ok, false);
  if (!schedDeny.ok && schedDeny.error.code === "forbidden") {
    assert.equal(schedDeny.error.reason, "auto_refresh");
  }

  // Editor cannot create/update/delete sources or touch local sources
  assert.equal(sync.for(EDITOR).createSource({ url: "foo/bar" }).ok, false);
  const localSrc = sync.for(ADMIN).createSource({ url: "/secret/local/dir" });
  assert.equal(localSrc.ok, true);
  const edList = sync.for(EDITOR).listSources();
  assert.equal(edList.ok, true);
  if (edList.ok) {
    const redacted = edList.value.find((s) => s.kind === "local");
    assert.equal(redacted?.url, "(local source — admin only)");
  }
  assert.equal((await sync.for(EDITOR).checkSourceUpdates(localSrc.ok ? localSrc.value.id : 0)).ok, false);

  // Full sync of selected-mode Source skips untracked 'beta' and handles upstream removal of 'alpha'
  fixtures["github:acme/skills@"] = {
    commit: "bbb2222",
    files: { "skills/ops/beta/SKILL.md": GOOD_SKILL_MD("beta") },
  };
  const check = await sync.for(EDITOR).checkSourceUpdates(srcId);
  assert.equal(check.ok, true);
  if (check.ok) {
    assert.equal(check.value.removed.length, 1);
    assert.equal(check.value.removed[0].name, "alpha");
  }
  const fullSync = await sync.for(EDITOR).syncSource(srcId);
  assert.equal(fullSync.ok, true);
  if (fullSync.ok) {
    assert.equal(fullSync.value.removed.length, 1);
    assert.equal(catalog.for(ADMIN).getSkill("beta").ok, false); // not imported in selected mode
  }

  // Scheduler isolates failures across due Sources and records error status
  const brokenSrc = sync.for(ADMIN).createSource({ url: "broken/repo", auto_refresh_hours: 1 });
  assert.equal(brokenSrc.ok, true);
  db.prepare("UPDATE sources SET auto_refresh_hours = 1, last_run_at = datetime('now', '-2 hours') WHERE id IN (?, ?)").run(
    srcId,
    brokenSrc.ok ? brokenSrc.value.id : 0,
  );
  const due = await sync.system().syncDueSources();
  assert.equal(due.attempted, 2);
  assert.equal(due.succeeded, 1);
  assert.equal(due.failed, 1);
  const brokenRow = db.prepare("SELECT last_status FROM sources WHERE id = ?").get(brokenSrc.ok ? brokenSrc.value.id : 0) as any;
  assert.match(brokenRow.last_status, /^error: upstream 500/);

  // Enabled source count
  assert.equal(sync.system().enabledSourceCount(), 3);
  db.close();
});

test("createHub accepts injected sourceFetcher adapter for offline HTTP route tests", async () => {
  const hub = await createHub({
    dbPath: ":memory:",
    env: { ADMIN_TOKEN: "sk_sync_hub" },
    sourceFetcher: createFixtureFetcher({
      "github:offline/demo@": {
        commit: "deadbeef",
        files: {
          "skills/hello/SKILL.md": GOOD_SKILL_MD("hello"),
        },
      },
    }),
  });
  try {
    const headers = { authorization: "Bearer sk_sync_hub", "content-type": "application/json" };
    const prev = await hub.app.inject({
      method: "POST",
      url: "/api/import/preview",
      headers,
      payload: { url: "offline/demo" },
    });
    assert.equal(prev.statusCode, 200);
    assert.equal(prev.json()[0].status, "new");

    const run = await hub.app.inject({
      method: "POST",
      url: "/api/import/run",
      headers,
      payload: { url: "offline/demo" },
    });
    assert.equal(run.statusCode, 200);
    assert.equal(run.json().items[0].action, "created");
  } finally {
    await hub.close();
  }
});
