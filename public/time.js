// Pure browser/Node ESM timestamp formatter for Skills Hub UI.
// Keeps SQLite UTC timestamps intact on the wire and converts only for display.

const FALLBACK_TIME_ZONES = [
  "UTC",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Sao_Paulo",
  "Europe/London",
  "Europe/Paris",
  "Europe/Berlin",
  "Europe/Moscow",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Bangkok",
  "Asia/Ho_Chi_Minh",
  "Asia/Singapore",
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Australia/Sydney",
  "Pacific/Auckland",
];

const MODERN_IANA_ALIASES = {
  "asia/ho_chi_minh": "Asia/Ho_Chi_Minh",
  "asia/kolkata": "Asia/Kolkata",
  "europe/kyiv": "Europe/Kyiv",
  "asia/yangon": "Asia/Yangon",
  "america/nuuk": "America/Nuuk",
  "asia/kathmandu": "Asia/Kathmandu",
  "america/indiana/indianapolis": "America/Indiana/Indianapolis",
  "atlantic/faroe": "Atlantic/Faroe",
  "pacific/kanton": "Pacific/Kanton",
};

const MAX_FORMATTER_CACHE = 32;
const partsFmtCache = new Map();
const offsetFmtCache = new Map();
let canonicalTzMap = null;

function getCanonicalTzMap() {
  if (canonicalTzMap) return canonicalTzMap;
  const map = new Map();
  try {
    if (typeof Intl.supportedValuesOf === "function") {
      for (const z of Intl.supportedValuesOf("timeZone")) {
        map.set(z.toLowerCase(), z);
      }
    }
  } catch {
    // ignore if unsupported
  }
  for (const [k, v] of Object.entries(MODERN_IANA_ALIASES)) {
    map.set(k, v);
  }
  canonicalTzMap = map;
  return map;
}

function getCachedFormatter(cache, tz, factory) {
  let fmt = cache.get(tz);
  if (fmt) return fmt;
  if (cache.size >= MAX_FORMATTER_CACHE) {
    cache.clear();
  }
  fmt = factory(tz);
  cache.set(tz, fmt);
  return fmt;
}

function getPartsFormatter(tz) {
  try {
    return getCachedFormatter(partsFmtCache, tz, (zone) =>
      new Intl.DateTimeFormat("en-CA", {
        timeZone: zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      }),
    );
  } catch {
    return getCachedFormatter(partsFmtCache, "UTC", () =>
      new Intl.DateTimeFormat("en-CA", {
        timeZone: "UTC",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      }),
    );
  }
}

function getOffsetFormatter(tz) {
  return getCachedFormatter(offsetFmtCache, tz, (zone) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      timeZoneName: "shortOffset",
    }),
  );
}

export function normalizeTimeZone(tz, opts) {
  if (typeof tz !== "string") return null;
  let clean = tz.trim();
  if (opts?.allowPosixColon && clean.startsWith(":")) {
    clean = clean.slice(1).trim();
  }
  if (!clean || clean.length > 100) return null;
  let resolved;
  try {
    resolved = new Intl.DateTimeFormat("en-US", { timeZone: clean }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
  if (resolved === "UTC") return "UTC";
  const mapped = getCanonicalTzMap().get(clean.toLowerCase());
  if (mapped) return mapped;
  if (resolved.toLowerCase() === clean.toLowerCase()) return resolved;
  return clean;
}

export function isValidTimeZone(tz) {
  return normalizeTimeZone(tz) !== null;
}

export function browserTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function resolveTimeZone(configuredTz) {
  if (typeof configuredTz === "string") {
    const clean = configuredTz.trim();
    if (clean && clean.toLowerCase() !== "auto") {
      const normalized = normalizeTimeZone(clean);
      if (normalized) return normalized;
    }
  }
  return normalizeTimeZone(browserTimeZone()) ?? "UTC";
}

export function parseUtcTimestamp(value) {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof value !== "string") return null;
  const s = value.trim();
  if (!s) return null;

  let normalized = s;
  // SQLite datetime('now') ("YYYY-MM-DD HH:MM:SS") or timezone-less ISO-8601 ("YYYY-MM-DDTHH:MM:SS")
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(s)) {
    normalized = s.replace(" ", "T") + "Z";
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    normalized = `${s}T00:00:00Z`;
  }
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatTzOffset(configuredTz, date = new Date()) {
  const tz = resolveTimeZone(configuredTz);
  const d = parseUtcTimestamp(date) ?? new Date();
  try {
    const parts = getOffsetFormatter(tz).formatToParts(d);
    const raw = parts.find((p) => p.type === "timeZoneName")?.value;
    if (!raw || /^(?:GMT|UTC)(?:[+-]0{1,2}(?::00)?)?$/.test(raw)) return "UTC";
    return raw.replace(/^GMT/, "UTC");
  } catch {
    return "UTC";
  }
}

export function formatTzLabel(configuredTz, date = new Date()) {
  const resolved = resolveTimeZone(configuredTz);
  if (resolved === "UTC") return "UTC";
  const offset = formatTzOffset(resolved, date);
  return `${resolved} (${offset})`;
}

export function formatTime(value, configuredTz, style = "full") {
  const d = parseUtcTimestamp(value);
  if (!d) return value == null ? "" : String(value);
  const resolved = resolveTimeZone(configuredTz);
  const parts = getPartsFormatter(resolved).formatToParts(d);
  const map = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  const hour = map.hour === "24" ? "00" : map.hour;
  const datePart = `${map.year}-${map.month}-${map.day}`;
  if (style === "date") return datePart;
  if (style === "short") return `${map.month}-${map.day} ${hour}:${map.minute}`;
  if (style === "minute") return `${datePart} ${hour}:${map.minute}`;
  return `${datePart} ${hour}:${map.minute}:${map.second}`;
}

export function formatTimeTooltip(value, configuredTz) {
  const d = parseUtcTimestamp(value);
  if (!d) return value == null ? "" : String(value);
  const localFull = formatTime(d, configuredTz, "full");
  const offset = formatTzOffset(configuredTz, d);
  const utcFull = formatTime(d, "UTC", "full");
  if (offset === "UTC" && localFull === utcFull) {
    return `${utcFull} UTC`;
  }
  return `${localFull} ${offset} (UTC: ${utcFull})`;
}

export function listTimeZones(configuredTz) {
  let zones;
  try {
    zones = typeof Intl.supportedValuesOf === "function"
      ? [...Intl.supportedValuesOf("timeZone")]
      : [...FALLBACK_TIME_ZONES];
  } catch {
    zones = [...FALLBACK_TIME_ZONES];
  }
  const byLower = new Map();
  const addZone = (z) => {
    const norm = normalizeTimeZone(z);
    if (!norm) return;
    const key = norm.toLowerCase();
    if (!byLower.has(key)) byLower.set(key, norm);
  };
  for (const z of zones) addZone(z);
  addZone(browserTimeZone());
  if (typeof configuredTz === "string" && configuredTz.trim().toLowerCase() !== "auto") {
    addZone(configuredTz);
  }
  addZone("UTC");
  return [...byLower.values()].sort((a, b) => a.localeCompare(b));
}
