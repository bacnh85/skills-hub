// Admin & shell views: login/setup, overview dashboard, audit log, and runtime settings.
import { browserTimeZone, formatTime, formatTzLabel, formatTzOffset, listTimeZones } from "../time.js";
import { activeTz, api, confirmDialog, copyBtn, el, errorPanel, fmtTime, fmtTip, getCurrentUser, getProvidersCache, isAdmin, render, safeNextUrl, setCurrentUser, setProvidersCache, tableWrap, toast } from "./core.js";

export async function renderLogin(app) {
  app.replaceChildren(el("div", { class: "empty" }, "Checking sign-in options…"));
  let providers = getProvidersCache();
  try {
    if (!providers) {
      providers = await api("/auth/providers");
      setProvidersCache(providers);
    }
  } catch (e) {
    app.replaceChildren(errorPanel(e));
    return;
  }
  const authError = new URLSearchParams(location.search).get("auth_error");
  const nextUrl = safeNextUrl();
  const afterLogin = (user) => {
    setCurrentUser(user);
    if (nextUrl) {
      location.href = nextUrl;
      return;
    }
    if (authError) history.replaceState(null, "", location.pathname + location.hash);
    render();
  };

  const parts = [];
  if (authError) {
    parts.push(el("div", { class: "error-banner", style: "margin-bottom:16px" }, authError));
  }

  // First-boot local admin setup
  if (providers.setup_required && providers.local_auth_enabled) {
    const emailIn = el("input", { type: "email", placeholder: "admin@example.com", autocomplete: "email" });
    const nameIn = el("input", { type: "text", placeholder: "Admin", autocomplete: "name" });
    const pwIn = el("input", { type: "password", placeholder: "At least 8 characters", autocomplete: "new-password" });
    const submitSetup = async () => {
      try {
        const user = await api("/auth/setup", {
          method: "POST",
          body: JSON.stringify({ email: emailIn.value.trim(), display_name: nameIn.value.trim() || "Admin", password: pwIn.value }),
        });
        setProvidersCache(null);
        toast("Admin account created");
        afterLogin(user);
      } catch (e) { toast(e.message, true); }
    };
    pwIn.addEventListener("keydown", (e) => { if (e.key === "Enter") submitSetup(); });
    parts.push(
      el("p", { class: "muted", style: "margin-top:0" }, "No user accounts exist yet. Create the first local admin account, or sign in with SSO below."),
      el("div", { class: "form-row" }, el("div", {}, el("label", {}, "Admin email"), emailIn)),
      el("div", { class: "form-row" }, el("div", {}, el("label", {}, "Display name"), nameIn)),
      el("div", { class: "form-row" }, el("div", {}, el("label", {}, "Password"), pwIn)),
      el("button", { class: "btn primary", style: "width:100%;justify-content:center", onclick: submitSetup }, "Create admin account"),
    );
    if (providers.oidc?.enabled) {
      const ssoHref = nextUrl ? `/auth/oidc/login?next=${encodeURIComponent(nextUrl)}` : "/auth/oidc/login";
      parts.push(
        el("div", { class: "auth-divider" }, "or"),
        el("a", { class: "btn", style: "width:100%;justify-content:center", href: ssoHref }, `Sign in with ${providers.oidc.display_name}`),
      );
    }
  } else {
    if (providers.oidc?.enabled) {
      const ssoHref = nextUrl ? `/auth/oidc/login?next=${encodeURIComponent(nextUrl)}` : "/auth/oidc/login";
      parts.push(
        el("a", { class: "btn primary", style: "width:100%;justify-content:center;padding:12px 16px", href: ssoHref }, `Sign in with ${providers.oidc.display_name}`),
      );
      if (providers.local_auth_enabled) {
        parts.push(el("div", { class: "auth-divider" }, "or sign in with email"));
      }
    }
    if (providers.local_auth_enabled) {
      const emailIn = el("input", { type: "email", placeholder: "you@example.com", autocomplete: "email" });
      const pwIn = el("input", { type: "password", placeholder: "Password", autocomplete: "current-password" });
      const submitLocal = async () => {
        try {
          const user = await api("/auth/login", {
            method: "POST",
            body: JSON.stringify({ email: emailIn.value.trim(), password: pwIn.value }),
          });
          afterLogin(user);
        } catch (e) { toast(e.message, true); }
      };
      pwIn.addEventListener("keydown", (e) => { if (e.key === "Enter") submitLocal(); });
      parts.push(
        el("div", { class: "form-row" }, el("div", {}, el("label", {}, "Email"), emailIn)),
        el("div", { class: "form-row" }, el("div", {}, el("label", {}, "Password"), pwIn)),
        el("button", { class: providers.oidc?.enabled ? "btn" : "btn primary", style: "width:100%;justify-content:center", onclick: submitLocal }, "Sign in"),
      );
    }
  }

  // Break-glass admin token collapsible panel
  const tokIn = el("input", { type: "password", placeholder: "sk_…", autocomplete: "off" });
  const submitToken = async () => {
    try {
      const user = await api("/auth/admin-token", { method: "POST", body: JSON.stringify({ token: tokIn.value.trim() }) });
      afterLogin(user);
    } catch (e) { toast(e.message || "That token was not accepted.", true); }
  };
  tokIn.addEventListener("keydown", (e) => { if (e.key === "Enter") submitToken(); });
  parts.push(
    el("details", { class: "auth-advanced" },
      el("summary", {}, "Break-glass admin token"),
      el("p", { class: "muted", style: "font-size:0.8125rem;margin:8px 0 10px" }, "Use the admin token printed on first boot or set in ADMIN_TOKEN."),
      el("div", { class: "form-row" }, el("div", {}, el("label", {}, "Admin token"), tokIn)),
      el("button", { class: "btn small", onclick: submitToken }, "Open with admin token")),
  );

  app.replaceChildren(
    el("div", { class: "page-head" }, el("h1", {}, providers.setup_required ? "Initial setup" : "Sign in")),
    el("div", { class: "panel", style: "max-width:480px" }, ...parts),
  );
}

