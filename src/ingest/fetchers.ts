import { mkdtempSync, rmSync, readdirSync, statSync, realpathSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { isIP } from "node:net";
import { lookup } from "node:dns/promises";
import * as tar from "tar";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";

export interface FetchedSource {
  dir: string; // temp dir containing skill folders
  cleanup: () => void;
  kind: string;
  commit?: string;
}

export interface SourceFetcher {
  fetch(parsed: ParsedSource): Promise<FetchedSource>;
}

export interface LiveSourceFetcherDeps {
  allowLocalIngest: boolean;
  githubToken?: string;
  fetch?: typeof globalThis.fetch;
  dnsLookup?: (host: string) => Promise<{ address: string }[]>;
}

export interface ParsedSource {
  kind: "github" | "git" | "direct" | "local";
  owner?: string;
  repo?: string;
  ref?: string;
  subpath?: string;
  url: string;
  canonicalKey: string;
  defaultAuthor: string;
}

function isBadPathSegment(seg: string): boolean {
  return !seg || seg === "." || seg === ".." || seg.includes("\\") || seg.includes("\0");
}

function parseGitHubHttpUrl(raw: string): ParsedSource | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com") return null;
  const parts = u.pathname.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, "");
  if (isBadPathSegment(owner) || isBadPathSegment(repo)) return null;
  if (!/^[a-zA-Z0-9][\w.-]*$/.test(owner) || !/^[a-zA-Z0-9][\w.-]*$/.test(repo)) return null;

  let ref: string | undefined;
  let subpath: string | undefined;
  if (parts.length === 2) {
    // plain repo URL
  } else if (parts[2] === "tree" && parts.length >= 4) {
    let rawRef: string;
    try {
      rawRef = decodeURIComponent(parts[3]);
    } catch {
      return null;
    }
    if (isBadPathSegment(rawRef)) return null;
    ref = rawRef;
    const subParts: string[] = [];
    for (const rawSeg of parts.slice(4)) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(rawSeg);
      } catch {
        return null;
      }
      if (isBadPathSegment(decoded)) return null;
      subParts.push(decoded);
    }
    subpath = subParts.length ? subParts.join("/") : undefined;
  } else {
    return null;
  }

  // Preserve Git ref case because branches/tags can be case-sensitive.
  const canonicalKey = `github:${owner.toLowerCase()}/${repo.toLowerCase()}@${ref ?? ""}${subpath ? ":" + subpath : ""}`;
  return {
    kind: "github",
    owner,
    repo,
    ref,
    subpath,
    url: raw,
    canonicalKey,
    defaultAuthor: owner.toLowerCase(),
  };
}

export function parseSource(url: string): ParsedSource {
  const trimmed = url.trim();
  // shorthand owner/repo (reject leading '.' so ./skills and ../skills stay local)
  const short = trimmed.match(/^([a-zA-Z0-9][\w-]*)\/([a-zA-Z0-9][\w.-]*?)(?:\.git)?\/?$/);
  if (short && !isBadPathSegment(short[1]) && !isBadPathSegment(short[2])) {
    const owner = short[1];
    const repo = short[2];
    return {
      kind: "github",
      owner,
      repo,
      url: trimmed,
      canonicalKey: `github:${owner.toLowerCase()}/${repo.toLowerCase()}@`,
      defaultAuthor: owner.toLowerCase(),
    };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const gh = parseGitHubHttpUrl(trimmed);
    if (gh) return gh;

    let normalizedUrl = trimmed.replace(/\/+$/, "").replace(/\.git$/i, "");
    let host = "";
    let defaultAuthor = "remote";
    try {
      const u = new URL(trimmed);
      host = u.hostname.toLowerCase();
      const seg = u.pathname.split("/").filter(Boolean)[0];
      defaultAuthor = (seg || host.replace(/^www\./, "")).toLowerCase();
      normalizedUrl = `${u.protocol.toLowerCase()}//${host}${u.port ? ":" + u.port : ""}${u.pathname.replace(/\/+$/, "").replace(/\.git$/i, "")}${u.search}`;
    } catch {
      defaultAuthor = "remote";
    }

    if (host === "github.com" || host === "www.github.com" || host === "gitlab.com" || host === "www.gitlab.com" || /\.git(?:$|\?)/i.test(trimmed)) {
      return {
        kind: "git",
        url: trimmed,
        canonicalKey: `git:${normalizedUrl}`,
        defaultAuthor: defaultAuthor || "git",
      };
    }
    return {
      kind: "direct",
      url: trimmed,
      canonicalKey: `direct:${normalizedUrl}`,
      defaultAuthor: host.replace(/^www\./, "") || "remote",
    };
  }
  const abs = resolve(trimmed);
  return {
    kind: "local",
    url: trimmed,
    canonicalKey: `local:${abs}`,
    defaultAuthor: basename(abs).toLowerCase(),
  };
}

