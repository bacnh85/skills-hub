import { existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const testDir = join(root, "test");
const mode = process.argv[2];

const files = readdirSync(testDir)
  .filter((name) => name.endsWith(".test.ts"))
  .filter((name) => (mode === "unit" ? name !== "e2e.test.ts" : true))
  .sort()
  .map((name) => join("test", name));

if (files.length === 0) {
  console.error("run-tests: no matching test files found");
  process.exit(1);
}

const tsxCli = join(root, "node_modules", "tsx", "dist", "cli.mjs");
const useLocal = existsSync(tsxCli);
const cmd = useLocal ? process.execPath : "tsx";
const args = useLocal ? [tsxCli, "--test", ...files] : ["--test", ...files];

const result = spawnSync(cmd, args, { cwd: root, stdio: "inherit" });
if (result.error) {
  console.error(`run-tests: failed to execute ${cmd}: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