// ---------- dashboard ----------
export async function viewDashboard(app) {
  app.replaceChildren(el("div", { class: "empty" }, "Reading the catalog…"));
  try {
    const [stats, usage] = await Promise.all([api("/api/stats"), api("/api/usage?limit=6")]);
    const audit = isAdmin() ? await api("/api/audit?limit=8") : [];
    const cards = Object.entries({
      "skills": stats.skills, "published": stats.published,
      ...(isAdmin() ? { "pending versions": stats.pending_versions } : {}),
      "categories": stats.categories, "collections": stats.collections,
      [isAdmin() ? "live tokens" : "my tokens"]: stats.tokens,
      ...(isAdmin() ? { "users": stats.users } : {}),
    }).map(([k, v]) => el("div", { class: "stat" }, el("div", { class: "k" }, k), el("div", { class: "v" }, v)));
    app.replaceChildren(
      el("div", { class: "page-head" }, el("h1", {}, "Overview"), el("span", { class: "count" }, "the catalog at a glance")),
      el("div", { class: "grid-stats" }, cards),
      el("div", { class: isAdmin() ? "split" : "" },
        ...(isAdmin() ? [el("div", { class: "panel" }, el("h2", {}, "Recent activity ", el("span", { class: "muted", style: "font-weight:400;font-size:0.75rem" }, `(${formatTzOffset(activeTz())})`)),
          audit.length === 0 ? el("div", { class: "empty" }, el("strong", {}, "Nothing recorded yet"), "Actions appear here as you publish, assign and approve.") :
          tableWrap(el("table", { class: "ledger compact tbl-activity" },
            el("thead", {}, el("tr", {}, el("th", { class: "idx" }, ""), el("th", {}, "Action"), el("th", { class: "hide-sm" }, "Actor"), el("th", { class: "right" }, "When"))),
            el("tbody", {}, ...audit.map((a, i) => {
              const actor = a.actor_label || `${a.actor_kind}${a.actor_id ? " #" + a.actor_id : ""}`;
              return el("tr", { class: "row" },
                el("td", { class: "idx" }, String(i + 1).padStart(2, "0")),
                el("td", { class: "mono cell-trunc", title: a.action }, a.action),
                el("td", { class: "muted hide-sm cell-trunc", title: actor }, actor),
                el("td", { class: "num right cell-trunc", title: fmtTip(a.ts) }, fmtTime(a.ts, "short")));
            })))))] : []),
        el("div", { class: "panel" }, el("h2", {}, "Most loaded skills"),
          usage.length === 0 ? el("div", { class: "empty" }, el("strong", {}, "No agent reads yet"), "Connect a client token over MCP and the skills it loads show up here.") :
          tableWrap(el("table", { class: "ledger compact tbl-usage" },
            el("thead", {}, el("tr", {}, el("th", { class: "idx" }, ""), el("th", {}, "Skill"), el("th", { class: "hide-sm" }, "Version"), el("th", { class: "right" }, "Loads"))),
            el("tbody", {}, ...usage.map((u, i) => el("tr", { class: "row" },
              el("td", { class: "idx" }, String(i + 1).padStart(2, "0")),
              el("td", { class: "name cell-trunc", title: u.skill_name }, u.skill_name),
              el("td", { class: "num hide-sm cell-trunc", title: u.skill_version || "" }, u.skill_version || "—"),
              el("td", { class: "num right" }, u.n === 1 ? "1 load" : `${u.n} loads`),
            )))))),
      ),
    );
  } catch (e) { app.replaceChildren(errorPanel(e)); }
}

