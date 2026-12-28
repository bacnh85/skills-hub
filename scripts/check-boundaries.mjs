import { readdirSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const errors = [];

function listFiles(dir, predicate, skipDirs = new Set()) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (skipDirs.has(full)) continue;
      out.push(...listFiles(full, predicate, skipDirs));
    } else if (predicate(full)) {
      out.push(full);
    }
  }
  return out.sort();
}

function rel(file) {
  return relative(root, file).split(sep).join("/");
}

function isCommentLine(line) {
  const trimmed = line.trim();
  return trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
}

function checkLines(file, pattern, message) {
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (isCommentLine(lines[i])) continue;
    if (pattern.test(lines[i])) {
      errors.push(`${rel(file)}:${i + 1}: ${message}`);
    }
  }
}

// 1. Syntax-check browser ESM modules under public/ (excluding public/vendor/).
const publicJs = listFiles(
  join(root, "public"),
  (f) => f.endsWith(".js"),
  new Set([join(root, "public", "vendor")]),
);
for (const file of publicJs) {
  const r = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (r.status !== 0) {
    const detail = (r.stderr || r.stdout || "syntax error").trim().split(/\r?\n/)[0];
    errors.push(`${rel(file)}:1: node --check failed: ${detail}`);
  }
}

// 2. Forbid sibling route imports inside src/routes/.
const routeFiles = listFiles(join(root, "src", "routes"), (f) => f.endsWith(".ts"));
for (const file of routeFiles) {
  checkLines(
    file,
    /\bfrom\s+["']\.\/[^"']+["']/,
    "route modules must not import sibling route modules",
  );
}

// 3. Forbid direct ctx.db access in src/routes/ops.ts.
checkLines(
  join(root, "src", "routes", "ops.ts"),
  /\bctx\.db\b/,
  "ops routes must go through domain services instead of ctx.db",
);

// 4. Forbid direct Catalog SQL queries inside src/ai/.
const aiFiles = listFiles(join(root, "src", "ai"), (f) => f.endsWith(".ts"));
for (const file of aiFiles) {
  checkLines(
    file,
    /\bFROM\s+(?:skills|categories|skill_versions)\b/i,
    "AI modules must read the Catalog through service interfaces, not raw SQL",
  );
}

if (errors.length > 0) {
  for (const err of errors) {
    console.error(err);
  }
  process.exit(1);
}

console.log(
  `check-boundaries: ok (${publicJs.length} public js, ${routeFiles.length} routes, ${aiFiles.length} ai)`,
);
