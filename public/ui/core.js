// Shared DOM, session, theme, dialog, and routing primitives for the Skills Hub SPA.
import { copyToClipboard } from "../markdown.js";
import { formatTime, formatTimeTooltip } from "../time.js";

export const $ = (sel, root = document) => root.querySelector(sel);

export const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") n.className = v;
    else if (k === "html") n.innerHTML = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) n.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return n;
};

export const mcpJson = (tok) =>
  JSON.stringify({ mcpServers: { "skills-hub": { url: `${location.origin}/mcp`, headers: { Authorization: `Bearer ${tok}` } } } }, null, 2);

export const copyBtn = (text) => el("button", {
  class: "btn small",
  onclick: () => copyToClipboard(text).then(() => toast("Copied"), () => toast("Copy failed", true)),
}, "Copy");

export const tableWrap = (tbl) => el("div", { class: "table-wrap" }, tbl);

export const dirOf = (path) => {
  const s = String(path ?? "");
  const i = s.lastIndexOf("/");
  return i === -1 ? "" : s.slice(0, i);
};

export function segToggle(activeMode, onChange) {
  let current = activeMode;
  const buttons = ["rendered", "raw"].map((mode) =>
    el("button", {
      type: "button",
      "data-mode": mode,
      "aria-pressed": current === mode ? "true" : "false",
      onclick: () => {
        if (current === mode) return;
        current = mode;
        for (const b of buttons) b.setAttribute("aria-pressed", b.dataset.mode === mode ? "true" : "false");
        onChange(mode);
      },
    }, mode === "rendered" ? "Rendered" : "Raw"),
  );
  return el("div", { class: "seg-toggle", role: "group", "aria-label": "View mode" }, ...buttons);
}

// Session-based auth (HttpOnly cookie); no bearer token stored in localStorage.
let currentUser = null; // { kind, id, email, display_name, role, groups, has_password }
let providersCache = null;
let renderFn = () => {};

export function getCurrentUser() { return currentUser; }
export function setCurrentUser(u) { currentUser = u; }
export function getProvidersCache() { return providersCache; }
export function setProvidersCache(v) { providersCache = v; }

export function isAdmin() { return currentUser?.role === "admin"; }
export function isEditorOrAdmin() { return currentUser?.role === "admin" || currentUser?.role === "editor"; }
export function activeTz() { return currentUser?.timezone ?? null; }
export const fmtTime = (v, style = "full") => formatTime(v, activeTz(), style);
export const fmtTip = (v) => formatTimeTooltip(v, activeTz());

export function safeNextUrl() {
  const n = new URLSearchParams(location.search).get("next");
  if (n && n.startsWith("/") && !n.startsWith("//") && !n.includes("\\")) return n;
  return null;
}

// theme toggle — the inline <head> script owns first paint; this only flips + persists
export function setTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem("sp_theme", t);
  const themeBtn = document.getElementById("theme-toggle");
  if (themeBtn) themeBtn.textContent = t === "dark" ? "☀️" : "🌙";
  const cmTheme = t === "dark" ? "ledger-dark" : "ledger";
  document.querySelectorAll(".CodeMirror").forEach((node) => node.CodeMirror?.setOption("theme", cmTheme));
}

export function initTheme() {
  const themeBtn = document.getElementById("theme-toggle");
  if (themeBtn) {
    themeBtn.addEventListener("click", () =>
      setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));
  }
  setTheme(document.documentElement.dataset.theme || "light");
}

export async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
    headers["content-type"] = "application/json";
  }
  const res = await fetch(path, {
    credentials: "same-origin",
    ...opts,
    headers,
  });
  if (res.status === 401 && path !== "/api/me" && !path.startsWith("/auth/")) {
    currentUser = null;
    render();
    throw new Error("unauthorized");
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

let toastTimer = null;
export function toast(msg, opts = {}) {
  const normalized = typeof opts === "boolean" ? { isErr: opts } : (opts || {});
  const { isErr = false, action, onAction } = normalized;
  document.querySelectorAll(".toast").forEach((t) => t.remove());
  const t = el("div", { class: `toast${isErr ? " err" : ""}` }, msg,
    action ? el("button", { class: "toast-action", onclick: () => { t.remove(); onAction(); } }, action) : null);
  document.body.append(t);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), action ? 8000 : 4200);
}

// in-app confirm dialog (native confirm() is blocked-looking and unstylable)
export function confirmDialog(title, body, confirmLabel = "Confirm") {
  return new Promise((resolve) => {
    const close = (v) => { backdrop.remove(); document.removeEventListener("keydown", onKey); resolve(v); };
    const onKey = (e) => { if (e.key === "Escape") close(false); };
    const cancel = el("button", { class: "btn", onclick: () => close(false) }, "Cancel");
    const ok = el("button", { class: "btn danger", onclick: () => close(true) }, confirmLabel);
    const backdrop = el("div", { class: "backdrop", onclick: (e) => { if (e.target === backdrop) close(false); } },
      el("div", { class: "modal confirm-modal", role: "alertdialog", "aria-modal": "true", "aria-label": title },
        el("h2", {}, title),
        el("p", { class: "confirm-body" }, body),
        el("div", { class: "confirm-actions" }, cancel, ok)));
    document.body.append(backdrop);
    document.addEventListener("keydown", onKey);
    ok.focus();
  });
}