// ---------- audit ----------
export async function viewAudit(app) {
  app.replaceChildren(el("div", { class: "empty" }, "Reading the log…"));
  try {
    const rows = await api("/api/audit?limit=200");
    app.replaceChildren(
      el("div", { class: "page-head" }, el("h1", {}, "Audit log"), el("span", { class: "count" }, `${rows.length} entries · ${formatTzLabel(activeTz())}`)),
      rows.length === 0 ? el("div", { class: "panel" }, el("div", { class: "empty" }, el("strong", {}, "The log is empty"), "Every publish, approval and assignment is recorded here.")) :
      el("div", { class: "table-wrap" }, el("table", { class: "ledger compact tbl-audit" },
        el("thead", {}, el("tr", {}, el("th", { class: "idx" }, ""), el("th", {}, "Action"), el("th", { class: "hide-sm" }, "Actor"), el("th", { class: "hide-md" }, "Detail"), el("th", { class: "right" }, "When"))),
        el("tbody", {}, ...rows.map((a, i) => el("tr", {},
          el("td", { class: "idx" }, String(i + 1).padStart(2, "0")),
          el("td", { class: "mono cell-trunc", title: a.action }, a.action),
          el("td", { class: "muted hide-sm cell-trunc", title: a.actor_label || `${a.actor_kind}${a.actor_id ? " #" + a.actor_id : ""}` }, a.actor_label || `${a.actor_kind}${a.actor_id ? " #" + a.actor_id : ""}`),
          el("td", { class: "desc hide-md cell-trunc", title: a.detail_json }, a.detail_json),
          el("td", { class: "num right cell-trunc", title: fmtTip(a.ts) }, fmtTime(a.ts, "full"))))))),
    );
  } catch (e) { app.replaceChildren(errorPanel(e)); }
}

