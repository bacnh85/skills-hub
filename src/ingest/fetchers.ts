import { mkdtempSync, rmSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import * as tar from "tar";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { extract } from "../zipstub.ts";
import { config } from "../config.ts";

export interface FetchedSource {
  dir: string; // temp dir containing skill folders
  cleanup: () => void;
  kind: string;
}

export interface ParsedSource {
  kind: "github" | "git" | "direct" | "local";
  owner?: string;
  repo?: string;
  ref?: string;
  subpath?: string;
  url: string;
}

export function parseSource(url: string): ParsedSource {
  // shorthand owner/repo
  const short = url.match(/^([\w.-]+)\/([\w.-]+)$/);
  if (short) return { kind: "github", owner: short[1], repo: short[2], url };
  if (url.startsWith("http")) {
    const gh = url.match(/^https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/tree\/([^/]+)((?:\/.*)?))?\/?$/);
    if (gh) return { kind: "github", owner: gh[1], repo: gh[2], ref: gh[3], subpath: (gh[4] ?? "").replace(/^\//, "") || undefined, url };
    if (url.includes("github.com") || url.includes("gitlab.com")) return { kind: "git", url };
    return { kind: "direct", url };
  }
  return { kind: "local", url };
}

export async function fetchSource(parsed: ParsedSource): Promise<FetchedSource> {
  const dir = mkdtempSync(join(tmpdir(), "skills-ingest-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    if (parsed.kind === "github") {
      const ref = parsed.ref || "HEAD";
      const res = await fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}/tarball/${ref}`, {
        headers: process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {},
        redirect: "follow",
      });
      if (!res.ok) throw new Error(`github tarball fetch failed: ${res.status} ${res.statusText}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 100 * 1024 * 1024) throw new Error("repo archive over 100 MiB");
      await pipeline(Readable.from(buf), tar.x({ cwd: dir }));
      // tarball extracts to <repo>-<sha>/ — flatten
      const root = flatten(dir);
      if (parsed.subpath) {
        const sub = resolve(root, parsed.subpath);
        const rootPrefix = resolve(root) + sep;
        if (sub !== resolve(root) && !sub.startsWith(rootPrefix)) {
          throw new Error(`invalid subpath '${parsed.subpath}'`);
        }
        if (!statSync(sub, { throwIfNoEntry: false })?.isDirectory()) {
          throw new Error(`subpath '${parsed.subpath}' not found in repository`);
        }
        return { dir: sub, cleanup, kind: "github" };
      }
      return { dir: root, cleanup, kind: "github" };
    }
    if (parsed.kind === "git") {
      const { simpleGit } = await import("simple-git");
      await simpleGit().clone(parsed.url, dir, ["--depth", "1", "--single-branch"]);
      return { dir, cleanup, kind: "git" };
    }
    if (parsed.kind === "direct") {
      assertSafeRemoteUrl(parsed.url);
      const res = await fetch(parsed.url);
      if (!res.ok) throw new Error(`direct fetch failed: ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 10 * 1024 * 1024) throw new Error("download over 10 MiB cap");
      if (parsed.url.endsWith(".zip")) {
        extract(buf, dir);
        return { dir: flatten(dir), cleanup, kind: "direct" };
      }
      if (/\.t(ar\.)?gz$|\.tgz$/.test(parsed.url)) {
        await pipeline(Readable.from(buf), tar.x({ cwd: dir }));
        return { dir: flatten(dir), cleanup, kind: "direct" };
      }
      // assume single SKILL.md
      const { writeFileSync, mkdirSync } = await import("node:fs");
      mkdirSync(join(dir, "imported"), { recursive: true });
      writeFileSync(join(dir, "imported", "SKILL.md"), buf);
      return { dir, cleanup, kind: "direct" };
    }
    // local
    if (!config.ALLOW_LOCAL_INGEST) {
      throw new Error("local path import is disabled (set ALLOW_LOCAL_INGEST=true to enable)");
    }
    const { statSync: stat2, cpSync } = await import("node:fs");
    if (!stat2(parsed.url).isDirectory()) throw new Error(`local path '${parsed.url}' is not a directory`);
    cpSync(parsed.url, dir, { recursive: true });
    return { dir, cleanup, kind: "local" };
  } catch (e) {
    cleanup();
    throw e;
  }
}

// Block cloud metadata endpoints to prevent SSRF during direct URL import.
function assertSafeRemoteUrl(raw: string) {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`invalid URL '${raw}'`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`unsupported URL scheme '${u.protocol}'`);
  }
  const host = u.hostname.toLowerCase();
  if (
    host === "169.254.169.254" ||
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host.startsWith("169.254.")
  ) {
    throw new Error(`blocked metadata URL host '${host}'`);
  }
}

// if the extraction produced a single top-level dir, return path into it
function flatten(dir: string): string {
  const entries = readdirSync(dir);
  if (entries.length === 1 && statSync(join(dir, entries[0])).isDirectory()) {
    return join(dir, entries[0]);
  }
  return dir;
}