export function buildUpstreamUrl(parsed: ParsedSource, repoRelPath: string, commit?: string): string | undefined {
  if (parsed.kind === "github") {
    const ref = encodeURIComponent(parsed.ref || commit || "HEAD");
    const cleaned = repoRelPath.replace(/^\/+|\/+$/g, "");
    const encodedPath = cleaned && cleaned !== "." ? "/" + cleaned.split("/").map(encodeURIComponent).join("/") : "";
    return `https://github.com/${parsed.owner}/${parsed.repo}/tree/${ref}${encodedPath}`;
  }
  if (parsed.kind === "git" || parsed.kind === "direct") {
    return parsed.url;
  }
  return undefined;
}

export function createLiveSourceFetcher(deps: LiveSourceFetcherDeps): SourceFetcher {
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const dnsLookup = deps.dnsLookup ?? ((host: string) => lookup(host, { all: true }));

  return {
    async fetch(parsed: ParsedSource): Promise<FetchedSource> {
      const dir = mkdtempSync(join(tmpdir(), "skills-ingest-"));
      const cleanup = () => rmSync(dir, { recursive: true, force: true });
      try {
        if (parsed.kind === "github") {
          if (!parsed.owner || !parsed.repo || isBadPathSegment(parsed.owner) || isBadPathSegment(parsed.repo)) {
            throw new Error("invalid GitHub repository identifier");
          }
          const ref = parsed.ref || "HEAD";
          if (isBadPathSegment(ref)) throw new Error(`invalid GitHub ref '${ref}'`);
          const res = await fetchFn(
            `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/tarball/${encodeURIComponent(ref)}`,
            {
              headers: deps.githubToken ? { Authorization: `Bearer ${deps.githubToken}` } : {},
              redirect: "follow",
            },
          );
          if (!res.ok) throw new Error(`github tarball fetch failed: ${res.status} ${res.statusText}`);
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > 100 * 1024 * 1024) throw new Error("repo archive over 100 MiB");
          await pipeline(Readable.from(buf), tar.x({ cwd: dir }));
          // tarball extracts to <owner>-<repo>-<sha>/ — capture commit SHA before flattening
          let commit: string | undefined;
          const topEntries = readdirSync(dir);
          if (topEntries.length === 1) {
            const m = topEntries[0].match(/-([0-9a-f]{7,40})$/i);
            if (m) commit = m[1];
          }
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
            // Verify symlink targets cannot escape the extracted repo root.
            const realRoot = realpathSync(root);
            const realSub = realpathSync(sub);
            if (realSub !== realRoot && !realSub.startsWith(realRoot + sep)) {
              throw new Error(`subpath '${parsed.subpath}' escapes repository root`);
            }
            return { dir: realSub, cleanup, kind: "github", commit };
          }
          return { dir: root, cleanup, kind: "github", commit };
        }
        if (parsed.kind === "git") {
          await assertSafeRemoteUrl(parsed.url, dnsLookup);
          const { simpleGit } = await import("simple-git");
          const git = simpleGit();
          await git.clone(parsed.url, dir, ["--depth", "1", "--single-branch"]);
          let commit: string | undefined;
          try {
            commit = (await simpleGit(dir).revparse(["HEAD"])).trim() || undefined;
          } catch {
            commit = undefined;
          }
          return { dir, cleanup, kind: "git", commit };
        }
        if (parsed.kind === "direct") {
          const res = await safeFetchWithRedirects(parsed.url, 5, fetchFn, dnsLookup);
          if (!res.ok) throw new Error(`direct fetch failed: ${res.status}`);
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > 10 * 1024 * 1024) throw new Error("download over 10 MiB cap");
          if (parsed.url.toLowerCase().endsWith(".zip")) {
            throw new Error("zip ingest is not enabled: use a .tgz URL or a git URL");
          }
          if (/\.t(ar\.)?gz$|\.tgz$/i.test(parsed.url)) {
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
        if (!deps.allowLocalIngest) {
          throw new Error("local path import is disabled (set ALLOW_LOCAL_INGEST=true to enable)");
        }
        const { statSync: stat2, cpSync } = await import("node:fs");
        if (!stat2(parsed.url).isDirectory()) throw new Error(`local path '${parsed.url}' is not a directory`);
        let commit: string | undefined;
        if (existsSync(join(parsed.url, ".git"))) {
          try {
            const { simpleGit } = await import("simple-git");
            commit = (await simpleGit(parsed.url).revparse(["HEAD"])).trim() || undefined;
          } catch {
            commit = undefined;
          }
        }
        cpSync(parsed.url, dir, { recursive: true });
        return { dir, cleanup, kind: "local", commit };
      } catch (e) {
        cleanup();
        throw e;
      }
    },
  };
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a >= 224) return true; // multicast / reserved
  return false;
}