// settings page — admin token rotation + AI endpoint config (no restart needed)
export async function viewSettings(app) {
  app.replaceChildren(el("div", { class: "empty" }, "Reading settings…"));
  try {
    const s = await api("/api/settings");
    const locked = (src) => src === "env";

    // ---- AI panel ----
    const aiBaseUrl = el("input", { type: "text", value: s.ai.base_url, placeholder: "http://localhost:11434/v1", ...locked(s.ai.source.base_url) ? { disabled: true } : {} });
    const aiApiKey = el("input", { type: "password", placeholder: s.ai.api_key_set ? "saved — leave blank to keep" : "not set", ...locked(s.ai.source.api_key) ? { disabled: true } : {} });
    const aiModel = el("input", { type: "text", value: s.ai.model, placeholder: "llama3.1", ...locked(s.ai.source.model) ? { disabled: true } : {} });
    const aiThinking = el("select", { "aria-label": "AI thinking level", ...locked(s.ai.source.thinking_level) ? { disabled: true } : {} },
      ...["low", "medium", "high"].map((lv) => el("option", { value: lv, selected: (s.ai.thinking_level || "medium") === lv }, lv)));
    const srcTag = (src) => el("span", { class: `pill ${src === "env" ? "draft" : src === "settings" ? "published" : "deprecated"}` }, src === "env" ? "from env" : src === "settings" ? "from settings" : "not set");
    const aiResult = el("div");
    const saveAi = async () => {
      try {
        await api("/api/settings/ai", { method: "PUT", body: JSON.stringify({
          base_url: aiBaseUrl.value.trim(),
          // blank key field = keep the saved one
          ...(aiApiKey.value ? { api_key: aiApiKey.value } : {}),
          model: aiModel.value.trim(),
          thinking_level: aiThinking.value,
        }) });
        toast("AI settings saved — live immediately");
        render();
      } catch (e) { toast(e.message, true); }
    };
    const testAi = async () => {
      aiResult.replaceChildren(el("span", { class: "muted" }, "Testing…"));
      try {
        const r = await api("/api/settings/ai/test", { method: "POST", body: "{}" });
        if (!r.ok) {
          aiResult.replaceChildren(el("div", { class: "error-banner" }, `Failed${r.ms != null ? ` (${r.ms}ms)` : ""} — ${r.detail}`));
          return;
        }
        const known = r.model_known === true ? " — configured model found" : r.model_known === false ? ` — configured model "${r.model_configured}" not in endpoint list` : "";
        aiResult.replaceChildren(el("div", { class: "notice" },
          `Connected in ${r.ms}ms · ${r.models.length} model${r.models.length === 1 ? "" : "s"} available${known}`,
          r.models.length ? el("div", { class: "chips", style: "margin-top:8px" }, ...r.models.slice(0, 12).map((m) => el("span", { class: "chip mono" }, m))) : null));
      } catch (e) { aiResult.replaceChildren(errorPanel(e)); }
    };

    // ---- SSO / OIDC (Pocket ID) panel ----
    const o = s.oidc;
    const oidcEnabled = el("input", { type: "checkbox", checked: o.enabled ? true : null });
    const oidcDisplay = el("input", { type: "text", value: o.display_name, placeholder: "Pocket ID" });
    const oidcIssuer = el("input", { type: "text", value: o.issuer, placeholder: "https://id.example.com" });
    const oidcClientId = el("input", { type: "text", value: o.client_id, placeholder: "skills-hub" });
    const oidcSecret = el("input", { type: "password", placeholder: o.client_secret_set ? "saved — leave blank to keep" : "optional (Public Client + PKCE)" });
    const oidcScopes = el("input", { type: "text", value: o.scopes, placeholder: "openid profile email groups" });
    const oidcAdminGroups = el("input", { type: "text", value: o.admin_groups, placeholder: "skills-admins, admins" });
    const oidcEditorGroups = el("input", { type: "text", value: o.editor_groups, placeholder: "skills-editors, engineering" });
    const oidcDefaultRole = el("select", {}, ...["viewer", "editor", "admin"].map((r) => el("option", { value: r, selected: o.default_role === r }, r)));
    const oidcAutoProv = el("input", { type: "checkbox", checked: o.auto_provision ? true : null });
    const oidcPublicBase = el("input", { type: "text", value: o.public_base_url, placeholder: location.origin });
    const oidcResult = el("div");

    const saveOidc = async () => {
      try {
        await api("/api/settings/oidc", {
          method: "PUT",
          body: JSON.stringify({
            enabled: oidcEnabled.checked,
            display_name: oidcDisplay.value.trim(),
            issuer: oidcIssuer.value.trim(),
            client_id: oidcClientId.value.trim(),
            ...(oidcSecret.value ? { client_secret: oidcSecret.value } : {}),
            scopes: oidcScopes.value.trim(),
            admin_groups: oidcAdminGroups.value.trim(),
            editor_groups: oidcEditorGroups.value.trim(),
            default_role: oidcDefaultRole.value,
            auto_provision: oidcAutoProv.checked,
            public_base_url: oidcPublicBase.value.trim(),
          }),
        });
        setProvidersCache(null);
        toast("SSO / OIDC settings saved — live immediately");
        render();
      } catch (e) { toast(e.message, true); }
    };
    const testOidc = async () => {
      oidcResult.replaceChildren(el("span", { class: "muted" }, "Testing discovery…"));
      try {
        const r = await api("/api/settings/oidc/test", { method: "POST", body: JSON.stringify({ issuer: oidcIssuer.value.trim() || undefined }) });
        if (!r.ok) {
          oidcResult.replaceChildren(el("div", { class: "error-banner" }, `Failed${r.ms != null ? ` (${r.ms}ms)` : ""} — ${r.detail}`));
          return;
        }
        oidcResult.replaceChildren(el("div", { class: "notice" },
          `Connected in ${r.ms}ms · issuer: ${r.issuer} · ${r.jwks_keys} JWK key${r.jwks_keys === 1 ? "" : "s"} · PKCE S256: ${r.pkce_s256 === true ? "supported" : r.pkce_s256 === false ? "not advertised" : "unknown"}`));
      } catch (e) { oidcResult.replaceChildren(errorPanel(e)); }
    };

    // ---- Display / Time zone panel ----
    const tz = s.timezone || { effective: null, configured: "auto", source: "unset", env_value: null };
    const currentUser = getCurrentUser();
    if (currentUser && s.timezone) currentUser.timezone = s.timezone.effective;
    const localTz = browserTimeZone();
    const tzDefaultGroup = el("optgroup", { label: "Default" },
      el("option", { value: "auto", selected: tz.configured === "auto" }, `Auto (browser local — ${localTz})`),
      el("option", { value: "UTC", selected: tz.configured === "UTC" }, "UTC"),
    );
    const tzAllGroup = el("optgroup", { label: "All time zones" },
      ...listTimeZones(tz.effective)
        .filter((z) => z !== "UTC")
        .map((z) => el("option", { value: z, selected: tz.configured === z }, z)),
    );
    const tzSel = el("select", { "aria-label": "Display time zone" }, tzDefaultGroup, tzAllGroup);
    const tzPreview = el("div", { class: "muted mono", style: "font-size:0.8125rem;margin-top:8px" });
    const updateTzPreview = () => {
      const sel = tzSel.value;
      const now = new Date();
      const target = sel === "auto" ? null : sel;
      tzPreview.textContent = `Preview: ${formatTime(now, target, "full")} · ${formatTzLabel(target, now)}`;
    };
    tzSel.addEventListener("change", updateTzPreview);
    updateTzPreview();
    const tzSrcTag = (src) => src === "unset"
      ? el("span", { class: "pill draft" }, "auto")
      : srcTag(src);
    const saveTz = async () => {
      try {
        const r = await api("/api/settings/timezone", { method: "PUT", body: JSON.stringify({ timezone: tzSel.value }) });
        const user = getCurrentUser();
        if (user) user.timezone = r.timezone.effective;
        toast("Time zone saved — live immediately");
        render();
      } catch (e) { toast(e.message, true); }
    };
    const resetTz = async () => {
      try {
        const r = await api("/api/settings/timezone", { method: "PUT", body: JSON.stringify({ timezone: null }) });
        const user = getCurrentUser();
        if (user) user.timezone = r.timezone.effective;
        toast("Time zone reset to TZ env");
        render();
      } catch (e) { toast(e.message, true); }
    };

    // ---- admin token panel ----
    const rotResult = el("div");
    const rotate = async () => {
      if (!(await confirmDialog("Rotate the admin token?",
        "A new admin token is generated. Your current break-glass token stops working immediately.",
        "Rotate now"))) return;
      try {
        const r = await api("/api/settings/admin-token/rotate", { method: "POST", body: "{}" });
        rotResult.replaceChildren(el("div", { class: "notice" },
          el("strong", {}, "New admin token — copy it now, it is shown once."),
          el("pre", { class: "code", style: "margin-top:8px" }, r.token)));
      } catch (e) {
        rotResult.replaceChildren(el("div", { class: "error-banner" }, e.message));
      }
    };

    app.replaceChildren(
      el("div", { class: "page-head" }, el("h1", {}, "Settings"), el("span", { class: "count" }, "changes apply immediately — no restart")),
      el("div", { class: "panel" },
        el("h2", {}, "Display / Time zone"),
        el("p", { class: "muted", style: "margin-top:0" },
          "Controls how timestamps are displayed across the UI (Audit log, Recent activity, Skills, Tokens, AI jobs, Users). Values remain stored in UTC.",
          tz.env_value ? ` Default from TZ env: ${tz.env_value}.` : " Leave on Auto to use each browser's local time zone."),
        el("div", { class: "form-row" },
          el("div", { style: "max-width:420px" }, el("label", {}, "Time zone ", tzSrcTag(tz.source)), tzSel)),
        tzPreview,
        el("div", { class: "checkline", style: "gap:8px;margin-top:12px" },
          el("button", { class: "btn primary", onclick: saveTz }, "Save"),
          tz.source === "settings" && tz.env_value
            ? el("button", { class: "btn", onclick: resetTz }, "Reset to env")
            : null)),
      el("div", { class: "panel" },
        el("h2", {}, "SSO / OIDC (Pocket ID)"),
        el("p", { class: "muted", style: "margin-top:0" },
          "Works with Pocket ID (Public Client + PKCE or confidential client) and any standard OIDC provider. Include ",
          el("code", { class: "mono" }, "groups"), " in scopes for Pocket ID role mapping."),
        el("div", { class: "snippet", style: "margin-bottom:16px" },
          el("div", { class: "snippet-head" },
            el("label", {}, "Callback / Redirect URI (add this to your Pocket ID OIDC client)"),
            copyBtn(o.callback_url)),
          el("pre", { class: "code" }, o.callback_url)),
        el("div", { class: "checkline", style: "gap:16px;margin-bottom:12px" },
          el("label", {}, oidcEnabled, "Enable SSO login"),
          el("label", {}, oidcAutoProv, "Auto-provision new SSO users")),
        el("div", { class: "form-row" },
          el("div", {}, el("label", {}, "Provider label ", srcTag(o.source.display_name)), oidcDisplay),
          el("div", {}, el("label", {}, "Issuer URL ", srcTag(o.source.issuer)), oidcIssuer),
          el("div", {}, el("label", {}, "Public Base URL ", srcTag(o.source.public_base_url)), oidcPublicBase)),
        el("div", { class: "form-row" },
          el("div", {}, el("label", {}, "Client ID ", srcTag(o.source.client_id)), oidcClientId),
          el("div", {}, el("label", {}, "Client secret ", srcTag(o.source.client_secret)), oidcSecret),
          el("div", {}, el("label", {}, "Scopes ", srcTag(o.source.scopes)), oidcScopes)),
        el("div", { class: "form-row" },
          el("div", {}, el("label", {}, "Admin groups (comma-separated) ", srcTag(o.source.admin_groups)), oidcAdminGroups),
          el("div", {}, el("label", {}, "Editor groups (comma-separated) ", srcTag(o.source.editor_groups)), oidcEditorGroups),
          el("div", { style: "flex:0 0 175px" }, el("label", {}, "Default role ", srcTag(o.source.default_role)), oidcDefaultRole)),
        el("div", { class: "checkline", style: "gap:8px;margin-top:12px" },
          el("button", { class: "btn", onclick: testOidc }, "Test discovery"),
          el("button", { class: "btn primary", onclick: saveOidc }, "Save SSO settings")),
        oidcResult),
      el("div", { class: "panel" },
        el("h2", {}, "AI endpoint"),
        el("p", { class: "muted", style: "margin-top:0" },
          "Powers the AI desk. Any OpenAI-compatible endpoint works — Ollama: ", el("code", { class: "mono" }, "http://localhost:11434/v1"), "."),
        el("p", { class: "muted", style: "margin:0 0 12px" },
          "Thinking level sets how hard the model reasons before answering (sent as reasoning_effort; medium leaves it to the endpoint). Applies to chat and batch jobs."),
        el("div", { class: "form-row" },
          el("div", {}, el("label", {}, "Base URL ", srcTag(s.ai.source.base_url)), aiBaseUrl),
          el("div", {}, el("label", {}, "API key ", srcTag(s.ai.source.api_key)), aiApiKey),
          el("div", {}, el("label", {}, "Model ", srcTag(s.ai.source.model)), aiModel),
          el("div", { style: "flex:0 0 228px" }, el("label", {}, "Thinking level ", srcTag(s.ai.source.thinking_level)), aiThinking)),
        el("div", { class: "checkline", style: "gap:8px;margin-top:12px" },
          el("button", { class: "btn", onclick: testAi }, "Test connection"),
          el("button", { class: "btn primary", onclick: saveAi }, "Save")),
        aiResult),
      el("div", { class: "panel" },
        el("h2", {}, "Break-glass admin token"),
        el("p", { class: "muted", style: "margin-top:0" },
          "Emergency admin access and CI automation token. Rotate it if it may have leaked. ",
          locked(s.admin_token_source)
            ? "It comes from the ADMIN_TOKEN environment variable, so rotation is disabled here. Remove the env var and restart — the current token keeps working — then rotate from this page."
            : "User accounts and client tokens are unaffected."),
        el("div", { class: "checkline", style: "gap:8px" },
          el("button", { class: "btn", disabled: locked(s.admin_token_source), onclick: rotate }, "Rotate admin token")),
        rotResult),
    );
  } catch (e) { app.replaceChildren(errorPanel(e)); }
}
