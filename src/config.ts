import { z } from "zod";
import type { FastifyRequest } from "fastify";

const boolEnv = (fallback: "true" | "false" = "false") =>
  z
    .string()
    .default(fallback)
    .transform((v) => v === "true" || v === "1");

const Env = z.object({
  PORT: z.coerce.number().default(8787),
  BASE_URL: z.string().default(""),
  PUBLIC_BASE_URL: z.string().default(""),
  TRUST_PROXY: boolEnv("false"),
  TZ: z.string().default(""),
  ALLOW_LOCAL_INGEST: boolEnv("false"),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(24 * 365).default(168),
  LOCAL_AUTH_ENABLED: boolEnv("true"),
  ADMIN_EMAIL: z.string().optional(),
  ADMIN_PASSWORD: z.string().optional(),
  OIDC_ENABLED: boolEnv("false"),
  OIDC_DISPLAY_NAME: z.string().default("Pocket ID"),
  OIDC_ISSUER: z.string().default(""),
  OIDC_CLIENT_ID: z.string().default(""),
  OIDC_CLIENT_SECRET: z.string().default(""),
  OIDC_SCOPES: z.string().default("openid profile email groups"),
  OIDC_ADMIN_GROUPS: z.string().default(""),
  OIDC_EDITOR_GROUPS: z.string().default(""),
  OIDC_DEFAULT_ROLE: z.enum(["admin", "editor", "viewer"]).default("viewer"),
  OIDC_AUTO_PROVISION: boolEnv("true"),
  OIDC_FIRST_USER_ADMIN: boolEnv("true"),
  DB_PATH: z.string().default("./data/portal.db"),
  ADMIN_TOKEN: z.string().optional(),
  AI_BASE_URL: z.string().optional(),
  AI_API_KEY: z.string().optional(),
  AI_MODEL: z.string().optional(),
  AI_THINKING_LEVEL: z.enum(["low", "medium", "high"]).default("medium"),
  GITHUB_TOKEN: z.string().optional(),
  PUBLIC_SKILL_ACCESS: boolEnv("false"),
});

export const config = Env.parse(process.env);

let baseUrl = config.BASE_URL;
export function getBaseUrl(): string {
  return baseUrl;
}
export function setBaseUrl(url: string) {
  baseUrl = url || `http://localhost:${config.PORT}`;
}

// ---- runtime-editable settings (settings table overrides env; no restart) ----
// ponytail: plain kv table, three known keys; a config framework would be bloat
import { db } from "./db.ts";

export function getSetting(key: string): string | undefined {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value;
}

