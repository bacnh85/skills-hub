import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createHub } from "../src/hub.ts";
import { tarBuffer } from "../src/tar.ts";
import {
  createHttpHubTransport,
  getSyncStatus,
  loadLock,
  pathsFor,
  pushSkills,
  syncSkills,
  type HubTransport,
  type PublishSkillInput,
} from "../src/cli/core.ts";

function makeTempProject() {
  const root = mkdtempSync(join(tmpdir(), "cli-core-test-"));
  const paths = pathsFor(false, root);
  mkdirSync(paths.skillsDir, { recursive: true });
  return { root, paths, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("CLI core syncSkills, pushSkills, and getSyncStatus work in-process via fake HubTransport", async () => {
  const { root, paths, cleanup } = makeTempProject();
  try {
    const published: PublishSkillInput[] = [];
    let latestVersion = "1.2.0";

    const transport: HubTransport = {
      async listSkills() {
        return [{ name: "alpha", version: latestVersion }];
      },
      async fetchBundle(name, version) {
        return gzipSync(
          tarBuffer(
            [
              {
                path: `${name}/SKILL.md`,
                data: Buffer.from(
                  `---\nname: ${name}\ndescription: Alpha test skill for CLI sync. Use when testing CLI.\n---\n# Alpha v${version}\n`,
                ),
              },
              { path: `${name}/references/notes.md`, data: Buffer.from("notes v" + version) },
            ],
            { mtime: 1700000000 },
          ),
        );
      },
      async publishSkill(input) {
        published.push(input);
        latestVersion = "1.2.1";
        return { semver: "1.2.1", status: "approved" };
      },
    };

    const manifest = { hub: "https://hub.example", skills: { alpha: "latest" } };
    writeFileSync(paths.manifest, JSON.stringify(manifest, null, 2));

    // 1. Initial sync resolves "latest" pin and writes lock
    const s1 = await syncSkills({ paths, hubUrl: manifest.hub, manifest, lock: {}, force: false, transport });
    assert.equal(s1.failures, 0);
    assert.equal(s1.lockUpdated, true);
    assert.deepEqual(s1.items, [{ name: "alpha", version: "1.2.0", outcome: "synced" }]);
    assert.ok(existsSync(join(paths.skillsDir, "alpha", "SKILL.md")));

    // 2. Second sync is up to date
    const s2 = await syncSkills({ paths, hubUrl: manifest.hub, manifest, lock: loadLock(paths.lock), force: false, transport });
    assert.equal(s2.failures, 0);
    assert.equal(s2.lockUpdated, false);
    assert.deepEqual(s2.items, [{ name: "alpha", version: "1.2.0", outcome: "up_to_date" }]);

    // 3. Local edit + binary file + unmanaged skill + missing description skill
    appendFileSync(join(paths.skillsDir, "alpha", "SKILL.md"), "\nLocal tip.\n");
    writeFileSync(join(paths.skillsDir, "alpha", "bin.dat"), Buffer.from([0x00, 0x01, 0x02]));

    mkdirSync(join(paths.skillsDir, "no-desc"), { recursive: true });
    writeFileSync(join(paths.skillsDir, "no-desc", "SKILL.md"), "---\nname: no-desc\n---\nBody without desc.\n");

    const st = await getSyncStatus({ paths, manifest, lock: loadLock(paths.lock), transport });
    assert.deepEqual(st.dirty, ["alpha"]);
    assert.deepEqual(st.pendingPush, ["no-desc"]);

    // 4. Sync refuses to clobber dirty tree without --force
    const sConflict = await syncSkills({ paths, hubUrl: manifest.hub, manifest, lock: loadLock(paths.lock), force: false, transport });
    assert.equal(sConflict.failures, 1);
    assert.equal(sConflict.items[0].outcome, "conflict");

    // 5. Push skips binary, rejects missing description, updates lock
    const pRes = await pushSkills({ paths, hubUrl: manifest.hub, names: [], lock: loadLock(paths.lock), manifest, transport });
    assert.equal(pRes.failures, 1);
    const alphaRes = pRes.items.find((i) => i.name === "alpha")!;
    assert.equal(alphaRes.outcome, "pushed");
    if (alphaRes.outcome === "pushed") {
      assert.equal(alphaRes.version, "1.2.1");
      assert.equal(alphaRes.status, "approved");
      assert.deepEqual(alphaRes.skippedBinaries, ["bin.dat"]);
    }
    assert.equal(published.length, 1);
    assert.equal(published[0].files.length, 1);
    assert.equal(published[0].files[0].path, "references/notes.md");

    // 6. --force overwrites dirty tree cleanly
    appendFileSync(join(paths.skillsDir, "alpha", "SKILL.md"), "\nOverwrite me.\n");
    const sForce = await syncSkills({ paths, hubUrl: manifest.hub, manifest, lock: loadLock(paths.lock), force: true, transport });
    assert.equal(sForce.failures, 0);
    assert.equal(sForce.items[0].outcome, "synced");
    assert.doesNotMatch(readFileSync(join(paths.skillsDir, "alpha", "SKILL.md"), "utf8"), /Overwrite me/);
  } finally {
    cleanup();
  }
});

test("createHttpHubTransport round-trips against in-process Hub endpoints (/s/index.json & POST /s/:name/versions)", async () => {
  const hub = await createHub({ dbPath: ":memory:", env: { ADMIN_TOKEN: "sk_cli" } });
  const { paths, cleanup } = makeTempProject();

  // In-process fetch adapter backed by hub.app.inject() (zero network sockets)
  const injectFetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET") as any;
    const headers: Record<string, string> = {};
    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k] = v;
      }
    }
    const payload = init?.body ? String(init.body) : undefined;
    const res = await hub.app.inject({
      method,
      url: url.pathname + url.search,
      headers,
      ...(payload !== undefined ? { payload } : {}),
    });
    const outHeaders = new Headers();
    for (const [k, v] of Object.entries(res.headers)) {
      if (v !== undefined) outHeaders.set(k, Array.isArray(v) ? v.join(", ") : String(v));
    }
    return new Response(new Uint8Array(res.rawPayload), { status: res.statusCode, headers: outHeaders });
  };

  try {
    // Seed two skills via admin API
    for (const name of ["assigned-skill", "hidden-skill"]) {
      const r = await hub.app.inject({
        method: "POST",
        url: "/api/skills",
        headers: { authorization: "Bearer sk_cli", "content-type": "application/json" },
        payload: {
          name,
          description: `Skill ${name} for testing HTTP HubTransport. Use when testing CLI.`,
          body: "# Instructions\n\nFollow step 1 and step 2.\n".repeat(6),
          semver: "1.0.0",
          files: [{ path: "references/guide.md", content: `# Guide for ${name}\n` }],
        },
      });
      assert.equal(r.statusCode, 201);
    }

    const assignedId = (
      await hub.app.inject({
        method: "GET",
        url: "/api/skills/assigned-skill",
        headers: { authorization: "Bearer sk_cli" },
      })
    ).json().id;

    // Mint read-only token assigned only to assigned-skill
    const readTokRes = (
      await hub.app.inject({
        method: "POST",
        url: "/api/tokens",
        headers: { authorization: "Bearer sk_cli", "content-type": "application/json" },
        payload: { name: "cli-ro", scopes: ["skills:read"] },
      })
    ).json();
    await hub.app.inject({
      method: "PUT",
      url: `/api/tokens/${readTokRes.id}/assignments`,
      headers: { authorization: "Bearer sk_cli", "content-type": "application/json" },
      payload: { kind: "skill", target_id: assignedId, pin: "latest" },
    });

    // Read-only token sees only assigned-skill on /s/index.json and gets 403 on POST /s/:name/versions
    const roTransport = createHttpHubTransport({
      hubUrl: "http://hub.local",
      token: readTokRes.token,
      fetch: injectFetch,
    });
    const roList = await roTransport.listSkills();
    assert.deepEqual(roList.map((s) => s.name), ["assigned-skill"]);
    await assert.rejects(() => roTransport.fetchBundle("hidden-skill", "1.0.0"), /not assigned/);
    await assert.rejects(
      () =>
        roTransport.publishSkill({
          name: "assigned-skill",
          description: "Attempted write with read-only token. Use when testing RBAC.",
          body_md: "No write allowed.\n".repeat(12),
          files: [],
        }),
      /skills:write|forbidden/i,
    );

    // Mint write token assigned to assigned-skill -> push lands pending
    const writeTokRes = (
      await hub.app.inject({
        method: "POST",
        url: "/api/tokens",
        headers: { authorization: "Bearer sk_cli", "content-type": "application/json" },
        payload: { name: "cli-rw", scopes: ["skills:read", "skills:write"] },
      })
    ).json();
    await hub.app.inject({
      method: "PUT",
      url: `/api/tokens/${writeTokRes.id}/assignments`,
      headers: { authorization: "Bearer sk_cli", "content-type": "application/json" },
      payload: { kind: "skill", target_id: assignedId, pin: "latest" },
    });
    const rwTransport = createHttpHubTransport({
      hubUrl: "http://hub.local",
      token: writeTokRes.token,
      fetch: injectFetch,
    });
    const pendingPush = await rwTransport.publishSkill({
      name: "assigned-skill",
      description: "Updated by client write token. Use when testing pending flow.",
      body_md: "Updated body instructions for pending review.\n".repeat(6),
      files: [],
    });
    assert.equal(pendingPush.semver, "1.0.1");
    assert.equal(pendingPush.status, "pending");

    // POST /s/:name/versions rejects unauthenticated malformed body with 401 (not 400)
    const unauthBad = await hub.app.inject({
      method: "POST",
      url: "/s/assigned-skill/versions",
      headers: { "content-type": "application/json" },
      payload: {},
    });
    assert.equal(unauthBad.statusCode, 401);

    // POST /s/:name/versions is strictly Bearer-only (rejects session cookies)
    const adminSess = await hub.app.inject({
      method: "POST",
      url: "/auth/admin-token",
      headers: { "content-type": "application/json" },
      payload: { token: "sk_cli" },
    });
    assert.equal(adminSess.statusCode, 200);
    const cookieHeader = String(adminSess.headers["set-cookie"] ?? "").split(";")[0];
    const cookiePost = await hub.app.inject({
      method: "POST",
      url: "/s/assigned-skill/versions",
      headers: { cookie: cookieHeader, "content-type": "application/json" },
      payload: {
        description: "Cookie write should be rejected. Use when testing Bearer-only auth.",
        body_md: "Should never succeed.\n".repeat(12),
      },
    });
    assert.equal(cookiePost.statusCode, 401);

    // Admin transport full round-trip: sync -> edit -> push -> status
    const adminTransport = createHttpHubTransport({
      hubUrl: "http://hub.local",
      token: "sk_cli",
      fetch: injectFetch,
    });
    const manifest = { hub: "http://hub.local", skills: { "assigned-skill": "1.0.0" } };
    const syncRes = await syncSkills({ paths, hubUrl: manifest.hub, manifest, lock: {}, force: false, transport: adminTransport });
    assert.equal(syncRes.failures, 0);
    assert.equal(syncRes.items[0].outcome, "synced");

    appendFileSync(join(paths.skillsDir, "assigned-skill", "SKILL.md"), "\nAdmin CLI edit.\n");
    const pushRes = await pushSkills({
      paths,
      hubUrl: manifest.hub,
      names: ["assigned-skill"],
      lock: loadLock(paths.lock),
      manifest,
      transport: adminTransport,
    });
    assert.equal(pushRes.failures, 0);
    const item = pushRes.items[0];
    assert.equal(item.outcome, "pushed");
    if (item.outcome === "pushed") {
      assert.equal(item.status, "approved");
      assert.equal(item.version, "1.0.2");
    }

    const st = await getSyncStatus({ paths, manifest, lock: loadLock(paths.lock), transport: adminTransport });
    assert.deepEqual(st.dirty, []);
    assert.deepEqual(st.ok, ["assigned-skill@1.0.2"]);
  } finally {
    cleanup();
    await hub.close();
  }
});
