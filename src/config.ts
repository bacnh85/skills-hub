import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyRequest } from "fastify";
import { normalizeTimeZone, isValidTimeZone } from "../public/time.js";

export { normalizeTimeZone, isValidTimeZone };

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

export type EnvConfig = z.infer<typeof Env>;
export type Role = "admin" | "editor" | "viewer";
export type SettingSource = "settings" | "env" | "unset";

export function parseEnv(raw: Record<string, string | undefined> = process.env): EnvConfig {
  return Env.parse(raw);
}

function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface AiSettingsUpdate {
  base_url?: string;
  api_key?: string;
  model?: string;
  thinking_level?: "low" | "medium" | "high";
}

export interface OidcSettingsUpdate {
  enabled?: boolean;
  display_name?: string;
  issuer?: string;
  client_id?: string;
  client_secret?: string;
  clear_client_secret?: boolean;
  scopes?: string;
  admin_groups?: string;
  editor_groups?: string;
  default_role?: Role;
  auto_provision?: boolean;
  first_user_admin?: boolean;
  public_base_url?: string;
}

export interface AiSettings {
  base_url: string | undefined;
  api_key: string | undefined;
  model: string | undefined;
  thinking_level: "low" | "medium" | "high";
  source: {
    base_url: SettingSource;
    api_key: SettingSource;
    model: SettingSource;
    thinking_level: SettingSource;
  };
}

export interface OidcSettings {
  enabled: boolean;
  display_name: string;
  issuer: string;
  client_id: string;
  client_secret: string;
  scopes: string;
  admin_groups: string[];
  editor_groups: string[];
  admin_groups_raw: string;
  editor_groups_raw: string;
  default_role: Role;
  auto_provision: boolean;
  first_user_admin: boolean;
  public_base_url: string;
  source: {
    enabled: SettingSource;
    display_name: SettingSource;
    issuer: SettingSource;
    client_id: SettingSource;
    client_secret: SettingSource;
    scopes: SettingSource;
    admin_groups: SettingSource;
    editor_groups: SettingSource;
    default_role: SettingSource;
    auto_provision: SettingSource;
    first_user_admin: SettingSource;
    public_base_url: SettingSource;
  };
}

export interface TimezoneSettings {
  effective: string | null;
  configured: string;
  source: SettingSource;
  env_value: string | null;
}

export interface SettingsSnapshot {
  ai: {
    base_url: string;
    api_key_set: boolean;
    model: string;
    thinking_level: "low" | "medium" | "high";
    source: AiSettings["source"];
  };
  oidc: {
    enabled: boolean;
    display_name: string;
    issuer: string;
    client_id: string;
    client_secret_set: boolean;
    scopes: string;
    admin_groups: string;
    editor_groups: string;
    default_role: Role;
    auto_provision: boolean;
    first_user_admin: boolean;
    public_base_url: string;
    callback_url: string;
    source: OidcSettings["source"];
  };
  admin_token_source: "env" | "db";
  local_auth_enabled: boolean;
  allow_local_ingest: boolean;
  timezone: TimezoneSettings;
}

export interface RuntimeSettings {
  getBaseUrl(): string;
  setBaseUrl(url: string): void;
  effectiveBaseUrl(req?: FastifyRequest): string;
  ai(): AiSettings;
  updateAi(patch: AiSettingsUpdate): void;
  oidc(): OidcSettings;
  updateOidc(patch: OidcSettingsUpdate): void;
  timezone(): TimezoneSettings;
  updateTimezone(
    raw: string | null,
  ): { ok: true; timezone: TimezoneSettings; auditValue: string | null } | { ok: false; error: string };
  snapshot(req?: FastifyRequest): SettingsSnapshot;
}

