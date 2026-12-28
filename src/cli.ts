#!/usr/bin/env node
// skills-hub CLI — thin executable shell over src/cli/core.ts.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import {
  authStorePath,
  createHttpHubTransport,
  getSyncStatus,
  loadAuthStore,
  loadLock,
  loadManifest,
  normalizeHub,
  pathsFor,
  pushSkills,
  resolveToken,
  saveAuthStore,
  syncSkills,
  type HubTransport,
} from "./cli/core.ts";

function fail(msg: string): never {
  console.error(`skills-hub: ${msg}`);
  process.exit(1);
}

function requireTransport(hubUrl: string): { token: string; transport: HubTransport } {
  const token = resolveToken({ hubUrl, envToken: process.env.HUB_TOKEN });
  if (!token) fail("no token: run 'skills-hub login' or set HUB_TOKEN (create one on the hub's Tokens page)");
  return { token, transport: createHttpHubTransport({ hubUrl, token }) };
}

function openBrowser(url: string) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = execFile(cmd, args, () => {});
    child.unref?.();
  } catch {
    // non-fatal: URL is always printed to stdout
  }
}

async function cmdLogin(hubUrl: string, tokenName: string, wantWrite: boolean): Promise<void> {
  const state = randomBytes(16).toString("hex");
  const hub = normalizeHub(hubUrl);
  await new Promise<void>((resolveLogin, rejectLogin) => {
    const srv = createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname !== "/callback") {
        res.writeHead(404).end("not found");
        return;
      }
      const gotState = u.searchParams.get("state") ?? "";
      const token = u.searchParams.get("token") ?? "";
      const email = u.searchParams.get("email") ?? undefined;
      if (gotState !== state || !token) {
        res.writeHead(400, { "content-type": "text/plain" }).end("Invalid callback state or missing token.");
        return;
      }
      const store = loadAuthStore();
      store[hub] = { token, email, saved_at: new Date().toISOString() };
      saveAuthStore(store);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><body style='font-family:system-ui;padding:40px;background:#f5f2ec;color:#1f2b26'><h2>Authenticated</h2><p>You can close this tab and return to the terminal.</p></body></html>");
      console.log(`Logged in to ${hub}${email ? ` as ${email}` : ""}. Token saved to ${authStorePath()}.`);
      clearTimeout(timeout);
      srv.close(() => resolveLogin());
    });
    const timeout = setTimeout(() => {
      srv.close();
      rejectLogin(new Error("login timed out after 3 minutes"));
    }, 180_000);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        clearTimeout(timeout);
        rejectLogin(new Error("failed to bind loopback callback port"));
        return;
      }
      const startUrl = `${hub}/auth/cli/start?port=${addr.port}&state=${encodeURIComponent(state)}&name=${encodeURIComponent(tokenName)}&write=${wantWrite ? "1" : "0"}`;
      console.log(`Opening browser to authenticate with ${hub}…`);
      console.log(`If it does not open automatically, visit:\n  ${startUrl}`);
      openBrowser(startUrl);
    });
  });
}

function cmdLogout(hubUrl: string) {
  const hub = normalizeHub(hubUrl);
  const store = loadAuthStore();
  if (!store[hub]) {
    console.log(`No saved token for ${hub}.`);
    return;
  }
  delete store[hub];
  saveAuthStore(store);
  console.log(`Removed saved token for ${hub}.`);
}

async function cmdWhoami(hubUrl: string) {
  const hub = normalizeHub(hubUrl);
  const { token, transport } = requireTransport(hub);
  const source = process.env.HUB_TOKEN ? "HUB_TOKEN env" : authStorePath();
  const entry = loadAuthStore()[hub];
  const listed = await transport.listSkills();
  console.log(`hub:    ${hub}`);
  console.log(`token:  ${token.slice(0, 8)}… (${source})`);
  if (entry?.email) console.log(`user:   ${entry.email}`);
  console.log(`skills: ${listed.length} visible`);
}

function flagValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--")) return argv[idx + 1];
  const eq = argv.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : undefined;
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const hubFlag = flagValue(argv, "--hub");
  const nameFlag = flagValue(argv, "--name");
  const skipValues = new Set<number>();
  for (let i = 1; i < argv.length; i++) {
    if ((argv[i] === "--hub" || argv[i] === "--name") && argv[i + 1]) skipValues.add(i + 1);
  }
  const rest = argv.slice(1).filter((a, i) => !a.startsWith("--") && !skipValues.has(i + 1));
  const flags = new Set(argv.filter((a) => a.startsWith("--")));
  const p = pathsFor(flags.has("--global"), process.cwd());
  let manifest = null;
  let lock = {};
  try {
    manifest = loadManifest(p.manifest);
    lock = loadLock(p.lock);
  } catch (e: any) {
    fail(e.message);
  }
  const hubUrl = hubFlag ?? process.env.HUB_URL ?? manifest?.hub;
  if (!hubUrl && cmd && cmd !== "help") {
    fail('no hub URL: pass --hub <url>, set HUB_URL, or add {"hub": …} to the manifest');
  }

  switch (cmd) {
    case "login": {
      cmdLogin(hubUrl!, nameFlag ?? "cli", flags.has("--write"))
        .then(() => process.exit(0))
        .catch((e) => fail(e.message));
      break;
    }
    case "logout": {
      cmdLogout(hubUrl!);
      break;
    }
    case "whoami": {
      cmdWhoami(hubUrl!)
        .then(() => process.exit(0))
        .catch((e) => fail(e.message));
      break;
    }
    case "sync": {
      if (!manifest?.skills || !Object.keys(manifest.skills).length) {
        fail(`no skills in manifest ${p.manifest} — add {"skills": {"name": "1.2.0"}}`);
      }
      const { transport } = requireTransport(hubUrl!);
      syncSkills({ paths: p, hubUrl: hubUrl!, manifest, lock, force: flags.has("--force"), transport })
        .then((res) => {
          for (const it of res.items) {
            if (it.outcome === "conflict") {
              console.log(`${it.name}  local changes (lock mismatch), skipped — run 'skills-hub push ${it.name}' or pass --force`);
            } else if (it.outcome === "up_to_date") {
              console.log(`${it.name}  ${it.version} ✓ (up to date)`);
            } else if (it.outcome === "synced") {
              console.log(`${it.name}  ${it.version} ✓`);
            } else if (it.outcome === "error") {
              console.log(`${it.name}  ✗ ${it.error}`);
            }
          }
          process.exit(res.failures ? 1 : 0);
        })
        .catch((e) => fail(e.message));
      break;
    }
    case "push": {
      const { transport } = requireTransport(hubUrl!);
      pushSkills({ paths: p, hubUrl: hubUrl!, names: rest, lock, manifest, transport })
        .then((res) => {
          for (const it of res.items) {
            for (const bin of it.skippedBinaries) {
              console.log(`${it.name}  ! skipped binary ${bin} (hub stores text files only)`);
            }
            if (it.outcome === "unchanged") {
              console.log(`${it.name}  unchanged, skipped`);
            } else if (it.outcome === "pushed") {
              const state = it.status === "approved" ? "published" : "pending approval";
              console.log(`${it.name}  → v${it.version} (${state})`);
            } else {
              console.log(`${it.name}  ✗ ${it.error}`);
            }
          }
          process.exit(res.failures ? 1 : 0);
        })
        .catch((e) => fail(e.message));
      break;
    }
    case "status": {
      const { transport } = requireTransport(hubUrl!);
      getSyncStatus({ paths: p, manifest, lock, transport })
        .then((out) => {
          if (flags.has("--json")) {
            console.log(JSON.stringify(out));
          } else {
            for (const d of out.dirty) console.log(`${d}  local changes unpushed`);
            for (const s of out.stale) console.log(`${s}  update available`);
            for (const s of out.pendingPush) console.log(`${s}  not tracked by hub`);
            for (const o of out.ok) console.log(`${o}  ✓`);
            if (!out.dirty.length && !out.stale.length && !out.pendingPush.length) console.log("clean");
          }
        })
        .catch((e) => fail(e.message));
      break;
    }
    default:
      console.log(`skills-hub — two-way skill sync with a skills-hub registry

usage:
  skills-hub login   [--hub URL] [--name LABEL] [--write]  sign in via browser (SSO or local)
  skills-hub logout  [--hub URL]                           remove saved token
  skills-hub whoami  [--hub URL]                           verify current token
  skills-hub sync    [--global] [--force]                  pull manifest skills into .agents/skills/
  skills-hub push [names…] [--global]                      publish changed skills (client tokens land pending)
  skills-hub status  [--global] [--json]                   drift report, no writes

env: HUB_URL (or manifest "hub"), HUB_TOKEN (optional override for ~/.agents/auth.json)
manifest: ${p.manifest}   lock: ${p.lock}`);
      process.exit(cmd === "help" ? 0 : 1);
  }
}

main();