export function setSetting(key: string, value: string | null) {
  if (value === null || value === "") {
    db.prepare("DELETE FROM settings WHERE key = ?").run(key);
  } else {
    db.prepare("INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }
}

export function aiConfig() {
  return {
    base_url: getSetting("ai_base_url") ?? config.AI_BASE_URL,
    api_key: getSetting("ai_api_key") ?? config.AI_API_KEY,
    model: getSetting("ai_model") ?? config.AI_MODEL,
    thinking_level: getSetting("ai_thinking_level") ?? config.AI_THINKING_LEVEL,
  };
}

function parseBoolSetting(key: string, fallback: boolean): boolean {
  const v = getSetting(key);
  if (v === undefined) return fallback;
  return v === "true" || v === "1";
}

function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export type Role = "admin" | "editor" | "viewer";

export function oidcConfig() {
  const enabledRaw = getSetting("oidc_enabled");
  const displayRaw = getSetting("oidc_display_name");
  const issuerRaw = getSetting("oidc_issuer");
  const clientIdRaw = getSetting("oidc_client_id");
  const secretRaw = getSetting("oidc_client_secret");
  const scopesRaw = getSetting("oidc_scopes");
  const adminGroupsRaw = getSetting("oidc_admin_groups");
  const editorGroupsRaw = getSetting("oidc_editor_groups");
  const defaultRoleRaw = getSetting("oidc_default_role");
  const autoProvisionRaw = getSetting("oidc_auto_provision");
  const firstUserAdminRaw = getSetting("oidc_first_user_admin");
  const publicBaseRaw = getSetting("public_base_url");

  const defaultRole: Role =
    defaultRoleRaw === "admin" || defaultRoleRaw === "editor" || defaultRoleRaw === "viewer"
      ? defaultRoleRaw
      : config.OIDC_DEFAULT_ROLE;

  return {
    enabled: parseBoolSetting("oidc_enabled", config.OIDC_ENABLED),
    display_name: displayRaw ?? (config.OIDC_DISPLAY_NAME || "Pocket ID"),
    issuer: (issuerRaw ?? config.OIDC_ISSUER ?? "").replace(/\/+$/, ""),
    client_id: clientIdRaw ?? config.OIDC_CLIENT_ID ?? "",
    client_secret: secretRaw ?? config.OIDC_CLIENT_SECRET ?? "",
    scopes: scopesRaw ?? (config.OIDC_SCOPES || "openid profile email groups"),
    admin_groups: parseList(adminGroupsRaw ?? config.OIDC_ADMIN_GROUPS),
    editor_groups: parseList(editorGroupsRaw ?? config.OIDC_EDITOR_GROUPS),
    admin_groups_raw: adminGroupsRaw ?? config.OIDC_ADMIN_GROUPS ?? "",
    editor_groups_raw: editorGroupsRaw ?? config.OIDC_EDITOR_GROUPS ?? "",
    default_role: defaultRole,
    auto_provision: parseBoolSetting("oidc_auto_provision", config.OIDC_AUTO_PROVISION),
    first_user_admin: parseBoolSetting("oidc_first_user_admin", config.OIDC_FIRST_USER_ADMIN),
    public_base_url: (publicBaseRaw ?? config.PUBLIC_BASE_URL ?? "").replace(/\/+$/, ""),
    source: {
      enabled: enabledRaw !== undefined ? "settings" : config.OIDC_ENABLED ? "env" : "unset",
      display_name: displayRaw !== undefined ? "settings" : config.OIDC_DISPLAY_NAME !== "Pocket ID" ? "env" : "unset",
      issuer: issuerRaw !== undefined ? "settings" : config.OIDC_ISSUER ? "env" : "unset",
      client_id: clientIdRaw !== undefined ? "settings" : config.OIDC_CLIENT_ID ? "env" : "unset",
      client_secret: secretRaw !== undefined ? "settings" : config.OIDC_CLIENT_SECRET ? "env" : "unset",
      scopes: scopesRaw !== undefined ? "settings" : config.OIDC_SCOPES !== "openid profile email groups" ? "env" : "unset",
      admin_groups: adminGroupsRaw !== undefined ? "settings" : config.OIDC_ADMIN_GROUPS ? "env" : "unset",
      editor_groups: editorGroupsRaw !== undefined ? "settings" : config.OIDC_EDITOR_GROUPS ? "env" : "unset",
      default_role: defaultRoleRaw !== undefined ? "settings" : config.OIDC_DEFAULT_ROLE !== "viewer" ? "env" : "unset",
      auto_provision: autoProvisionRaw !== undefined ? "settings" : !config.OIDC_AUTO_PROVISION ? "env" : "unset",
      first_user_admin: firstUserAdminRaw !== undefined ? "settings" : !config.OIDC_FIRST_USER_ADMIN ? "env" : "unset",
      public_base_url: publicBaseRaw !== undefined ? "settings" : config.PUBLIC_BASE_URL ? "env" : "unset",
    },
  };
}

const MODERN_IANA_ALIASES: Record<string, string> = {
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

let canonicalTzMap: Map<string, string> | null = null;
function getCanonicalTzMap(): Map<string, string> {
  if (canonicalTzMap) return canonicalTzMap;
  const map = new Map<string, string>();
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

export function normalizeTimeZone(tz: string, opts?: { allowPosixColon?: boolean }): string | null {
  let clean = tz.trim();
  if (opts?.allowPosixColon && clean.startsWith(":")) {
    clean = clean.slice(1).trim();
  }
  if (!clean || clean.length > 100) return null;
  let resolved: string;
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

export function isValidTimeZone(tz: string): boolean {
  return normalizeTimeZone(tz) !== null;
}

let warnedInvalidTz = false;
export function timezoneConfig() {
  const dbRaw = getSetting("timezone")?.trim();
  const envRaw = config.TZ.trim();
  const envValid = envRaw ? normalizeTimeZone(envRaw, { allowPosixColon: true }) : null;
  if (envRaw && !envValid && !warnedInvalidTz) {
    warnedInvalidTz = true;
    console.warn(`Invalid TZ env value "${envRaw}" ignored; falling back to auto (browser local).`);
  }

  let effective: string | null;
  let configured: string;
  let source: "settings" | "env" | "unset";

  if (dbRaw !== undefined && dbRaw !== "") {
    if (dbRaw.toLowerCase() === "auto") {
      effective = null;
      configured = "auto";
      source = "settings";
    } else {
      const dbValid = normalizeTimeZone(dbRaw);
      if (dbValid) {
        effective = dbValid;
        configured = dbValid;
        source = "settings";
      } else {
        effective = envValid;
        configured = envValid ?? "auto";
        source = envValid ? "env" : "unset";
      }
    }
  } else if (envValid) {
    effective = envValid;
    configured = envValid;
    source = "env";
  } else {
    effective = null;
    configured = "auto";
    source = "unset";
  }

  return {
    effective,
    configured,
    source,
    env_value: envValid,
  };
}

export function effectiveBaseUrl(req?: FastifyRequest): string {
  const configured = (getSetting("public_base_url") ?? config.PUBLIC_BASE_URL ?? "").replace(/\/+$/, "");
  if (configured) return configured;
  if (req) {
    const fwdProto = config.TRUST_PROXY ? String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim() : "";
    const fwdHost = config.TRUST_PROXY ? String(req.headers["x-forwarded-host"] ?? "").split(",")[0]?.trim() : "";
    const proto = fwdProto || req.protocol || "http";
    const host = fwdHost || String(req.headers.host ?? "");
    if (host) return `${proto}://${host}`.replace(/\/+$/, "");
  }
  return getBaseUrl().replace(/\/+$/, "");
}