export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.toLowerCase();
  const v = isIP(ip);
  if (v === 4) return isBlockedIpv4(ip);
  if (v === 6) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("fe80:") || ip.startsWith("fc") || ip.startsWith("fd")) return true;
    if (ip.startsWith("::ffff:")) {
      const mapped = ip.slice(7);
      if (isIP(mapped) === 4) return isBlockedIpv4(mapped);
      return true;
    }
    return false;
  }
  return false;
}

// Block loopback, private, link-local, and cloud metadata endpoints to prevent SSRF.
async function assertSafeRemoteUrl(
  raw: string,
  dnsLookup: (host: string) => Promise<{ address: string }[]>,
): Promise<void> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`invalid URL '${raw}'`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`unsupported URL scheme '${u.protocol}'`);
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "metadata.google.internal" ||
    host === "metadata.goog"
  ) {
    throw new Error(`blocked remote host '${host}'`);
  }
  if (isIP(host)) {
    if (isBlockedIp(host)) throw new Error(`blocked private/metadata IP '${host}'`);
    return;
  }
  let records: { address: string }[];
  try {
    records = await dnsLookup(host);
  } catch {
    throw new Error(`could not resolve host '${host}'`);
  }
  for (const r of records) {
    if (isBlockedIp(r.address)) {
      throw new Error(`blocked private/metadata IP resolved for '${host}'`);
    }
  }
}

async function safeFetchWithRedirects(
  url: string,
  maxHops: number,
  fetchFn: typeof globalThis.fetch,
  dnsLookup: (host: string) => Promise<{ address: string }[]>,
): Promise<Response> {
  let current = url;
  for (let i = 0; i <= maxHops; i++) {
    await assertSafeRemoteUrl(current, dnsLookup);
    const res = await fetchFn(current, { redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) throw new Error(`redirect response ${res.status} missing Location header`);
      current = new URL(loc, current).toString();
      continue;
    }
    return res;
  }
  throw new Error("too many redirects");
}

// if the extraction produced a single top-level dir, return path into it
function flatten(dir: string): string {
  const entries = readdirSync(dir);
  if (entries.length === 1 && statSync(join(dir, entries[0])).isDirectory()) {
    return join(dir, entries[0]);
  }
  return dir;
}
