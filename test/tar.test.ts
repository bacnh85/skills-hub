import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as tar from "tar";
import { tarBuffer } from "../src/tar.ts";

async function extractTar(buf: Buffer): Promise<Map<string, Buffer>> {
  const dir = mkdtempSync(join(tmpdir(), "tar-test-"));
  try {
    mkdirSync(dir, { recursive: true });
    await pipeline(Readable.from(buf), tar.x({ cwd: dir }));
    const out = new Map<string, Buffer>();
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.isFile()) out.set(p.slice(dir.length + 1).split("\\").join("/"), readFileSync(p));
      }
    };
    walk(dir);
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("tarBuffer round-trips normal, ustar-split (120B), single-segment PAX (110B), deep PAX (300B), and Unicode paths", async () => {
  const normalPath = "skill/SKILL.md";
  const ustar120 = `skill/${"sub/".repeat(20)}guide-file-name-ok.md`;
  assert.ok(ustar120.length > 100 && ustar120.length < 155, `ustar120 len=${ustar120.length}`);
  const single110 = `skill/${"x".repeat(110)}.md`;
  const deep300 = `skill/${"nested-dir/".repeat(28)}leaf.md`;
  assert.ok(deep300.length > 255, `deep300 len=${deep300.length}`);
  const unicodePath = "skill/references/日本語-guide.md";

  const inputs = [
    { path: normalPath, data: Buffer.from("# Normal\nHello") },
    { path: ustar120, data: Buffer.from("ustar split content") },
    { path: single110, data: Buffer.from("pax long single segment") },
    { path: deep300, data: Buffer.from("pax deep path content") },
    { path: unicodePath, data: Buffer.from("こんにちは世界", "utf8") },
  ];

  const archive = tarBuffer(inputs, { mtime: 1700000000 });
  const extracted = await extractTar(archive);

  assert.equal(extracted.size, inputs.length);
  for (const inp of inputs) {
    assert.ok(extracted.has(inp.path), `missing extracted path: ${inp.path}`);
    assert.deepEqual(extracted.get(inp.path), inp.data, `content mismatch for ${inp.path}`);
  }
});

test("tarBuffer writes valid ustar mode field for 120-byte nested path without overflow", () => {
  const ustar120 = `skill/${"a".repeat(50)}/${"b".repeat(55)}.md`;
  assert.ok(ustar120.length > 100);
  const archive = tarBuffer([{ path: ustar120, data: Buffer.from("ok") }], { mtime: 1700000000 });
  const typeflag = String.fromCharCode(archive[156]);
  assert.equal(typeflag, "0", "should fit in a plain ustar header without PAX");
  assert.equal(archive.subarray(100, 108).toString("ascii"), "0000644\0", "mode field must not be overwritten");
  const magic = archive.subarray(257, 263).toString("ascii");
  assert.equal(magic, "ustar\0");
});

test("tarBuffer is deterministic when given a fixed mtime", () => {
  const files = [
    { path: "skill/SKILL.md", data: Buffer.from("abc") },
    { path: "skill/references/日本語.md", data: Buffer.from("def") },
  ];
  const a = tarBuffer(files, { mtime: 1700000000 });
  const b = tarBuffer(files, { mtime: 1700000000 });
  assert.equal(Buffer.compare(a, b), 0);
});