export const ALL_PAGES = [
  ["dashboard", "Overview", ["admin", "editor", "viewer"]],
  ["skills", "Skills", ["admin", "editor", "viewer"]],
  ["pending", "Pending", ["admin"]],
  ["taxonomy", "Categories", ["admin", "editor", "viewer"]],
  ["tokens", "Tokens", ["admin", "editor", "viewer"]],
  ["sources", "Sources", ["admin", "editor"]],
  ["ai", "AI desk", ["admin", "editor"]],
  ["users", "Users", ["admin"]],
  ["audit", "Audit", ["admin"]],
  ["settings", "Settings", ["admin"]],
];

export function visiblePages() {
  const role = currentUser?.role || "viewer";
  return ALL_PAGES.filter(([, , roles]) => roles.includes(role)).map(([id, label]) => [
    id,
    id === "tokens" && role !== "admin" ? "My Tokens" : label,
  ]);
}

export function pill(status) {
  const cls = ["published", "pending", "draft", "deprecated", "flag"].includes(status) ? status : "draft";
  return el("span", { class: `pill ${cls}` }, status);
}

export function errorPanel(e) {
  return el("div", { class: "error-banner" }, `Could not load: ${e.message}`);
}

export function tagChips(tags, max = Infinity) {
  const list = tags || [];
  const shown = list.slice(0, max);
  const rest = list.length - shown.length;
  return el("div", { class: "chips" },
    ...shown.map((t) => el("span", { class: "chip", title: `tag: ${t}` }, t)),
    rest > 0 ? el("span", { class: "chip more", title: list.join(", ") }, `+${rest}`) : null);
}

export const state = { page: "dashboard", skill: null, token: null, editor: null };

export function setRenderer(fn) {
  renderFn = fn;
}

export function render() {
  renderFn();
}

export function go(page) {
  state.page = page;
  state.skill = null;
  state.token = null;
  state.editor = null;
  location.hash = page;
  render();
}

export async function signOut() {
  try {
    const r = await api("/auth/logout", { method: "POST", body: "{}" });
    currentUser = null;
    state.page = "dashboard";
    state.skill = null;
    state.token = null;
    state.editor = null;
    providersCache = null;
    if (r?.end_session_url) toast("Signed out");
    render();
  } catch (e) {
    toast(e.message, true);
  }
}

export function openAccountModal() {
  if (!currentUser) return;
  const close = () => backdrop.remove();
  const kids = [
    el("div", { class: "modal-head" },
      el("h2", { style: "margin:0" }, "Account"),
      el("button", { class: "btn small", onclick: close }, "Close")),
    el("dl", { class: "kv", style: "margin:12px 0 16px" },
      el("dt", {}, "Name"), el("dd", {}, currentUser.display_name || "—"),
      el("dt", {}, "Email"), el("dd", {}, currentUser.email || "(break-glass admin token)"),
      el("dt", {}, "Role"), el("dd", {}, pill(currentUser.role === "admin" ? "published" : currentUser.role === "editor" ? "pending" : "draft")),
      el("dt", {}, "Groups"), el("dd", {}, currentUser.groups?.length ? currentUser.groups.join(", ") : "—")),
  ];
  if (currentUser.kind === "user") {
    const curPw = el("input", { type: "password", autocomplete: "current-password", placeholder: "Current password" });
    const newPw = el("input", { type: "password", autocomplete: "new-password", placeholder: "New password (min 8 chars)" });
    const revokeOthers = el("input", { type: "checkbox" });
    const savePw = async () => {
      try {
        await api("/api/me/password", {
          method: "PUT",
          body: JSON.stringify({
            ...(currentUser.has_password ? { current_password: curPw.value } : {}),
            new_password: newPw.value,
            revoke_other_sessions: revokeOthers.checked,
          }),
        });
        currentUser.has_password = true;
        toast("Password updated");
        close();
      } catch (e) { toast(e.message, true); }
    };
    kids.push(
      el("h3", { style: "margin:16px 0 8px" }, currentUser.has_password ? "Change password" : "Set a local password"),
      ...(currentUser.has_password ? [el("div", { class: "form-row" }, el("div", {}, el("label", {}, "Current password"), curPw))] : []),
      el("div", { class: "form-row" }, el("div", {}, el("label", {}, "New password"), newPw)),
      el("div", { class: "checkline", style: "margin-bottom:12px" }, el("label", {}, revokeOthers, "Sign out other devices")),
      el("div", { style: "display:flex;gap:8px;justify-content:flex-end" },
        el("button", { class: "btn", onclick: close }, "Cancel"),
        el("button", { class: "btn primary", onclick: savePw }, "Update password")),
    );
  }
  const backdrop = el("div", { class: "backdrop", onclick: (e) => { if (e.target === backdrop) close(); } },
    el("div", { class: "modal", role: "dialog", "aria-modal": "true" }, ...kids));
  document.body.append(backdrop);
}
