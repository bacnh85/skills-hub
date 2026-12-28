import * as semver from "semver";

export type ParsedPin =
  | { kind: "latest" }
  | { kind: "major"; major: number }
  | { kind: "exact"; semver: string };

export type PinParseResult =
  | { ok: true; pin: ParsedPin; canonical: string }
  | { ok: false; error: string };

export const PIN_FORMAT_ERROR = "pin must be latest | major:N | exact:X.Y.Z | X.Y.Z";

const STRICT_SEMVER_RE = /^\d+\.\d+\.\d+/;

export function parsePin(raw: string | null | undefined): PinParseResult {
  const s = String(raw ?? "").trim();
  if (s === "" || s === "latest") {
    return { ok: true, pin: { kind: "latest" }, canonical: "latest" };
  }
  if (s.startsWith("major:")) {
    const rest = s.slice(6);
    if (!/^\d+$/.test(rest)) {
      return { ok: false, error: PIN_FORMAT_ERROR };
    }
    const major = Number(rest);
    if (!Number.isSafeInteger(major)) {
      return { ok: false, error: PIN_FORMAT_ERROR };
    }
    return { ok: true, pin: { kind: "major", major }, canonical: `major:${major}` };
  }
  if (s.startsWith("exact:")) {
    const rest = s.slice(6);
    if (!STRICT_SEMVER_RE.test(rest) || !semver.parse(rest)) {
      return { ok: false, error: PIN_FORMAT_ERROR };
    }
    return { ok: true, pin: { kind: "exact", semver: rest }, canonical: `exact:${rest}` };
  }
  if (STRICT_SEMVER_RE.test(s) && semver.parse(s)) {
    return { ok: true, pin: { kind: "exact", semver: s }, canonical: `exact:${s}` };
  }
  return { ok: false, error: PIN_FORMAT_ERROR };
}

export function isVersionAllowedByPin(pin: string, requestedSemver: string): boolean {
  const parsed = parsePin(pin);
  if (!parsed.ok) return false;
  if (parsed.pin.kind === "latest") return true;
  if (parsed.pin.kind === "major") {
    const v = semver.parse(requestedSemver);
    return Boolean(v && v.major === parsed.pin.major);
  }
  return requestedSemver === parsed.pin.semver;
}