export function createSettings(
  db: DatabaseSync,
  env: EnvConfig,
  opts?: { onWarn?: (msg: string) => void },
): RuntimeSettings {
  const warn = opts?.onWarn ?? ((msg: string) => console.warn(msg));
  let baseUrl = env.BASE_URL;
  let warnedInvalidTz = false;

  const getRaw = (key: string): string | undefined => {
    const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value;
  };

  const setRaw = (key: string, value: string | null) => {
    if (value === null || value === "") {
      db.prepare("DELETE FROM settings WHERE key = ?").run(key);
    } else {
      db.prepare(
        "INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(key, value);
    }
  };

  const parseBool = (key: string, fallback: boolean): boolean => {
    const v = getRaw(key);
    if (v === undefined) return fallback;
    return v === "true" || v === "1";
  };

  const getBaseUrl = (): string => baseUrl;
  const setBaseUrl = (url: string) => {
    baseUrl = url || `http://localhost:${env.PORT}`;
  };

  const effectiveBaseUrl = (req?: FastifyRequest): string => {
    const configured = (getRaw("public_base_url") ?? env.PUBLIC_BASE_URL ?? "").replace(/\/+$/, "");
    if (configured) return configured;
    if (req) {
      const fwdProto = env.TRUST_PROXY ? String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim() : "";
      const fwdHost = env.TRUST_PROXY ? String(req.headers["x-forwarded-host"] ?? "").split(",")[0]?.trim() : "";
      const proto = fwdProto || req.protocol || "http";
      const host = fwdHost || String(req.headers.host ?? "");
      if (host) return `${proto}://${host}`.replace(/\/+$/, "");
    }
    return getBaseUrl().replace(/\/+$/, "");
  };

  const ai = (): AiSettings => {
    const rawThinking = getRaw("ai_thinking_level");
    const validThinking: "low" | "medium" | "high" | undefined =
      rawThinking === "low" || rawThinking === "medium" || rawThinking === "high" ? rawThinking : undefined;
    const thinking: "low" | "medium" | "high" = validThinking ?? env.AI_THINKING_LEVEL;
    return {
      base_url: getRaw("ai_base_url") ?? env.AI_BASE_URL,
      api_key: getRaw("ai_api_key") ?? env.AI_API_KEY,
      model: getRaw("ai_model") ?? env.AI_MODEL,
      thinking_level: thinking,
      source: {
        base_url: getRaw("ai_base_url") ? "settings" : env.AI_BASE_URL ? "env" : "unset",
        api_key: getRaw("ai_api_key") ? "settings" : env.AI_API_KEY ? "env" : "unset",
        model: getRaw("ai_model") ? "settings" : env.AI_MODEL ? "env" : "unset",
        thinking_level: validThinking ? "settings" : env.AI_THINKING_LEVEL !== "medium" ? "env" : "unset",
      },
    };
  };

  const updateAi = (patch: AiSettingsUpdate) => {
    if (patch.base_url !== undefined) setRaw("ai_base_url", patch.base_url || null);
    if (patch.api_key !== undefined) setRaw("ai_api_key", patch.api_key || null);
    if (patch.model !== undefined) setRaw("ai_model", patch.model || null);
    if (patch.thinking_level !== undefined) setRaw("ai_thinking_level", patch.thinking_level);
  };

  const oidc = (): OidcSettings => {
    const enabledRaw = getRaw("oidc_enabled");
    const displayRaw = getRaw("oidc_display_name");
    const issuerRaw = getRaw("oidc_issuer");
    const clientIdRaw = getRaw("oidc_client_id");
    const secretRaw = getRaw("oidc_client_secret");
    const scopesRaw = getRaw("oidc_scopes");
    const adminGroupsRaw = getRaw("oidc_admin_groups");
    const editorGroupsRaw = getRaw("oidc_editor_groups");
    const defaultRoleRaw = getRaw("oidc_default_role");
    const autoProvisionRaw = getRaw("oidc_auto_provision");
    const firstUserAdminRaw = getRaw("oidc_first_user_admin");
    const publicBaseRaw = getRaw("public_base_url");

    const validDefaultRole: Role | undefined =
      defaultRoleRaw === "admin" || defaultRoleRaw === "editor" || defaultRoleRaw === "viewer"
        ? defaultRoleRaw
        : undefined;
    const defaultRole: Role = validDefaultRole ?? env.OIDC_DEFAULT_ROLE;

    return {
      enabled: parseBool("oidc_enabled", env.OIDC_ENABLED),
      display_name: displayRaw ?? (env.OIDC_DISPLAY_NAME || "Pocket ID"),
      issuer: (issuerRaw ?? env.OIDC_ISSUER ?? "").replace(/\/+$/, ""),
      client_id: clientIdRaw ?? env.OIDC_CLIENT_ID ?? "",
      client_secret: secretRaw ?? env.OIDC_CLIENT_SECRET ?? "",
      scopes: scopesRaw ?? (env.OIDC_SCOPES || "openid profile email groups"),
      admin_groups: parseList(adminGroupsRaw ?? env.OIDC_ADMIN_GROUPS),
      editor_groups: parseList(editorGroupsRaw ?? env.OIDC_EDITOR_GROUPS),
      admin_groups_raw: adminGroupsRaw ?? env.OIDC_ADMIN_GROUPS ?? "",
      editor_groups_raw: editorGroupsRaw ?? env.OIDC_EDITOR_GROUPS ?? "",
      default_role: defaultRole,
      auto_provision: parseBool("oidc_auto_provision", env.OIDC_AUTO_PROVISION),
      first_user_admin: parseBool("oidc_first_user_admin", env.OIDC_FIRST_USER_ADMIN),
      public_base_url: (publicBaseRaw ?? env.PUBLIC_BASE_URL ?? "").replace(/\/+$/, ""),
      source: {
        enabled: enabledRaw !== undefined ? "settings" : env.OIDC_ENABLED ? "env" : "unset",
        display_name: displayRaw !== undefined ? "settings" : env.OIDC_DISPLAY_NAME !== "Pocket ID" ? "env" : "unset",
        issuer: issuerRaw !== undefined ? "settings" : env.OIDC_ISSUER ? "env" : "unset",
        client_id: clientIdRaw !== undefined ? "settings" : env.OIDC_CLIENT_ID ? "env" : "unset",
        client_secret: secretRaw !== undefined ? "settings" : env.OIDC_CLIENT_SECRET ? "env" : "unset",
        scopes: scopesRaw !== undefined ? "settings" : env.OIDC_SCOPES !== "openid profile email groups" ? "env" : "unset",
        admin_groups: adminGroupsRaw !== undefined ? "settings" : env.OIDC_ADMIN_GROUPS ? "env" : "unset",
        editor_groups: editorGroupsRaw !== undefined ? "settings" : env.OIDC_EDITOR_GROUPS ? "env" : "unset",
        default_role: validDefaultRole ? "settings" : env.OIDC_DEFAULT_ROLE !== "viewer" ? "env" : "unset",
        auto_provision: autoProvisionRaw !== undefined ? "settings" : !env.OIDC_AUTO_PROVISION ? "env" : "unset",
        first_user_admin: firstUserAdminRaw !== undefined ? "settings" : !env.OIDC_FIRST_USER_ADMIN ? "env" : "unset",
        public_base_url: publicBaseRaw !== undefined ? "settings" : env.PUBLIC_BASE_URL ? "env" : "unset",
      },
    };
  };

  const updateOidc = (patch: OidcSettingsUpdate) => {
    if (patch.enabled !== undefined) setRaw("oidc_enabled", patch.enabled ? "true" : "false");
    if (patch.display_name !== undefined) setRaw("oidc_display_name", patch.display_name || null);
    if (patch.issuer !== undefined) setRaw("oidc_issuer", patch.issuer.replace(/\/+$/, "") || null);
    if (patch.client_id !== undefined) setRaw("oidc_client_id", patch.client_id || null);
    if (patch.clear_client_secret) setRaw("oidc_client_secret", null);
    else if (patch.client_secret !== undefined && patch.client_secret !== "") setRaw("oidc_client_secret", patch.client_secret);
    if (patch.scopes !== undefined) setRaw("oidc_scopes", patch.scopes || null);
    if (patch.admin_groups !== undefined) setRaw("oidc_admin_groups", patch.admin_groups || null);
    if (patch.editor_groups !== undefined) setRaw("oidc_editor_groups", patch.editor_groups || null);
    if (patch.default_role !== undefined) setRaw("oidc_default_role", patch.default_role);
    if (patch.auto_provision !== undefined) setRaw("oidc_auto_provision", patch.auto_provision ? "true" : "false");
    if (patch.first_user_admin !== undefined) setRaw("oidc_first_user_admin", patch.first_user_admin ? "true" : "false");
    if (patch.public_base_url !== undefined) setRaw("public_base_url", patch.public_base_url.replace(/\/+$/, "") || null);
  };

  const timezone = (): TimezoneSettings => {
    const dbRaw = getRaw("timezone")?.trim();
    const envRaw = env.TZ.trim();
    const envValid = envRaw ? normalizeTimeZone(envRaw, { allowPosixColon: true }) : null;
    if (envRaw && !envValid && !warnedInvalidTz) {
      warnedInvalidTz = true;
      warn(`Invalid TZ env value "${envRaw}" ignored; falling back to auto (browser local).`);
    }

    let effective: string | null;
    let configured: string;
    let source: SettingSource;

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
  };

  const updateTimezone = (
    raw: string | null,
  ): { ok: true; timezone: TimezoneSettings; auditValue: string | null } | { ok: false; error: string } => {
    let auditValue: string | null;
    if (raw === null || raw === "") {
      setRaw("timezone", null);
      auditValue = null;
    } else if (raw.toLowerCase() === "auto") {
      setRaw("timezone", "auto");
      auditValue = "auto";
    } else {
      const normalized = normalizeTimeZone(raw);
      if (!normalized) {
        return { ok: false, error: `Invalid IANA time zone: ${raw.slice(0, 64)}` };
      }
      setRaw("timezone", normalized);
      auditValue = normalized;
    }
    return { ok: true, timezone: timezone(), auditValue };
  };

  const snapshot = (req?: FastifyRequest): SettingsSnapshot => {
    const aiCfg = ai();
    const oidcCfg = oidc();
    return {
      ai: {
        base_url: aiCfg.base_url ?? "",
        api_key_set: Boolean(aiCfg.api_key),
        model: aiCfg.model ?? "",
        thinking_level: aiCfg.thinking_level ?? "medium",
        source: aiCfg.source,
      },
      oidc: {
        enabled: oidcCfg.enabled,
        display_name: oidcCfg.display_name,
        issuer: oidcCfg.issuer,
        client_id: oidcCfg.client_id,
        client_secret_set: Boolean(oidcCfg.client_secret),
        scopes: oidcCfg.scopes,
        admin_groups: oidcCfg.admin_groups_raw,
        editor_groups: oidcCfg.editor_groups_raw,
        default_role: oidcCfg.default_role,
        auto_provision: oidcCfg.auto_provision,
        first_user_admin: oidcCfg.first_user_admin,
        public_base_url: oidcCfg.public_base_url,
        callback_url: `${effectiveBaseUrl(req)}/auth/oidc/callback`,
        source: oidcCfg.source,
      },
      admin_token_source: env.ADMIN_TOKEN ? "env" : "db",
      local_auth_enabled: env.LOCAL_AUTH_ENABLED,
      allow_local_ingest: env.ALLOW_LOCAL_INGEST,
      timezone: timezone(),
    };
  };

  return {
    getBaseUrl,
    setBaseUrl,
    effectiveBaseUrl,
    ai,
    updateAi,
    oidc,
    updateOidc,
    timezone,
    updateTimezone,
    snapshot,
  };
}
