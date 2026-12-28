import { test } from "node:test";
import assert from "node:assert/strict";
import { posix } from "node:path";
import { createHub } from "../src/hub.ts";
// @ts-expect-error -- plain browser ESM module without .d.ts
import { dirOf } from "../public/ui/core.js";
// @ts-expect-error -- plain browser ESM module without .d.ts
import {
  bumpPatch,
  clearDraft,
  diffLines,
  draftFilesChanged,
  draftKey,
  loadDraft,
  modeForPath,
  saveDraft,
} from "../public/ui/editor.js";

function extractRelativeImports(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/^\s*import\s+(?:[\s\S]*?\s+from\s+)?["'](\.\.?\/[^"']+)["']/gm)) {
    out.push(m[1]);
  }
  return out;
}

test("browser ESM module graph serves cleanly with zero broken imports or cycles", async () => {
  const hub = await createHub({ dbPath: ":memory:", env: { ADMIN_TOKEN: "sk_ui" } });
  try {
    const htmlRes = await hub.app.inject({ method: "GET", url: "/ui/index.html" });
    assert.equal(htmlRes.statusCode, 200);
    assert.match(htmlRes.body, /<script type="module" src="\.\/app\.js"><\/script>/);

    const visited = new Set<string>();
    const activeStack = new Set<string>();

    const walk = async (urlPath: string) => {
      if (activeStack.has(urlPath)) {
        assert.fail(`circular browser ESM import detected involving ${urlPath}`);
      }
      if (visited.has(urlPath)) return;
      activeStack.add(urlPath);

      const res = await hub.app.inject({ method: "GET", url: urlPath });
      assert.equal(res.statusCode, 200, `expected 200 for ${urlPath}, got ${res.statusCode}`);
      assert.match(String(res.headers["content-type"] ?? ""), /javascript/i, `expected javascript content-type for ${urlPath}`);

      const deps = extractRelativeImports(res.body);
      for (const spec of deps) {
        const resolved = posix.normalize(posix.join(posix.dirname(urlPath), spec));
        await walk(resolved);
      }

      activeStack.delete(urlPath);
      visited.add(urlPath);
    };

    await walk("/ui/app.js");

    for (const expected of [
      "/ui/app.js",
      "/ui/time.js",
      "/ui/markdown.js",
      "/ui/ui/core.js",
      "/ui/ui/editor.js",
      "/ui/ui/catalog.js",
      "/ui/ui/access.js",
      "/ui/ui/sources.js",
      "/ui/ui/ai-desk.js",
      "/ui/ui/admin.js",
    ]) {
      assert.ok(visited.has(expected), `expected ${expected} to be in the browser ESM graph`);
    }
  } finally {
    await hub.close();
  }
});

test("pure UI helpers work in Node with zero top-level DOM side effects", () => {
  assert.equal(dirOf("references/api/guide.md"), "references/api");
  assert.equal(dirOf("SKILL.md"), "");
  assert.equal(dirOf(""), "");

  assert.equal(bumpPatch("1.2.3"), "1.2.4");
  assert.equal(bumpPatch("0.1.0"), "0.1.1");
  assert.equal(bumpPatch("invalid"), "0.0.1");

  assert.equal(modeForPath("SKILL.md"), "yaml-frontmatter");
  assert.equal(modeForPath("docs/guide.md"), "yaml-frontmatter");
  assert.equal(modeForPath("script.py"), "python");
  assert.equal(modeForPath("run.sh"), "shell");
  assert.equal(modeForPath("data.json"), "application/json");
  assert.equal(modeForPath("plain.txt"), "text/plain");

  assert.deepEqual(diffLines("a\nb\nc", "a\nx\nc"), [
    { t: " ", s: "a" },
    { t: "-", s: "b" },
    { t: "+", s: "x" },
    { t: " ", s: "c" },
  ]);
});

test("draft helpers round-trip against localStorage and ignore stale or corrupt entries", () => {
  const store = new Map<string, string>();
  const prev = (globalThis as any).localStorage;
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  try {
    assert.equal(draftKey("pdf-report"), "sp_draft_pdf-report");
    assert.equal(loadDraft("pdf-report", 10), null);

    saveDraft("pdf-report", 10, "# Draft", [
      { path: "SKILL.md", status: "modified", orig: "# Old", content: "# Draft" },
      { path: "ref.md", status: "unchanged", orig: "same", content: "same" },
    ], { semver: "1.0.1" });

    const loaded = loadDraft("pdf-report", 10);
    assert.ok(loaded);
    assert.equal(loaded.semver, "1.0.1");
    assert.equal(draftFilesChanged(loaded), 1);

    // Mismatched base version is ignored
    assert.equal(loadDraft("pdf-report", 99), null);

    // Corrupt JSON is ignored safely
    store.set(draftKey("broken"), "{not-json");
    assert.equal(loadDraft("broken", 1), null);

    clearDraft("pdf-report");
    assert.equal(loadDraft("pdf-report", 10), null);
  } finally {
    if (prev === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = prev;
  }
});
