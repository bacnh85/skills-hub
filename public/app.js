// Skills Hub admin SPA — no build step, hash routing.
import { renderMarkdown, splitFrontmatter, wireMarkdownInteractions, copyToClipboard, scrollToMarkdownSlug } from "./markdown.js";
import { formatTime, formatTimeTooltip, formatTzLabel, formatTzOffset, browserTimeZone, listTimeZones } from "./time.js";
const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, attrs = {}, ...kids) => {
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
const mcpJson = (tok) => JSON.stringify({ mcpServers: { "skills-hub": { url: `${location.origin}/mcp`, headers: { Authorization: `Bearer ${tok}` } } } }, null, 2);
const copyBtn = (text) => el("button", {
  class: "btn small",
  onclick: () => copyToClipboard(text).then(() => toast("Copied"), () => toast("Copy failed", true)),
}, "Copy");
const tableWrap = (tbl) => el("div", { class: "table-wrap" }, tbl);
const dirOf = (path) => {
  const s = String(path ?? "");
  const i = s.lastIndexOf("/");
  return i === -1 ? "" : s.slice(0, i);
};
function segToggle(activeMode, onChange) {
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

function isAdmin() { return currentUser?.role === "admin"; }
function isEditorOrAdmin() { return currentUser?.role === "admin" || currentUser?.role === "editor"; }
function activeTz() { return currentUser?.timezone ?? null; }
const fmtTime = (v, style = "full") => formatTime(v, activeTz(), style);
const fmtTip = (v) => formatTimeTooltip(v, activeTz());
function safeNextUrl() {
  const n = new URLSearchParams(location.search).get("next");
  if (n && n.startsWith("/") && !n.startsWith("//") && !n.includes("\\")) return n;
  return null;
}

// theme toggle — the inline <head> script owns first paint; this only flips + persists
const themeBtn = document.getElementById("theme-toggle");
function setTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem("sp_theme", t);
  themeBtn.textContent = t === "dark" ? "☀️" : "🌙";
  const cmTheme = t === "dark" ? "ledger-dark" : "ledger";
  document.querySelectorAll(".CodeMirror").forEach((node) => node.CodeMirror?.setOption("theme", cmTheme));
}
themeBtn.addEventListener("click", () =>
  setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));
setTheme(document.documentElement.dataset.theme || "light");

async function api(path, opts = {}) {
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
function toast(msg, opts = {}) {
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
function confirmDialog(title, body, confirmLabel = "Confirm") {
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

const ALL_PAGES = [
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

function visiblePages() {
  const role = currentUser?.role || "viewer";
  return ALL_PAGES.filter(([, , roles]) => roles.includes(role)).map(([id, label]) => [
    id,
    id === "tokens" && role !== "admin" ? "My Tokens" : label,
  ]);
}

function pill(status) {
  const cls = ["published", "pending", "draft", "deprecated", "flag"].includes(status) ? status : "draft";
  return el("span", { class: `pill ${cls}` }, status);
}

let state = { page: "dashboard", skill: null, token: null };

// ---------- edit drafts (GitLab Web IDE model) ----------
// Edits stage automatically into localStorage and survive reload; publishing
// commits the whole draft as a new immutable version. Keyed per skill.
function draftKey(name) { return `sp_draft_${name}`; }
function loadDraft(name, baseVersionId) {
  try {
    const d = JSON.parse(localStorage.getItem(draftKey(name)) || "null");
    if (d && d.baseVersionId === baseVersionId) return d;
  } catch { /* corrupt draft: ignore */ }
  return null;
}
function saveDraft(name, baseVersionId, body, files, extra = {}) {
  localStorage.setItem(draftKey(name), JSON.stringify({ baseVersionId, body, files, savedAt: Date.now(), ...extra }));
}
function clearDraft(name) { localStorage.removeItem(draftKey(name)); }
function draftFilesChanged(d) {
  // body lives in files[SKILL.md] too — count only file rows
  return d.files?.filter((f) => f.status !== "unchanged").length || 0;
}

// ---------- CodeMirror (vendored 5.65.16, lazy) ----------
// Plain-browser builds attach to window.CodeMirror. Mode dep order:
// xml → meta → markdown → gfm → overlay; yaml → yaml-frontmatter;
// javascript, css → htmlmixed; shell, python standalone.
let cmPromise = null;
function loadCodeMirror() {
  if (window.CodeMirror) return Promise.resolve(window.CodeMirror);
  if (cmPromise) return cmPromise;
  const base = "vendor/codemirror/";
  const scripts = [
    "codemirror.js",
    "mode/xml.js", "mode/meta.js", "mode/markdown.js", "mode/gfm.js",
    "addon/overlay.js", "mode/yaml.js", "mode/yaml-frontmatter.js",
    "mode/javascript.js", "mode/css.js", "mode/htmlmixed.js",
    "mode/shell.js", "mode/python.js",
  ];
  cmPromise = (async () => {
    for (const s of scripts) await loadScript(base + s);
    return window.CodeMirror || null;
  })().catch(() => {
    cmPromise = null; // allow retry on the next editor open
    return null;
  });
  return cmPromise;
}
function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error("failed to load " + src));
    document.head.append(s);
  });
}
function modeForPath(path) {
  const ext = (path.match(/\.[a-z0-9]+$/) || [""])[0].toLowerCase();
  if (path === "SKILL.md" || ext === ".md") return "yaml-frontmatter";
  return { ".js": "text/javascript", ".mjs": "text/javascript", ".ts": "text/javascript", ".jsx": "text/javascript",
           ".json": "application/json", ".py": "python", ".sh": "shell", ".bash": "shell", ".zsh": "shell",
           ".yaml": "yaml", ".yml": "yaml", ".html": "htmlmixed", ".css": "text/css", ".xml": "xml" }[ext] || "text/plain";
}

async function signOut() {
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

function openAccountModal() {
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

function render() {
  const nav = $("#nav");
  const badge = $("#user-badge");
  nav.replaceChildren();
  if (badge) badge.replaceChildren();
  if (currentUser) {
    const pages = visiblePages();
    if (!pages.some(([id]) => id === state.page)) state.page = "dashboard";
    for (const [id, label] of pages) {
      nav.append(el("button", { "aria-current": state.page === id ? "page" : null, onclick: () => go(id) }, label));
    }
    const activeNav = nav.querySelector('[aria-current="page"]');
    if (activeNav) activeNav.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (badge) {
      badge.append(
        el("button", { class: "user-chip", type: "button", title: "Account settings", onclick: openAccountModal },
          el("span", {}, currentUser.display_name || currentUser.email || "admin"),
          el("span", { class: "role-tag" }, currentUser.role)),
        el("button", { class: "tb-btn", type: "button", onclick: signOut }, "Sign out"),
      );
    }
  }
  const app = $("#app");
  if (!currentUser) return renderLogin(app);
  if (state.editor) return viewEditor(app);
  const views = {
    dashboard: viewDashboard,
    skills: viewSkills,
    pending: viewPending,
    taxonomy: viewTaxonomy,
    tokens: viewTokens,
    sources: viewSources,
    ai: viewAi,
    users: viewUsers,
    audit: viewAudit,
    settings: viewSettings,
  };
  const view = views[state.page] || viewDashboard;
  view(app);
}

// ---------- skill editor (GitLab Web IDE model) ----------
async function viewEditor(app) {
  const name = state.editor.skill;
  app.replaceChildren(el("div", { class: "empty" }, "Opening editor…"));
  let s;
  try { s = await api(`/api/skills/${encodeURIComponent(name)}`); } catch (e) { app.replaceChildren(errorPanel(e)); return; }
  if (!s.current) { app.replaceChildren(errorPanel(new Error("skill has no current version to edit"))); return; }
  const baseVersionId = s.current_version_id;

  // draft = { baseVersionId, body: string|null, files: [{path, status, orig?, content}], semver, savedAt }
  let draft = loadDraft(name, baseVersionId);
  if (!draft) {
    const files = [{ path: "SKILL.md", status: "unchanged", orig: s.current.body, content: s.current.body }];
    for (const f of s.current.files || []) {
      let content = null;
      try { content = (await api(`/api/skills/${encodeURIComponent(name)}/versions/${baseVersionId}/files/${f.path.split("/").map(encodeURIComponent).join("/")}`)).content; } catch { /* unreadable: stays closed */ }
      files.push({ path: f.path, status: "unchanged", orig: content, content });
    }
    draft = { baseVersionId, body: null, files, semver: bumpPatch(s.current_semver) };
  }

  let active = draft.files[0];
  const stage = () => {
    // mark file statuses against orig
    for (const f of draft.files) f.status = f.content === null ? "deleted" : f.orig === null ? "added" : f.content === f.orig ? "unchanged" : "modified";
    draft.body = draft.files.find((f) => f.path === "SKILL.md")?.content ?? draft.body;
    saveDraft(name, baseVersionId, draft.body, draft.files, { semver: draft.semver });
    draw();
  };

  const dirtyCount = () => draft.files.filter((f) => f.status !== "unchanged").length;

  // rich editor: CodeMirror with line numbers + syntax highlight per file type.
  // Loaded lazily; if it fails (offline first load) we fall back to a plain textarea.
  const editorHost = el("div", { class: "editor-main" });
  let cm = null;
  let ta = null; // textarea fallback
  const syncTa = () => {
    if (cm) {
      cm.setOption("mode", modeForPath(active.path));
      cm.setValue(active.content ?? "");
      cm.setOption("readOnly", active.content === null); // deleted file: read-only blank
      cm.clearHistory();
      cm.refresh();
    } else if (ta) {
      ta.value = active.content ?? "";
      ta.disabled = active.content === null;
    }
  };
  const onInput = (v) => { active.content = v; clearTimeout(stage.t); stage.t = setTimeout(stage, 400); };

  const fileList = el("div", { class: "editor-files", role: "listbox", "aria-label": "Bundle files" });
  const semverIn = el("input", { type: "text", value: draft.semver, class: "num", style: "width:110px", "aria-label": "New version" });
  semverIn.addEventListener("change", () => { draft.semver = semverIn.value.trim() || bumpPatch(s.current_semver); saveDraft(name, baseVersionId, draft.body, draft.files, { semver: draft.semver }); });

  const newFile = () => {
    const input = el("input", { type: "text", placeholder: "references/notes.md", class: "num", style: "width:100%" });
    const add = () => {
      const p = input.value.trim().replace(/^\/+/, "");
      if (!p) return;
      if (draft.files.some((f) => f.path === p)) { toast("Already in the bundle", true); return; }
      if (p === "SKILL.md") { toast("SKILL.md is always in the bundle", true); return; }
      draft.files.push({ path: p, status: "added", orig: null, content: "" });
      active = draft.files[draft.files.length - 1];
      stage(); syncTa();
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); add(); } });
    const backdrop = el("div", { class: "backdrop", onclick: (e) => { if (e.target === backdrop) backdrop.remove(); } },
      el("div", { class: "modal", role: "dialog", "aria-modal": "true" },
        el("h2", {}, "Add a file"),
        el("p", { class: "muted" }, "Path inside the skill bundle — e.g. references/api.md, scripts/run.py, assets/logo.svg"),
        input,
        el("div", { class: "checkline", style: "justify-content:flex-end;gap:8px;margin-top:16px" },
          el("button", { class: "btn", onclick: () => backdrop.remove() }, "Cancel"),
          el("button", { class: "btn primary", onclick: add }, "Add"))));
    document.body.append(backdrop);
    input.focus();
  };

  const removeFile = () => {
    if (active.path === "SKILL.md") { toast("SKILL.md cannot be removed", true); return; }
    if (active.orig === null) { draft.files = draft.files.filter((f) => f !== active); active = draft.files[0]; stage(); syncTa(); }
    else { active.content = null; stage(); syncTa(); }
  };

  const exit = () => { state.editor = null; render(); };
  const review = () => { if (dirtyCount()) viewReview(app, name, s, draft, exit); else toast("No changes to review"); };
  const reviewBtn = el("button", { class: "btn primary", onclick: review }, "Review changes");

  const draw = () => {
    fileList.replaceChildren(...draft.files.map((f) => {
      const b = el("button", { class: `editor-file${f === active ? " active" : ""}`, role: "option", "aria-selected": f === active ? "true" : "false", onclick: () => { active = f; syncTa(); draw(); } },
        el("span", { class: "editor-file-dot", "data-status": f.status }),
        el("span", { class: "mono", style: "min-width:0;overflow:hidden;text-overflow:ellipsis" }, f.path));
      return b;
    }));
    statusChip.textContent = dirtyCount() ? `${dirtyCount()} change${dirtyCount() === 1 ? "" : "s"} staged` : "No changes";
    statusChip.className = `pill ${dirtyCount() ? "pending" : "draft"}`;
    reviewBtn.disabled = !dirtyCount();
  };
  const statusChip = el("span", { class: "pill draft" }, "No changes");

  app.replaceChildren(
    el("div", { class: "page-head" },
      el("h1", { class: "mono", style: "font-size:1.5625rem" }, name),
      el("span", { class: "muted num" }, `v${s.current_semver} → `),
      semverIn,
      statusChip,
      el("div", { class: "actions" },
        el("button", { class: "btn", onclick: exit }, "Back"),
        el("button", { class: "btn", onclick: newFile }, "Add file"),
        el("button", { class: "btn", onclick: removeFile }, active?.orig === null && active?.path !== "SKILL.md" ? "Remove file" : "Delete file"),
        reviewBtn)),
    el("div", { class: "editor-grid" },
      fileList,
      editorHost),
  );
  draw();
  loadCodeMirror().then((CM) => {
    if (!app.contains(editorHost)) return; // user navigated away while loading
    if (CM) {
      cm = CM(editorHost, {
        lineNumbers: true,
        mode: modeForPath(active.path),
        theme: document.documentElement.dataset.theme === "dark" ? "ledger-dark" : "ledger",
        lineWrapping: true,
        indentUnit: 2,
        tabSize: 2,
        viewportMargin: Infinity, // let the host scroll, not an inner box
        extraKeys: { "Alt-F": false }, // keep browser find
      });
      cm.on("change", () => onInput(cm.getValue()));
    } else {
      ta = el("textarea", { class: "editor-ta", spellcheck: "false", placeholder: "File content" });
      ta.addEventListener("input", () => onInput(ta.value));
      editorHost.append(ta);
    }
    syncTa();
    (cm ? cm.focus() : ta.focus());
  });
}

// unified-diff line calculator — no dependency, ~40 lines
function diffLines(a, b) {
  // LCS table on lines; small files only (skills are KBs)
  const A = a === null || a === undefined ? [] : String(a).split("\n");
  const B = b === null || b === undefined ? [] : String(b).split("\n");
  const n = A.length, m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ t: " ", s: A[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ t: "-", s: A[i] }); i++; }
    else { out.push({ t: "+", s: B[j] }); j++; }
  }
  while (i < n) { out.push({ t: "-", s: A[i] }); i++; }
  while (j < m) { out.push({ t: "+", s: B[j] }); j++; }
  return out;
}

function viewReview(app, name, s, draft, exitEditor) {
  const changed = draft.files.filter((f) => f.status !== "unchanged");
  const publish = async () => {
    try {
      const payload = {
        semver: draft.semver,
        body: draft.files.find((f) => f.path === "SKILL.md").content,
        files: draft.files
          .filter((f) => f.path !== "SKILL.md" && f.content !== null)
          .map((f) => ({ path: f.path, content: f.content, encoding: "utf8" })),
      };
      const r = await api(`/api/skills/${encodeURIComponent(name)}/versions`, { method: "POST", body: JSON.stringify(payload) });
      if (!r.version_id) throw new Error(r.error || "publish failed");
      clearDraft(name);
      toast(`Published v${draft.semver} (lint ${r.lint?.score ?? "—"})`);
      exitEditor();
    } catch (e) { toast(e.message, true); }
  };
  app.replaceChildren(
    el("div", { class: "page-head" },
      el("h1", { class: "mono", style: "font-size:1.5625rem" }, `Review — ${name}`),
      el("span", { class: "muted num" }, `v${s.current_semver} → v${draft.semver}`),
      el("div", { class: "actions" },
        el("button", { class: "btn", onclick: () => viewEditor(app) }, "Keep editing"),
        el("button", { class: "btn primary", onclick: publish }, `Publish v${draft.semver}`))),
    ...changed.map((f) => {
      const d = diffLines(f.orig, f.content);
      return el("div", { class: "panel diff-panel" },
        el("div", { class: "modal-head" },
          el("h2", { class: "mono", style: "margin:0;font-size:var(--fs-md)" }, f.path),
          el("span", { class: `pill ${f.status === "added" ? "published" : f.status === "deleted" ? "flag" : "pending"}` }, f.status)),
        el("pre", { class: "code diff" }, d.map((l) =>
          el("span", { class: `dl ${l.t === "+" ? "add" : l.t === "-" ? "del" : ""}` }, (l.t === " " ? " " : l.t) + " " + l.s + "\n"))));
    }),
  );
}

function bumpPatch(v) {
  const m = String(v || "0.0.0").match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? `${m[1]}.${m[2]}.${Number(m[3]) + 1}` : "0.0.1";
}

function go(page) {
  state.page = page;
  state.skill = null;
  state.token = null;
  state.editor = null;
  location.hash = page;
  render();
}

async function renderLogin(app) {
  app.replaceChildren(el("div", { class: "empty" }, "Checking sign-in options…"));
  try {
    providersCache = providersCache || (await api("/auth/providers"));
  } catch (e) {
    app.replaceChildren(errorPanel(e));
    return;
  }
  const providers = providersCache;
  const authError = new URLSearchParams(location.search).get("auth_error");
  const nextUrl = safeNextUrl();
  const afterLogin = (user) => {
    currentUser = user;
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
        providersCache = null;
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
async function viewDashboard(app) {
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

function errorPanel(e) {
  return el("div", { class: "error-banner" }, `Could not load: ${e.message}`);
}

// ---------- skills ----------
function tagChips(tags, max = Infinity) {
  const list = tags || [];
  const shown = list.slice(0, max);
  const rest = list.length - shown.length;
  return el("div", { class: "chips" },
    ...shown.map((t) => el("span", { class: "chip", title: `tag: ${t}` }, t)),
    rest > 0 ? el("span", { class: "chip more", title: list.join(", ") }, `+${rest}`) : null);
}

async function viewSkills(app) {
  if (state.skill) return viewSkillDetail(app, state.skill);
  app.replaceChildren(el("div", { class: "empty" }, "Reading the catalog…"));
  try {
    const [skills, cats, tags, sources] = await Promise.all([
      api("/api/skills"),
      api("/api/categories"),
      api("/api/tags"),
      isEditorOrAdmin() ? api("/api/sources").catch(() => []) : Promise.resolve([]),
    ]);
    const search = el("input", { type: "text", placeholder: "Filter skills…" });
    const statusFilter = el("select", {}, el("option", { value: "" }, "all statuses"), ...["published", "draft", "deprecated"].map((s) => el("option", { value: s }, s)));

    // Hermes-style left menu: categories + sources + tags, each with a live count.
    // Filters compose: one category (or all), one source (or all), any number of tags, text, status.
    let activeCat = "";
    let activeSource = "";
    const activeTags = new Set();
    // deep-link handoff from taxonomy / sources / skill detail views
    const handoffCat = sessionStorage.getItem("skills_filter_cat");
    const handoffTag = sessionStorage.getItem("skills_filter_tag");
    const handoffSource = sessionStorage.getItem("skills_filter_source");
    if (handoffCat) { activeCat = handoffCat; sessionStorage.removeItem("skills_filter_cat"); }
    if (handoffTag) { activeTags.add(handoffTag); sessionStorage.removeItem("skills_filter_tag"); }
    if (handoffSource) { activeSource = handoffSource; sessionStorage.removeItem("skills_filter_source"); }
    const matchesBase = (s) => {
      const q = search.value.toLowerCase();
      return (!q || s.name.toLowerCase().includes(q) || (s.tags || []).some((t) => t.includes(q)) || (s.source_author || "").toLowerCase().includes(q)) &&
        (!statusFilter.value || s.status === statusFilter.value);
    };
    const catCount = (id) => skills.filter((s) => String(s.category_id) === String(id) && matchesBase(s)).length;
    const sourceCount = (id) => skills.filter((s) => String(s.source_id) === String(id) && matchesBase(s)).length;
    const menu = el("nav", { class: "side-menu", "aria-label": "Browse by category, source, or tag" });
    const drawMenu = () => {
      const catBtn = (label, value, count) =>
        el("button", { class: `side-link${activeCat === value ? " on" : ""}`, title: label, "aria-pressed": activeCat === value ? "true" : "false", onclick: () => { activeCat = activeCat === value ? "" : value; drawMenu(); draw(); } },
          el("span", {}, label), el("span", { class: "side-count num" }, String(count)));
      const srcBtn = (s) => {
        const label = s.author ? `${s.author}` : s.url;
        return el("button", { class: `side-link${activeSource === String(s.id) ? " on" : ""}`, title: s.url, "aria-pressed": activeSource === String(s.id) ? "true" : "false", onclick: () => { activeSource = activeSource === String(s.id) ? "" : String(s.id); drawMenu(); draw(); } },
          el("span", {}, label), el("span", { class: "side-count num" }, String(sourceCount(s.id))));
      };
      const sourceNodes = sources.length > 0
        ? [el("div", { class: "side-head" }, "Sources"), ...sources.map(srcBtn)]
        : [];
      menu.replaceChildren(
        el("div", { class: "side-head" }, "Categories"),
        catBtn("All skills", "", skills.filter(matchesBase).length),
        ...cats.map((c) => catBtn(c.name, String(c.id), catCount(c.id))),
        ...sourceNodes,
        el("div", { class: "side-head" }, "Tags"),
        ...tags.filter((t) => t.skill_count > 0).map((t) =>
          el("button", { class: `side-link${activeTags.has(t.name) ? " on" : ""}`, title: t.name, "aria-pressed": activeTags.has(t.name) ? "true" : "false", onclick: () => { activeTags.has(t.name) ? activeTags.delete(t.name) : activeTags.add(t.name); drawMenu(); draw(); } },
            el("span", {}, t.name), el("span", { class: "side-count num" }, String(t.skill_count)))),
      );
    };

    const tableBody = el("tbody");
    const selected = new Set();
    const deleteBtn = el("button", { class: "btn small danger", style: "display:none", onclick: deleteSelected });
    const selCount = el("span", { class: "muted", style: "display:none;font-size:var(--fs-sm)" });
    const syncDeleteBtn = () => {
      const n = selected.size;
      deleteBtn.style.display = n ? "" : "none";
      selCount.style.display = n ? "" : "none";
      if (n) selCount.textContent = `${n} selected`;
      deleteBtn.textContent = n === 1 ? "Delete 1 skill" : `Delete ${n} skills`;
    };
    // undo > confirm: deletion stays reversible for 8s, then permanent (NN/g)
    async function deleteSelected() {
      const n = selected.size;
      try {
        const r = await api("/api/skills/delete-batch", { method: "POST", body: JSON.stringify({ names: [...selected] }) });
        selected.clear();
        render();
        toast(`Deleted ${r.deleted} skill${r.deleted === 1 ? "" : "s"}`, {
          action: "Undo", onAction: async () => {
            try {
              const u = await api("/api/skills/undo-delete", { method: "POST", body: JSON.stringify({ undo_id: r.undo_id }) });
              toast(u.skipped.length ? `Restored ${u.restored.length}; ${u.skipped.join(", ")} was recreated meanwhile` : `Restored ${u.restored.join(", ")}`);
              render();
            } catch (e2) { toast(e2.message, true); }
          },
        });
      } catch (e) { toast(e.message, true); }
    }

    const canEdit = isEditorOrAdmin();
    const colCount = canEdit ? 7 : 5;
    const draw = () => {
      const rows = skills.filter((s) =>
        matchesBase(s) &&
        (!activeCat || String(s.category_id) === activeCat) &&
        (!activeSource || String(s.source_id) === activeSource) &&
        (activeTags.size === 0 || [...activeTags].every((t) => (s.tags || []).includes(t))));
      if (rows.length === 0) {
        tableBody.replaceChildren(
          el("tr", {}, el("td", { colspan: colCount },
            el("div", { class: "empty" }, el("strong", {}, "No skills match"), "Adjust the filters, or create a skill or import a repo."))),
        );
        return;
      }
      // grouped by category: flat rows lose the filing, a category order keeps related skills together
      const byCat = new Map();
      for (const r of rows) {
        const key = r.category || "Uncategorized";
        if (!byCat.has(key)) byCat.set(key, []);
        byCat.get(key).push(r);
      }
      const ordered = [...byCat.entries()].sort((a, b) => (a[0] === "Uncategorized") - (b[0] === "Uncategorized") || a[0].localeCompare(b[0]));
      const out = [];
      for (const [cat, items] of ordered) {
        out.push(el("tr", { class: "group-row" }, el("td", { colspan: colCount },
          el("span", { class: "group-label" }, cat),
          el("span", { class: "muted" }, ` ${items.length} skill${items.length === 1 ? "" : "s"}`))));
        for (const [i, s] of items.entries()) {
          const open = () => { state.skill = s.name; render(); };
          const box = el("input", { type: "checkbox", "aria-label": `Select ${s.name}`, checked: selected.has(s.name) ? true : null });
          box.addEventListener("click", (e) => e.stopPropagation());
          box.addEventListener("change", () => { box.checked ? selected.add(s.name) : selected.delete(s.name); syncDeleteBtn(); });
          const del = el("button", { class: "row-del", title: `Delete ${s.name}`, "aria-label": `Delete ${s.name}`, onclick: async (e) => {
            e.stopPropagation();
            try {
              const r = await api(`/api/skills/${encodeURIComponent(s.name)}`, { method: "DELETE", body: "{}" });
              render();
              toast(`Deleted ${s.name}`, {
                action: "Undo", onAction: async () => {
                  try {
                    await api("/api/skills/undo-delete", { method: "POST", body: JSON.stringify({ undo_id: r.undo_id }) });
                    toast(`Restored ${s.name}`);
                    render();
                  } catch (e2) { toast(e2.message, true); }
                },
              });
            } catch (e2) { toast(e2.message, true); }
          } }, "✕");
          out.push(el("tr", { class: "row", tabindex: "0", onclick: open, onkeydown: (e) => { if (e.key === "Enter") open(); } },
            canEdit ? el("td", { class: "cell-check" }, box) : null,
            el("td", { class: "name-cell" },
              el("span", { class: "name" },
                el("span", { class: "name-text", title: s.name }, s.name),
                s.upstream_status === "removed" ? el("span", { class: "pill flag", title: "Removed from upstream source" }, "removed upstream") : null,
                s.local_modified ? el("span", { class: "pill pending", title: "Locally edited since last upstream sync" }, "local edits") : null),
              s.description ? el("span", { class: "row-desc", title: s.description }, s.description) : null),
            el("td", { class: "tags-cell hide-md" }, tagChips(s.tags || [], 2)),
            el("td", { class: "num col-ver hide-sm cell-trunc", title: s.current_semver || "" }, s.current_semver || "—"),
            el("td", { class: "col-status" }, pill(s.status)),
            el("td", { class: "num col-upd right hide-sm", title: s.updated_at ? fmtTip(s.updated_at) : "" }, s.updated_at ? fmtTime(s.updated_at, "date") : ""),
            canEdit ? el("td", { class: "col-act" }, del) : null));
        }
      }
      tableBody.replaceChildren(...out);
      syncDeleteBtn();
    };
    search.addEventListener("input", () => { drawMenu(); draw(); });
    statusFilter.addEventListener("change", () => { drawMenu(); draw(); });
    drawMenu();
    draw();

    app.replaceChildren(
      el("div", { class: "page-head" }, el("h1", {}, "Skills"), el("span", { class: "count" }, `${skills.length} records`),
        el("div", { class: "actions" }, ...(canEdit ? [deleteBtn, selCount, el("button", { class: "btn primary", onclick: () => newSkillDialog(cats) }, "New skill")] : []))),
      el("div", { class: "split-menu" },
        menu,
        el("div", {},
          el("div", { class: "toolbar" }, search, statusFilter),
          tableWrap(el("table", { class: "ledger skills-table" },
            el("thead", {}, el("tr", {},
              canEdit ? el("th", { class: "cell-check" }) : null,
              el("th", {}, "Skill"),
              el("th", { class: "tags-cell hide-md" }, "Tags"),
              el("th", { class: "col-ver hide-sm" }, "Version"),
              el("th", { class: "col-status" }, "Status"),
              el("th", { class: "col-upd right hide-sm" }, "Updated"),
              canEdit ? el("th", { class: "col-act" }, "") : null)),
            tableBody)))),
    );
  } catch (e) { app.replaceChildren(errorPanel(e)); }
}

function newSkillDialog(cats) {
  const name = el("input", { type: "text", placeholder: "pdf-report" });
  const desc = el("input", { type: "text", placeholder: "What it does. Use when …" });
  const body = el("textarea", { placeholder: "# Instructions\n\n1. …" });
  const cat = el("select", {}, el("option", { value: "" }, "uncategorized"), ...cats.map((c) => el("option", { value: c.id }, c.name)));
  const tagsIn = el("input", { type: "text", placeholder: "pdf, reporting, onboarding" });
  const ver = el("input", { type: "text", value: "0.1.0" });
  const close = () => backdrop.remove();
  const save = async () => {
    try {
      await api("/api/skills", { method: "POST", body: JSON.stringify({
        name: name.value.trim(), description: desc.value.trim(), body: body.value,
        category_id: cat.value ? Number(cat.value) : null, semver: ver.value.trim() || "0.1.0", publish: true,
      }) });
      const tagList = tagsIn.value.split(",").map((t) => t.trim()).filter(Boolean);
      if (tagList.length) await api(`/api/skills/${encodeURIComponent(name.value.trim())}`, { method: "PATCH", body: JSON.stringify({ tags: tagList }) });
      close(); toast(`Skill '${name.value.trim()}' created`); render();
    } catch (e) { toast(e.message, true); }
  };
  const backdrop = el("div", { class: "backdrop", onclick: (e) => { if (e.target === backdrop) close(); } },
    el("div", { class: "modal" },
      el("h2", { style: "margin-bottom:16px" }, "New skill"),
      el("div", { class: "form-row" }, el("div", {}, el("label", {}, "Name"), name), el("div", {}, el("label", {}, "Version"), ver)),
      el("div", { class: "form-row" }, el("div", {}, el("label", {}, "Description"), desc)),
      el("div", { class: "form-row" }, el("div", {}, el("label", {}, "Tags (comma-separated)"), tagsIn)),
      el("div", { class: "form-row" }, el("div", {}, el("label", {}, "Category"), cat)),
      el("div", { class: "form-row" }, el("div", {}, el("label", {}, "SKILL.md body"), body)),
      el("div", { class: "checkline", style: "justify-content:flex-end;gap:8px" },
        el("button", { class: "btn", onclick: close }, "Cancel"),
        el("button", { class: "btn primary", onclick: save }, "Publish")),
    ));
  document.body.append(backdrop);
  name.focus();
}

async function viewSkillDetail(app, name) {
  app.replaceChildren(el("div", { class: "empty" }, "Reading record…"));
  try {
    const s = await api(`/api/skills/${encodeURIComponent(name)}`);
    const cats = await api("/api/categories");
    const catSel = el("select", isEditorOrAdmin() ? {} : { disabled: true }, el("option", { value: "" }, "uncategorized"), ...cats.map((c) => el("option", { value: c.id, selected: c.id === s.category_id }, c.name)));
    catSel.addEventListener("change", async () => {
      await api(`/api/skills/${encodeURIComponent(name)}`, { method: "PATCH", body: JSON.stringify({ category_id: catSel.value ? Number(catSel.value) : null }) });
      toast("Category updated"); render();
    });
    const statusSel = el("select", isEditorOrAdmin() ? {} : { disabled: true }, ...["draft", "published", "deprecated"].map((st) => el("option", { value: st, selected: st === s.status }, st)));
    statusSel.addEventListener("change", async () => {
      await api(`/api/skills/${encodeURIComponent(name)}`, { method: "PATCH", body: JSON.stringify({ status: statusSel.value }) });
      toast("Status updated"); render();
    });
    const tagsIn = el("input", { type: "text", value: (s.tags || []).join(", "), placeholder: "pdf, reporting", ...(isEditorOrAdmin() ? {} : { disabled: true }) });
    const saveTags = async () => {
      await api(`/api/skills/${encodeURIComponent(name)}`, { method: "PATCH", body: JSON.stringify({ tags: tagsIn.value.split(",").map((t) => t.trim()).filter(Boolean) }) });
      toast("Tags saved");
    };
    tagsIn.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); saveTags(); } });

    const versionRows = s.versions.map((v, i) => el("tr", { class: "row" },
      el("td", { class: "idx" }, String(i + 1).padStart(2, "0")),
      el("td", { class: "name cell-trunc", title: v.semver }, v.semver),
      el("td", {}, pill(v.status)),
      el("td", { class: "num hide-sm cell-trunc" }, `lint ${v.lint_score}`),
      el("td", { class: "muted hide-sm hide-split-narrow cell-trunc" }, v.author_kind),
      el("td", { class: "right" },
        v.status === "pending" && isAdmin() ? el("div", { class: "row-actions" },
          el("button", { class: "btn small primary", onclick: async () => { await api(`/api/versions/${v.id}/approve`, { method: "POST", body: "{}" }); toast(`Approved ${v.semver}`); render(); } }, "Approve"),
          el("button", { class: "btn small danger", onclick: async () => { await api(`/api/versions/${v.id}/reject`, { method: "POST", body: "{}" }); toast(`Rejected ${v.semver}`); render(); } }, "Reject"),
        ) : v.id === s.current_version_id ? el("span", { class: "pill published" }, "current") : "")));

    const nodes = [
      el("div", { class: "page-head" },
        el("h1", { class: "mono", style: "font-size:1.5625rem" }, s.name),
        pill(s.status),
        s.upstream_status === "removed" ? el("span", { class: "pill flag" }, "removed upstream") : null,
        s.local_modified ? el("span", { class: "pill pending" }, "local edits") : null,
        el("div", { class: "actions" },
          isEditorOrAdmin() && s.source_id && (isAdmin() || s.source_record?.kind !== "local") ? el("button", { class: "btn", onclick: async () => {
            try {
              const r = await api(`/api/skills/${encodeURIComponent(name)}/sync`, { method: "POST", body: "{}" });
              const it = r.item || {};
              const msg = it.action === "skipped"
                ? `${name} is already up to date`
                : it.pending
                  ? `${name} ${it.semver || ""} queued for review`
                  : `${name}: ${it.action}${it.semver ? " " + it.semver : ""}`;
              toast(msg, it.action === "error" || it.action === "conflict");
              render();
            } catch (e) { toast(e.message, true); }
          } }, "Sync from upstream") : null,
          isEditorOrAdmin() ? el("button", { class: "btn primary", onclick: () => { state.editor = { skill: name }; render(); } }, "Edit") : null,
          el("button", { class: "btn", onclick: () => go("skills") }, "Back to skills"))),
    ];
    if (s.upstream_status === "removed") {
      nodes.push(el("div", { class: "error-banner" }, "Removed upstream: this skill was no longer found in its tracked source. It has been kept locally for review."));
    }
    if (s.local_modified) {
      nodes.push(el("div", { class: "notice" }, "Locally modified since the last upstream sync. Future upstream updates will land in Pending for review instead of overwriting your edits."));
    }
    const draft = s.current ? loadDraft(name, s.current_version_id) : null;
    if (draft) {
      const when = draft.savedAt ? fmtTime(draft.savedAt, "full") : "earlier";
      nodes.push(el("div", { class: "draft-banner", role: "status" },
        el("span", {}, `Unpublished draft from ${when} — ${draftFilesChanged(draft)} file change${draftFilesChanged(draft) === 1 ? "" : "s"} staged in this browser.`),
        el("div", { class: "actions" },
          el("button", { class: "btn small primary", onclick: () => { state.editor = { skill: name }; render(); } }, "Resume editing"),
          el("button", { class: "btn small danger", onclick: async () => {
            if (!(await confirmDialog(`Discard the draft for '${name}'?`, "Your staged changes are removed from this browser. The published skill is untouched.", "Discard draft"))) return;
            clearDraft(name); toast("Draft discarded"); render();
          } }, "Discard"))));
    }
    if (s.security_flags?.length) {
      nodes.push(el("div", { class: "error-banner" }, "Security review required: " + s.security_flags.join(" · ")));
    }
    const safeHttpUrl = (u) => typeof u === "string" && /^https?:\/\//i.test(u);
    const kvRows = [
      el("dt", {}, "Source"),
      el("dd", {}, s.source_record
        ? el("span", {},
            isEditorOrAdmin()
              ? el("button", { class: "btn small", onclick: () => { go("sources"); } }, s.source_record.author || s.source_record.url)
              : (s.source_record.author || s.source_record.url),
            " ",
            el("span", { class: "muted" }, `(${s.source})`))
        : s.source),
    ];
    if (s.source_record?.author) {
      kvRows.push(el("dt", {}, "Author"), el("dd", { class: "mono" }, s.source_record.author));
    }
    if (s.upstream_url || s.upstream_path) {
      kvRows.push(
        el("dt", {}, "Upstream"),
        el("dd", { class: "mono" },
          safeHttpUrl(s.upstream_url)
            ? el("a", { href: s.upstream_url, target: "_blank", rel: "noopener noreferrer" }, s.upstream_path || s.upstream_url)
            : (s.upstream_path || s.upstream_url)),
      );
    }
    if (s.upstream_commit) {
      kvRows.push(el("dt", {}, "Synced commit"), el("dd", { class: "mono" }, String(s.upstream_commit).slice(0, 12)));
    }
    kvRows.push(
      el("dt", {}, "Current version"), el("dd", {}, s.current_semver || "—"),
      el("dt", {}, "Created"), el("dd", { title: fmtTip(s.created_at) }, fmtTime(s.created_at, "full")),
      el("dt", {}, "Updated"), el("dd", { title: fmtTip(s.updated_at) }, fmtTime(s.updated_at, "full")),
    );
    app.replaceChildren(
      ...nodes,
      el("div", { class: "split" },
        el("div", { class: "panel" },
          el("h2", {}, "Record"),
          el("dl", { class: "kv" }, ...kvRows),
          el("div", { class: "form-row", style: "margin-top:24px" }, el("div", {}, el("label", {}, "Category"), catSel)),
          el("div", { class: "form-row" }, el("div", {}, el("label", {}, "Tags"), el("div", { class: "tagline" }, tagsIn, isEditorOrAdmin() ? el("button", { class: "btn small", onclick: saveTags }, "Save") : null))),
          el("div", { class: "form-row" }, el("div", {}, el("label", {}, "Status"), statusSel)),
        ),
        el("div", { class: "panel" },
          el("h2", {}, "Versions"),
          tableWrap(el("table", { class: "ledger compact tbl-versions" },
            el("thead", {}, el("tr", {}, el("th", { class: "idx" }, ""), el("th", {}, "Version"), el("th", {}, "State"), el("th", { class: "hide-sm" }, "Lint"), el("th", { class: "hide-sm hide-split-narrow" }, "Author"), el("th", { class: "right" }, ""))),
            el("tbody", {}, ...versionRows)))),
      ),
    );
    if (s.current) {
      const files = s.current.files || [];
      const metaParts = [];
      if (files.length) {
        metaParts.push(el("h2", {}, "Bundled files"));
        metaParts.push(tableWrap(el("table", { class: "ledger compact tbl-files" },
          el("thead", {}, el("tr", {}, el("th", {}, "File"), el("th", { class: "right" }, "Size"), el("th", { class: "right hide-sm" }, "SHA-256"))),
          el("tbody", {}, ...files.map((f) =>
            el("tr", { class: "row", tabindex: "0", onclick: () => openFileViewer(name, s.current_version_id, f, files), onkeydown: (e) => { if (e.key === "Enter") openFileViewer(name, s.current_version_id, f, files); } },
              el("td", { class: "name cell-trunc", title: f.path }, f.path),
              el("td", { class: "num right" }, f.size + " B"),
              el("td", { class: "num right hide-sm cell-trunc", title: f.sha256 }, f.sha256.slice(0, 12) + "…")))))));
      }
      if (s.current.lint_report?.length) {
        metaParts.push(el(metaParts.length ? "h3" : "h2", {}, "Lint report"));
        metaParts.push(tableWrap(el("table", { class: "ledger compact tbl-lint" },
          el("thead", {}, el("tr", {}, el("th", {}, "Level"), el("th", {}, "Field"), el("th", {}, "Message"))),
          el("tbody", {}, ...s.current.lint_report.map((d) =>
            el("tr", {},
              el("td", {}, pill(d.level === "error" ? "flag" : "pending")),
              el("td", { class: "name cell-trunc", title: d.field || "" }, d.field || "—"),
              el("td", { class: "wrap-cell" }, d.message)))))));
      }
      if (metaParts.length) {
        app.append(el("div", { class: "panel" }, ...metaParts));
      }

      const mdHost = el("div", { class: "md-host" });
      let instructionsPanel = null;
      const onOpenSkillDoc = (targetSlug) => {
        if (targetSlug && scrollToMarkdownSlug(mdHost, targetSlug)) return;
        const reduce = matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        instructionsPanel?.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
      };
      const drawInstructions = (mode) => {
        if (mode === "raw") {
          mdHost.replaceChildren(el("pre", { class: "code instructions-pre" }, s.current.body));
          return;
        }
        if (!String(s.current.body || "").trim()) {
          mdHost.replaceChildren(el("div", { class: "empty" }, "No instructions."));
          return;
        }
        const mdEl = el("div", {
          class: "md md-doc",
          html: renderMarkdown(s.current.body, {
            bundledFiles: files.map((f) => f.path),
            baseDir: "",
          }),
        });
        wireMarkdownInteractions(mdEl, {
          onOpenFile: (path, targetSlug) => {
            const target = files.find((f) => f.path === path);
            if (target) openFileViewer(name, s.current_version_id, target, files, { targetSlug, onOpenSkillDoc });
          },
          onCopy: () => toast("Copied"),
          onCopyError: () => toast("Copy failed", true),
        });
        mdHost.replaceChildren(mdEl);
      };
      drawInstructions("rendered");
      instructionsPanel = el("div", { class: "panel" },
        el("div", { class: "md-panel-head" },
          el("h2", {}, "Instructions"),
          el("div", { class: "md-panel-actions" },
            segToggle("rendered", drawInstructions),
            copyBtn(s.current.body))),
        mdHost);
      app.append(instructionsPanel);
    }
  } catch (e) { app.replaceChildren(errorPanel(e), el("button", { class: "btn", onclick: () => go("skills") }, "Back")); }
}

// view one bundled file (read-only, from the current version)
let fileViewerReqId = 0;
async function openFileViewer(name, versionId, f, allFiles = [], opts = {}) {
  const reqId = ++fileViewerReqId;
  const opener = opts.opener ?? document.activeElement;
  let data;
  try { data = await api(`/api/skills/${encodeURIComponent(name)}/versions/${versionId}/files/${f.path.split("/").map(encodeURIComponent).join("/")}`); }
  catch (e) {
    if (reqId === fileViewerReqId) toast(e.message, true);
    return;
  }
  if (reqId !== fileViewerReqId) return;

  // Close the previous file modal only after the next file finishes loading (no flicker or lost modal on error).
  if (opts.replaceBackdrop) {
    opts.replaceBackdrop._cleanup?.();
  } else {
    document.querySelectorAll(".backdrop.file-viewer-backdrop").forEach((b) => b._cleanup?.());
  }

  let closed = false;
  const onKey = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  };
  const cleanup = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKey);
    backdrop.remove();
  };
  const close = () => {
    cleanup();
    if (opener && typeof opener.focus === "function" && document.body.contains(opener)) {
      opener.focus();
    }
  };

  const sizeLabel = `${data.size ?? f.size ?? 0} B`;
  const closeBtn = el("button", { class: "btn small", onclick: close }, "Close");
  const isMd = /\.md$/i.test(f.path);

  if (!isMd) {
    const body = el("pre", { class: "code", style: "margin:0;max-height:60vh;overflow:auto" }, data.content);
    var backdrop = el("div", { class: "backdrop file-viewer-backdrop", onclick: (e) => { if (e.target === backdrop) close(); } },
      el("div", { class: "modal modal-wide", role: "dialog", "aria-modal": "true", "aria-label": f.path },
        el("div", { class: "modal-head" },
          el("h2", { class: "mono", style: "margin:0;font-size:var(--fs-md)" }, f.path),
          el("span", { class: "muted num" }, sizeLabel),
          closeBtn),
        body));
    backdrop._cleanup = cleanup;
    document.addEventListener("keydown", onKey);
    document.body.append(backdrop);
    closeBtn.focus();
    // read-only CodeMirror: same highlight + line numbers as the editor
    loadCodeMirror().then((CM) => {
      if (!CM || !document.body.contains(backdrop)) return;
      const host = el("div");
      body.replaceWith(host);
      CM(host, {
        value: data.content,
        mode: modeForPath(f.path),
        theme: document.documentElement.dataset.theme === "dark" ? "ledger-dark" : "ledger",
        lineNumbers: true,
        lineWrapping: true,
        readOnly: true,
      });
    });
    return;
  }

  const { frontmatter, body: mdBody } = splitFrontmatter(data.content);
  const renderedKids = [];
  if (frontmatter?.length) {
    renderedKids.push(el("dl", { class: "kv md-frontmatter" },
      ...frontmatter.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)])));
  }
  const mdEl = el("div", {
    class: "md md-doc",
    html: renderMarkdown(mdBody, {
      bundledFiles: [...allFiles.map((x) => x.path), "SKILL.md"],
      baseDir: dirOf(f.path),
    }),
  });
  wireMarkdownInteractions(mdEl, {
    onOpenFile: (path, targetSlug) => {
      if (path === "SKILL.md") {
        close();
        opts.onOpenSkillDoc?.(targetSlug);
        return;
      }
      const target = allFiles.find((x) => x.path === path);
      if (target) {
        openFileViewer(name, versionId, target, allFiles, {
          targetSlug,
          replaceBackdrop: backdrop,
          opener,
          onOpenSkillDoc: opts.onOpenSkillDoc,
        });
      }
    },
    onCopy: () => toast("Copied"),
    onCopyError: () => toast("Copy failed", true),
  });
  renderedKids.push(mdEl);
  const renderedView = el("div", { class: "modal-md-body" }, ...renderedKids);

  let rawView = null;
  let cmInstance = null;
  let cmLoading = false;
  const host = el("div", {}, renderedView);
  const ensureRawView = () => {
    if (!rawView) {
      const pre = el("pre", { class: "code", style: "margin:0;max-height:60vh;overflow:auto" }, data.content);
      rawView = el("div", {}, pre);
    }
    if (!cmInstance && !cmLoading) {
      cmLoading = true;
      loadCodeMirror().then((CM) => {
        cmLoading = false;
        if (!CM || !document.body.contains(backdrop)) return;
        const cmHost = el("div");
        rawView.replaceChildren(cmHost);
        cmInstance = CM(cmHost, {
          value: data.content,
          mode: modeForPath(f.path),
          theme: document.documentElement.dataset.theme === "dark" ? "ledger-dark" : "ledger",
          lineNumbers: true,
          lineWrapping: true,
          readOnly: true,
        });
        if (host.contains(rawView)) {
          requestAnimationFrame(() => cmInstance.refresh());
        }
      });
    }
    return rawView;
  };

  const drawMode = (mode) => {
    if (mode === "raw") {
      host.replaceChildren(ensureRawView());
      requestAnimationFrame(() => cmInstance?.refresh());
    } else {
      host.replaceChildren(renderedView);
    }
  };

  var backdrop = el("div", { class: "backdrop file-viewer-backdrop", onclick: (e) => { if (e.target === backdrop) close(); } },
    el("div", { class: "modal modal-wide", role: "dialog", "aria-modal": "true", "aria-label": f.path },
      el("div", { class: "modal-head" },
        el("h2", { class: "mono", style: "margin:0;font-size:var(--fs-md)" }, f.path),
        el("span", { class: "muted num" }, sizeLabel),
        el("div", { class: "md-panel-actions" },
          segToggle("rendered", drawMode),
          copyBtn(data.content),
          closeBtn)),
      host));
  backdrop._cleanup = cleanup;
  document.addEventListener("keydown", onKey);
  document.body.append(backdrop);
  closeBtn.focus();
  if (opts.targetSlug) {
    requestAnimationFrame(() => scrollToMarkdownSlug(mdEl, opts.targetSlug));
  }
}

// ---------- pending ----------
async function viewPending(app) {
  app.replaceChildren(el("div", { class: "empty" }, "Reading queue…"));
  try {
    const rows = await api("/api/versions/pending");
    app.replaceChildren(
      el("div", { class: "page-head" }, el("h1", {}, "Pending approval"), el("span", { class: "count" }, `${rows.length} waiting`)),
      rows.length === 0
        ? el("div", { class: "panel" }, el("div", { class: "empty" }, el("strong", {}, "Queue is clear"), "Versions written by client tokens land here before agents can see them."))
        : el("div", { class: "table-wrap" }, el("table", { class: "ledger compact tbl-pending" },
            el("thead", {}, el("tr", {}, el("th", { class: "idx" }, ""), el("th", {}, "Skill"), el("th", {}, "Version"), el("th", { class: "hide-sm" }, "Author token"), el("th", { class: "hide-sm right" }, "Lint"), el("th", { class: "right" }, "Actions"))),
            el("tbody", {}, ...rows.map((r, i) => {
              const openSkill = () => { state.skill = r.skill; state.page = "skills"; render(); };
              return el("tr", {},
                el("td", { class: "idx" }, String(i + 1).padStart(2, "0")),
                el("td", { class: "name cell-trunc", title: r.skill, style: "cursor:pointer", tabindex: "0", onclick: openSkill, onkeydown: (e) => { if (e.key === "Enter") openSkill(); } }, r.skill),
                el("td", { class: "num cell-trunc", title: r.semver }, r.semver),
                el("td", { class: "muted hide-sm cell-trunc", title: r.token_name || "" }, r.token_name || "—"),
                el("td", { class: "num hide-sm right" }, String(r.lint_score)),
                el("td", { class: "right" }, el("div", { class: "row-actions" },
                  el("button", { class: "btn small primary", onclick: async () => { await api(`/api/versions/${r.id}/approve`, { method: "POST", body: "{}" }); toast(`Approved ${r.skill} ${r.semver}`); render(); } }, "Approve"),
                  el("button", { class: "btn small danger", onclick: async () => { await api(`/api/versions/${r.id}/reject`, { method: "POST", body: "{}" }); toast(`Rejected ${r.skill} ${r.semver}`); render(); } }, "Reject"))));
            })))));
  } catch (e) { app.replaceChildren(errorPanel(e)); }
}

// ---------- taxonomy: categories + collections + tags, one aligned system ----------
async function viewTaxonomy(app) {
  app.replaceChildren(el("div", { class: "empty" }, "Reading taxonomy…"));
  try {
    const [cats, cols, tags, skills] = await Promise.all([api("/api/categories"), api("/api/collections"), api("/api/tags"), api("/api/skills")]);
    const nameOf = (id) => skills.find((s) => s.id === id)?.name || `#${id}`;
    // deep link into the Skills view with this grouping preselected
    const openCat = (id) => { sessionStorage.setItem("skills_filter_cat", String(id)); location.hash = "skills"; };
    const openTag = (t) => { sessionStorage.setItem("skills_filter_tag", t); location.hash = "skills"; };

    const catName = el("input", { type: "text", placeholder: "backend" });
    const addCat = async () => {
      try { await api("/api/categories", { method: "POST", body: JSON.stringify({ name: catName.value.trim() }) }); catName.value = ""; toast("Category added"); render(); }
      catch (e) { toast(e.message, true); }
    };
    const colName = el("input", { type: "text", placeholder: "onboarding-pack" });
    const addCol = async () => {
      try { await api("/api/collections", { method: "POST", body: JSON.stringify({ name: colName.value.trim() }) }); colName.value = ""; toast("Collection added"); render(); }
      catch (e) { toast(e.message, true); }
    };
    const tagName = el("input", { type: "text", placeholder: "pdf" });
    const addTag = async () => {
      try { await api("/api/tags", { method: "POST", body: JSON.stringify({ name: tagName.value.trim() }) }); tagName.value = ""; toast("Tag added"); render(); }
      catch (e) { toast(e.message, true); }
    };

    // a category's member chips, aligned under the same anatomy as collections
    const catMembers = (c) => skills.filter((s) => s.category_id === c.id);
    const memberChips = (items, max = 4) => items.length
      ? el("td", { class: "col-desc" }, el("div", { class: "chips" }, ...items.slice(0, max).map((s) => el("button", { class: "chip link", title: s.name, onclick: () => { state.skill = s.name; state.page = "skills"; location.hash = "skills"; render(); } }, s.name)), items.length > max ? el("span", { class: "chip more", title: items.map((s) => s.name).join(", ") }, `+${items.length - max}`) : ""))
      : el("td", { class: "col-desc muted" }, "—");
    const countCell = (n, onclick, title) => el("td", { class: "num right" },
      onclick && n > 0
        ? el("button", { class: "count-link num", onclick, title: title || `View the ${n} skill${n === 1 ? "" : "s"}` }, `${n} skill${n === 1 ? "" : "s"}`)
        : el("span", { class: "num muted" }, `${n} skill${n === 1 ? "" : "s"}`));

    const catRow = (c, i) => {
      const items = catMembers(c);
      return el("tr", {},
        el("td", { class: "idx" }, String(i + 1).padStart(2, "0")),
        el("td", { class: "name", title: c.name }, c.name),
        memberChips(items, 3),
        countCell(items.length, () => openCat(c.id)));
    };
    const colRow = (c, i) => el("tr", {},
      el("td", { class: "idx" }, String(i + 1).padStart(2, "0")),
      el("td", { class: "name", title: c.name }, c.name),
      memberChips(c.skill_ids.map((id) => ({ id, name: nameOf(id) })), 1),
      countCell(c.skill_ids.length));
    const tagRow = (t, i) => el("tr", {},
      el("td", { class: "idx" }, String(i + 1).padStart(2, "0")),
      el("td", {}, el("button", { class: "chip link", title: t.name, onclick: () => openTag(t.name) }, t.name)),
      memberChips(skills.filter((s) => (s.tags || []).includes(t.name)).map((s) => ({ id: s.id, name: s.name })), 1),
      countCell(t.skill_count, () => openTag(t.name)));

    app.replaceChildren(
      el("div", { class: "page-head" }, el("h1", {}, "Taxonomy"), el("span", { class: "count" }, "the units you file and assign skills with")),
      el("div", { class: "panel" },
        el("h2", {}, "Categories"),
        el("p", { class: "muted", style: "margin:4px 0 16px" }, "The filing system — every skill sits in exactly one category. Assigning a category to a token grants all of its skills."),
        isEditorOrAdmin() ? el("div", { class: "form-row" }, el("div", {}, el("label", {}, "New category"), catName), el("button", { class: "btn primary", onclick: addCat }, "Add")) : null,
        cats.length === 0 ? el("div", { class: "empty" }, el("strong", {}, "No categories yet"), "Add one above, or let the AI desk sort skills for you.") :
        tableWrap(el("table", { class: "ledger fixed" },
          el("thead", {}, el("tr", {}, el("th", { class: "idx" }, ""), el("th", {}, "Category"), el("th", { class: "col-desc" }, "Skills"), el("th", { class: "right" }, "Count"))),
          el("tbody", {}, ...cats.map(catRow))))),
      el("div", { class: "split" },
        el("div", { class: "panel" }, el("h2", {}, "Collections"),
          el("p", { class: "muted", style: "margin:4px 0 16px" }, "Named bundles across categories — assign a whole pack to a token as one unit, or serve it as a single .tgz archive."),
          isEditorOrAdmin() ? el("div", { class: "form-row" }, el("div", {}, el("label", {}, "New collection"), colName), el("button", { class: "btn primary", onclick: addCol }, "Add")) : null,
          cols.length === 0 ? el("div", { class: "empty" }, el("strong", {}, "No collections yet"), "A collection is a named bundle of skills you assign as one unit.") :
          tableWrap(el("table", { class: "ledger fixed" },
            el("thead", {}, el("tr", {}, el("th", { class: "idx" }, ""), el("th", {}, "Collection"), el("th", { class: "col-desc" }, "Skills"), el("th", { class: "right" }, "Count"))),
            el("tbody", {}, ...cols.map(colRow))))),
        el("div", { class: "panel" }, el("h2", {}, "Tags"),
          el("p", { class: "muted", style: "margin:4px 0 16px" }, "Cross-cutting labels — a skill can carry many, and agents can search by them over MCP."),
          isEditorOrAdmin() ? el("div", { class: "form-row" }, el("div", {}, el("label", {}, "New tag"), tagName), el("button", { class: "btn primary", onclick: addTag }, "Add")) : null,
          tags.length === 0 ? el("div", { class: "empty" }, el("strong", {}, "No tags yet"), "Tags like pdf or onboarding cut across categories.") :
          tableWrap(el("table", { class: "ledger fixed" },
            el("thead", {}, el("tr", {}, el("th", { class: "idx" }, ""), el("th", {}, "Tag"), el("th", { class: "col-desc" }, "Skills"), el("th", { class: "right" }, "Count"))),
            el("tbody", {}, ...tags.map(tagRow)))))),
    );
  } catch (e) { app.replaceChildren(errorPanel(e)); }
}
// ---------- tokens + assignment matrix ----------
async function viewTokens(app) {
  if (state.token) return viewTokenDetail(app, state.token);
  app.replaceChildren(el("div", { class: "empty" }, "Reading tokens…"));
  try {
    const [tokens, cats, cols, skills] = await Promise.all([api("/api/tokens"), api("/api/categories"), api("/api/collections"), api("/api/skills")]);
    const name = el("input", { type: "text", placeholder: "proj-alpha" });
    const writeScope = el("input", { type: "checkbox" });
    const expDays = el("input", { type: "number", placeholder: "never", min: "1", max: "3650" });
    const created = el("div");
    const create = async () => {
      try {
        const scopes = isEditorOrAdmin() && writeScope.checked ? ["skills:read", "skills:write"] : ["skills:read"];
        const expires_in_days = expDays.value ? Number(expDays.value) : null;
        const r = await api("/api/tokens", { method: "POST", body: JSON.stringify({ name: name.value.trim(), scopes, ...(expires_in_days ? { expires_in_days } : {}) }) });
        created.replaceChildren(el("div", { class: "notice" },
          el("strong", {}, "Token created — copy it now, it is shown once."),
          r.expires_at ? el("div", { class: "muted", style: "font-size:0.8125rem;margin-top:4px", title: fmtTip(r.expires_at) }, `Expires: ${fmtTime(r.expires_at, "full")} (${formatTzOffset(activeTz(), r.expires_at)})`) : null,
          el("pre", { class: "code", style: "margin-top:8px" }, r.token),
          el("div", { class: "snippet", style: "margin-top:8px" },
            el("div", { class: "snippet-head" }, el("label", {}, "mcp.json — ready to paste"), copyBtn(mcpJson(r.token))),
            el("pre", { class: "code" }, mcpJson(r.token)))));
        name.value = "";
        expDays.value = "";
        const fresh = await api("/api/tokens");
        tableBody.replaceChildren(...tokenRows(fresh));
      } catch (e) { toast(e.message, true); }
    };
    const tokenRows = (list) => list.map((t, i) => el("tr", { class: "row", tabindex: "0", onclick: () => { state.token = t.id; render(); }, onkeydown: (e) => { if (e.key === "Enter") { state.token = t.id; render(); } } },
      el("td", { class: "idx" }, String(i + 1).padStart(2, "0")),
      el("td", { class: "name cell-trunc", title: t.name }, t.name),
      isAdmin() ? el("td", { class: "muted col-owner hide-md cell-trunc", title: t.owner_email || "" }, t.owner_email || "—") : null,
      el("td", { class: "num col-prefix hide-sm cell-trunc" }, t.prefix + "…"),
      el("td", { class: "num col-scopes hide-md cell-trunc", title: t.scopes.join(" + ") }, t.scopes.join(" + ")),
      el("td", { class: "col-state" }, t.revoked_at ? el("span", { class: "pill deprecated" }, "revoked") : el("span", { class: "pill published" }, "active")),
      el("td", { class: "num right col-when hide-sm cell-trunc", title: t.expires_at ? `Expires: ${fmtTip(t.expires_at)}` : (t.last_used_at ? `Last used: ${fmtTip(t.last_used_at)}` : "never") }, t.expires_at ? `exp ${fmtTime(t.expires_at, "date")}` : (t.last_used_at ? fmtTime(t.last_used_at, "minute") : "never"))));
    const tableBody = el("tbody", {}, ...tokenRows(tokens));

    app.replaceChildren(
      el("div", { class: "page-head" }, el("h1", {}, isAdmin() ? "Client tokens" : "My tokens"), el("span", { class: "count" }, `${tokens.length} issued`)),
      el("div", { class: "panel" },
        el("h2", {}, "Issue a token"),
        el("div", { class: "form-row" },
          el("div", {}, el("label", {}, "Client name"), name),
          el("div", { style: "flex:0 0 130px" }, el("label", {}, "Expires (days)"), expDays),
          isEditorOrAdmin() ? el("div", { class: "checkline", style: "flex:0 0 auto" }, el("label", {}, writeScope, "allow writing skills")) : null,
          el("button", { class: "btn primary", onclick: create }, "Issue")),
        created),
        el("div", { class: "panel" }, el("h2", {}, "Issued"),
          tokens.length === 0 ? el("div", { class: "empty" }, el("strong", {}, "No tokens yet"), "Issue one per project or machine, then assign what it may see.") :
          el("div", { class: "table-wrap" }, el("table", { class: "ledger compact tbl-tokens" },
            el("thead", {}, el("tr", {}, el("th", { class: "idx" }, ""), el("th", {}, "Client"), isAdmin() ? el("th", { class: "col-owner hide-md" }, "Owner") : null, el("th", { class: "col-prefix hide-sm" }, "Prefix"), el("th", { class: "col-scopes hide-md" }, "Scopes"), el("th", { class: "col-state" }, "State"), el("th", { class: "right col-when hide-sm" }, "Expires / Used"))),
            tableBody))),
    );
  } catch (e) { app.replaceChildren(errorPanel(e)); }
}

async function viewTokenDetail(app, tokenId) {
  app.replaceChildren(el("div", { class: "empty" }, "Reading token…"));
  try {
    const [tokens, assigns, preview, cats, cols] = await Promise.all([
      api("/api/tokens"), api(`/api/tokens/${tokenId}/assignments`), api(`/api/tokens/${tokenId}/preview`), api("/api/categories"), api("/api/collections"),
    ]);
    const skills = await api("/api/skills");
    const tok = tokens.find((t) => t.id === tokenId);
    const kind = el("select", {}, el("option", { value: "category" }, "category"), el("option", { value: "collection" }, "collection"), el("option", { value: "skill" }, "skill"));
    const target = el("select");
    const pin = el("select", {}, el("option", { value: "latest" }, "latest"), el("option", { value: "major:1" }, "pin major 1"), el("option", { value: "major:2" }, "pin major 2"), el("option", { value: "exact" }, "exact version…"));
    const exact = el("input", { type: "text", placeholder: "1.0.0", style: "display:none;max-width:110px" });
    pin.addEventListener("change", () => { exact.style.display = pin.value === "exact" ? "" : "none"; });
    const fillTargets = () => {
      const opts = kind.value === "category" ? cats.map((c) => [c.id, c.name]) : kind.value === "collection" ? cols.map((c) => [c.id, c.name]) : skills.map((s) => [s.id, s.name]);
      target.replaceChildren(...opts.map(([id, label]) => el("option", { value: id }, label)));
    };
    fillTargets();
    kind.addEventListener("change", fillTargets);

    const assign = async () => {
      const p = pin.value === "exact" ? `exact:${exact.value.trim()}` : pin.value;
      try {
        await api(`/api/tokens/${tokenId}/assignments`, { method: "PUT", body: JSON.stringify({ kind: kind.value, target_id: Number(target.value), pin: p }) });
        toast("Assignment saved"); render();
      } catch (e) { toast(e.message, true); }
    };

    const revoke = async () => {
      const ok = await confirmDialog(`Revoke '${tok.name}'?`, "Any agent using it stops working immediately.", "Revoke token");
      if (!ok) return;
      await api(`/api/tokens/${tokenId}`, { method: "DELETE", body: "{}" });
      toast("Token revoked"); go("tokens");
    };

    const purge = async () => {
      const ok = await confirmDialog(`Delete '${tok.name}' permanently?`, "Removes the token and its assignments. This cannot be undone.", "Delete permanently");
      if (!ok) return;
      await api(`/api/tokens/${tokenId}/purge`, { method: "DELETE", body: "{}" });
      toast("Token deleted"); go("tokens");
    };

    const assignRows = assigns.map((a) =>
      el("tr", {},
        el("td", { class: "muted cell-trunc" }, a.kind),
        el("td", { class: "name cell-trunc", title: a.target_name || "#" + a.target_id }, a.target_name || "#" + a.target_id),
        el("td", { class: "num cell-trunc", title: a.pin }, a.pin),
        el("td", { class: "right" },
          el("button", { class: "btn small danger", onclick: async () => {
            await api("/api/tokens/" + tokenId + "/assignments/" + a.id, { method: "DELETE" });
            toast("Assignment removed");
            render();
          } }, "Remove"))));

    const assignPanel = el("div", { class: "panel" },
      el("h2", {}, "Assignments"),
      tok.revoked_at ? null :
      el("div", { class: "form-row" },
        el("div", {}, el("label", {}, "Grant"), kind),
        el("div", {}, el("label", {}, "Target"), target),
        el("div", { style: "flex:0 0 130px" }, el("label", {}, "Version policy"), pin),
        exact,
        el("button", { class: "btn primary", onclick: assign }, "Assign")),
      assigns.length === 0
        ? el("div", { class: "empty" }, el("strong", {}, "Nothing assigned"), "This token currently sees no skills.")
        : tableWrap(el("table", { class: "ledger compact tbl-assigns" },
            el("thead", {}, el("tr", {}, el("th", {}, "Kind"), el("th", {}, "Target"), el("th", {}, "Policy"), el("th", { class: "right" }, ""))),
            el("tbody", {}, ...assignRows))));

    const previewRows = preview.map((p, i) =>
      el("tr", {},
        el("td", { class: "idx" }, String(i + 1).padStart(2, "0")),
        el("td", { class: "name cell-trunc", title: p.name }, p.name),
        el("td", { class: "num cell-trunc", title: p.semver }, p.semver),
        el("td", { class: "num right cell-trunc", title: p.pin }, p.pin)));

    const previewPanel = el("div", { class: "panel" },
      el("h2", {}, "What this token sees"),
      preview.length === 0
        ? el("div", { class: "empty" }, el("strong", {}, "Nothing yet"), "Assign a category, collection or individual skill above.")
        : tableWrap(el("table", { class: "ledger compact tbl-preview" },
            el("thead", {}, el("tr", {}, el("th", { class: "idx" }, ""), el("th", {}, "Skill"), el("th", {}, "Version"), el("th", { class: "right" }, "Policy"))),
            el("tbody", {}, ...previewRows))));

    app.replaceChildren(
      el("div", { class: "page-head" }, el("h1", { class: "mono" }, tok.name), tok.revoked_at ? el("span", { class: "pill deprecated" }, "revoked") : el("span", { class: "pill published" }, "active"),
        el("div", { class: "actions" }, el("button", { class: "btn", onclick: () => go("tokens") }, "Back to tokens"))),
      el("div", { class: "split" }, assignPanel, previewPanel),
      el("div", { class: "panel" },
        el("h2", {}, "Connect an agent"),
        el("p", { class: "muted", style: "margin-top:0" }, "The token value is only shown at creation. If it is lost, revoke this token and issue a new one."),
        el("div", { class: "snippet", style: "margin-bottom:16px" },
          el("div", { class: "snippet-head" }, el("label", {}, "mcp.json (token masked — full value is only shown at creation)"), copyBtn(mcpJson(tok.prefix + "…"))),
          el("pre", { class: "code" }, mcpJson(tok.prefix + "…"))),
        el("div", { class: "snippet", style: "margin-bottom:16px" },
          el("div", { class: "snippet-head" }, el("label", {}, "Claude Code / pi CLI"), copyBtn(`claude mcp add skills-hub --transport http --header "Authorization: Bearer ${tok.prefix}…" ${location.origin}/mcp`)),
          el("pre", { class: "code" }, `claude mcp add skills-hub --transport http \\\n  --header "Authorization: Bearer ${tok.prefix}…" \\\n  ${location.origin}/mcp`)),
        el("div", { class: "snippet" },
          el("div", { class: "snippet-head" }, el("label", {}, "npx skills (direct install)"), copyBtn(`npx skills add ${location.origin}/s/<skill-name>.tgz`)),
          el("pre", { class: "code" }, `npx skills add ${location.origin}/s/<skill-name>.tgz`)),
        tok.revoked_at
          ? el("button", { class: "btn danger", style: "margin-top:16px", onclick: purge }, "Delete permanently")
          : el("button", { class: "btn danger", style: "margin-top:16px", onclick: revoke }, "Revoke this token"),
      ),
    );
  } catch (e) { app.replaceChildren(errorPanel(e), el("button", { class: "btn", onclick: () => go("tokens") }, "Back")); }
}

// ---------- sources ----------
function previewStatusPill(r) {
  if (r.security_flags?.length) {
    return el("span", { class: "pill flag", title: r.security_flags.join("\n") }, `${r.security_flags.length} flag${r.security_flags.length === 1 ? "" : "s"}`);
  }
  if (r.status === "conflict") return el("span", { class: "pill flag", title: r.conflict_reason || "Name collision" }, "conflict");
  if (r.status === "adoptable") return el("span", { class: "pill pending", title: "Existing unlinked import — enable 'Adopt unlinked' to link" }, "adopt");
  if (r.status === "update") return el("span", { class: "pill pending", title: r.local_modified ? "Updated upstream (skill has local edits; will land pending)" : "Updated upstream" }, r.local_modified ? "update*" : "update");
  if (r.status === "unchanged") return el("span", { class: "pill draft" }, "unchanged");
  return el("span", { class: "pill published" }, "new");
}

function sourceSettingsDialog(s, onSaved) {
  const author = el("input", { type: "text", value: s.author || "", placeholder: "auto from repo owner" });
  const prefix = el("input", { type: "text", value: s.name_prefix || "", placeholder: "optional, e.g. mattpocock-" });
  const syncMode = el("select", {},
    el("option", { value: "all", selected: s.sync_mode === "all" }, "All skills in repo"),
    el("option", { value: "selected", selected: s.sync_mode === "selected" }, "Selected/tracked skills only"));
  const reqApproval = el("input", { type: "checkbox", checked: Boolean(s.require_approval) ? true : null });
  const hours = el("input", { type: "number", value: s.auto_refresh_hours ?? "", placeholder: "manual", min: "1" });
  const close = () => backdrop.remove();
  const save = async () => {
    try {
      await api(`/api/sources/${s.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          author: author.value.trim() || null,
          name_prefix: prefix.value.trim(),
          sync_mode: syncMode.value,
          require_approval: reqApproval.checked,
          auto_refresh_hours: hours.value ? Number(hours.value) : null,
        }),
      });
      close();
      toast("Source settings updated");
      onSaved();
    } catch (e) { toast(e.message, true); }
  };
  const backdrop = el("div", { class: "backdrop", onclick: (e) => { if (e.target === backdrop) close(); } },
    el("div", { class: "modal" },
      el("h2", { style: "margin-bottom:8px" }, "Source settings"),
      el("p", { class: "muted mono", style: "font-size:0.8125rem;margin:0 0 16px;overflow-wrap:anywhere" }, s.url),
      el("div", { class: "form-row" },
        el("div", {}, el("label", {}, "Author"), author),
        el("div", {}, el("label", {}, "Name prefix"), prefix)),
      el("div", { class: "form-row" },
        el("div", {}, el("label", {}, "Sync mode"), syncMode),
        el("div", { style: "flex:0 0 150px" }, el("label", {}, "Auto-refresh (hours)"), hours)),
      el("div", { class: "checkline", style: "margin-bottom:16px" },
        el("label", { style: "display:inline-flex;align-items:center;gap:6px;margin:0" }, reqApproval, "Require approval for all upstream updates")),
      el("div", { class: "checkline", style: "justify-content:flex-end;gap:8px" },
        el("button", { class: "btn", onclick: close }, "Cancel"),
        el("button", { class: "btn primary", onclick: save }, "Save")),
    ));
  document.body.append(backdrop);
}

async function viewSources(app) {
  app.replaceChildren(el("div", { class: "empty" }, "Reading sources…"));
  try {
    const sources = await api("/api/sources");
    const url = el("input", { type: "text", placeholder: "mattpocock/skills  ·  https://github.com/o/r/tree/main  ·  /local/path" });
    const authorIn = el("input", { type: "text", placeholder: "auto (owner)" });
    const prefixIn = el("input", { type: "text", placeholder: "optional, e.g. mattpocock-" });
    const syncModeSel = el("select", {},
      el("option", { value: "" }, "Auto (all / selected)"),
      el("option", { value: "all" }, "All skills in repo"),
      el("option", { value: "selected" }, "Selected skills only"));
    const reqApprovalIn = el("input", { type: "checkbox" });
    const adoptIn = el("input", { type: "checkbox" });
    const hours = el("input", { type: "number", placeholder: "manual", min: "1" });
    const report = el("div");
    const checkPanel = el("div");
    const sourcesBox = el("div");
    const pageCount = el("span", { class: "count" }, `${sources.length} tracked · pull and sync upstream skills`);

    const importOpts = (extra = {}) => ({
      ...(authorIn.value.trim() ? { author: authorIn.value.trim() } : {}),
      ...(prefixIn.value.trim() ? { name_prefix: prefixIn.value.trim() } : {}),
      ...(syncModeSel.value ? { sync_mode: syncModeSel.value } : {}),
      ...(reqApprovalIn.checked ? { require_approval: true } : {}),
      ...(adoptIn.checked || extra.adopt_unlinked ? { adopt_unlinked: true } : {}),
      ...(isAdmin() && hours.value ? { auto_refresh_hours: Number(hours.value) } : {}),
    });

    const formatReport = (r) => {
      const items = r.items || [];
      const parts = items.map((i) => `${i.skill}: ${i.action}${i.semver ? " " + i.semver : ""}${i.category ? " [" + i.category + "]" : ""}${i.pending ? " (needs approval)" : ""}${i.error ? ` (${i.error})` : ""}`);
      if (r.removed?.length) parts.push(`removed upstream: ${r.removed.map((x) => x.name).join(", ")}`);
      return el("div", { class: "notice" }, parts.join(" · ") || "No changes");
    };

    const preview = async () => {
      report.replaceChildren(el("div", { class: "empty" }, "Fetching and scanning…"));
      try {
        const rows = await api("/api/import/preview", {
          method: "POST",
          body: JSON.stringify({
            url: url.value.trim(),
            ...(authorIn.value.trim() ? { author: authorIn.value.trim() } : {}),
            ...(prefixIn.value.trim() ? { name_prefix: prefixIn.value.trim() } : {}),
            adopt_unlinked: adoptIn.checked,
          }),
        });
        const selectable = (r) => r.status !== "conflict";
        const sel = new Set(rows.filter((r) => selectable(r) && r.status !== "unchanged" && (r.status !== "adoptable" || adoptIn.checked)).map((r) => r.name));
        if (sel.size === 0) rows.filter((r) => selectable(r) && (r.status !== "adoptable" || adoptIn.checked)).forEach((r) => sel.add(r.name));
        const selAll = el("input", { type: "checkbox", "aria-label": "Select all skills" });
        const importBtn = el("button", { class: "btn primary", style: "margin-top:16px" });
        const syncSelAll = () => {
          const eligible = rows.filter(selectable);
          selAll.checked = eligible.length > 0 && eligible.every((r) => sel.has(r.name));
        };
        const syncBtn = () => {
          const n = sel.size;
          importBtn.disabled = n === 0;
          importBtn.textContent = n === rows.length ? `Import all ${rows.length} skills` : `Import ${n} of ${rows.length} skills`;
          syncSelAll();
        };
        selAll.addEventListener("change", () => {
          if (selAll.checked) rows.filter(selectable).forEach((r) => sel.add(r.name));
          else sel.clear();
          report.querySelectorAll('input[type="checkbox"][data-skill]').forEach((b) => {
            if (!b.disabled) b.checked = selAll.checked;
          });
          syncBtn();
        });
        report.replaceChildren(
          el("h3", { style: "margin-top:16px" }, `Preview — ${rows.length} skill${rows.length === 1 ? "" : "s"} found, nothing stored`),
          tableWrap(el("table", { class: "ledger compact tbl-src-preview" },
            el("thead", {}, el("tr", {},
              el("th", { class: "cell-check" }, selAll),
              el("th", {}, "Skill"),
              el("th", { class: "hide-sm" }, "Category"),
              el("th", { class: "hide-md tags-cell" }, "Tags"),
              el("th", { class: "hide-sm" }, "Version"),
              el("th", { class: "right" }, "Status"))),
            el("tbody", {}, ...rows.map((r) => {
              const disabled = r.status === "conflict";
              const box = el("input", {
                type: "checkbox",
                "aria-label": `Select ${r.name}`,
                "data-skill": r.name,
                checked: sel.has(r.name) ? true : null,
                disabled: disabled ? true : null,
              });
              box.addEventListener("change", () => {
                box.checked ? sel.add(r.name) : sel.delete(r.name);
                syncBtn();
              });
              const displayName = r.target_name && r.target_name !== r.name ? `${r.target_name} (${r.name})` : r.name;
              return el("tr", {},
                el("td", { class: "cell-check" }, box),
                el("td", { class: "name-cell" },
                  el("span", { class: "name" }, el("span", { class: "name-text", title: displayName }, displayName)),
                  r.upstream_path && r.upstream_path !== "." ? el("span", { class: "row-desc mono", title: r.upstream_path }, r.upstream_path) : null,
                  r.conflict_reason ? el("span", { class: "row-desc", style: "color:var(--rust)", title: r.conflict_reason }, r.conflict_reason) : null),
                el("td", { class: "mono hide-sm cell-trunc", title: r.category || "" }, r.category || "—"),
                el("td", { class: "tags-cell hide-md" }, tagChips(r.tags || [], 2)),
                el("td", { class: "num hide-sm cell-trunc" }, r.version || "auto"),
                el("td", { class: "right" }, previewStatusPill(r)));
            })),
          )),
          importBtn);
        importBtn.addEventListener("click", () => {
          const picked = [...sel];
          const hasAdopt = rows.some((r) => sel.has(r.name) && r.status === "adoptable");
          run(picked, { adopt_unlinked: hasAdopt });
        });
        syncBtn();
      } catch (e) { report.replaceChildren(el("div", { class: "error-banner" }, e.message)); }
    };

    const run = async (names = null, extra = {}) => {
      try {
        const skills = Array.isArray(names) ? names : null;
        const r = await api("/api/import/run", {
          method: "POST",
          body: JSON.stringify({
            url: url.value.trim(),
            ...importOpts(extra),
            ...(skills ? { skills } : {}),
          }),
        });
        report.replaceChildren(formatReport(r));
        const fresh = await api("/api/sources");
        renderSourcesBox(fresh);
      } catch (e) { toast(e.message, true); }
    };

    const addSource = async () => {
      try {
        await api("/api/sources", {
          method: "POST",
          body: JSON.stringify({
            url: url.value.trim(),
            ...importOpts(),
          }),
        });
        toast("Source added"); render();
      } catch (e) { toast(e.message, true); }
    };

    const checkUpdates = async (s) => {
      checkPanel.replaceChildren(el("div", { class: "panel" }, el("div", { class: "empty" }, `Checking ${s.author || s.url} for updates…`)));
      try {
        const res = await api(`/api/sources/${s.id}/check`, { method: "POST", body: "{}" });
        const sum = res.summary || {};
        const actionable = res.items.filter((i) => i.status === "new" || i.status === "update" || i.status === "adoptable");
        const sel = new Set(actionable.filter((i) => i.status === "update" || (s.sync_mode === "all" && i.status === "new")).map((i) => i.name));
        const applyBtn = el("button", { class: "btn primary", style: "margin-top:16px" });
        const syncApplyBtn = () => {
          applyBtn.disabled = sel.size === 0;
          applyBtn.textContent = sel.size === 0 ? "Select items to apply" : `Apply ${sel.size} selected update${sel.size === 1 ? "" : "s"}`;
        };
        applyBtn.addEventListener("click", async () => {
          try {
            const hasAdopt = res.items.some((i) => sel.has(i.name) && i.status === "adoptable");
            const r = await api(`/api/sources/${s.id}/run`, {
              method: "POST",
              body: JSON.stringify({ skills: [...sel], ...(hasAdopt ? { adopt_unlinked: true } : {}) }),
            });
            checkPanel.replaceChildren(el("div", { class: "panel" }, el("h2", {}, `Applied updates for ${s.author || s.url}`), formatReport(r)));
            const fresh = await api("/api/sources");
            renderSourcesBox(fresh);
          } catch (e) { toast(e.message, true); }
        });
        syncApplyBtn();

        const parts = [
          el("div", { class: "page-head", style: "margin-bottom:12px" },
            el("h2", { style: "margin:0" }, `Update check — ${s.author || s.url}`),
            res.commit ? el("span", { class: "count mono" }, `commit ${String(res.commit).slice(0, 8)}`) : null,
            el("div", { class: "actions" }, el("button", { class: "btn small", onclick: () => checkPanel.replaceChildren() }, "Close"))),
          el("p", { class: "muted", style: "margin:0 0 16px" },
            `${sum.new || 0} new · ${sum.update || 0} updated · ${sum.unchanged || 0} unchanged · ${sum.adoptable || 0} adoptable · ${sum.conflict || 0} conflict · ${sum.removed || 0} removed`),
        ];
        if (res.items.length) {
          const checkSelAll = el("input", { type: "checkbox", "aria-label": "Select all update items" });
          const eligibleItems = res.items.filter((r) => r.status !== "conflict" && r.status !== "unchanged");
          const syncCheckSelAll = () => {
            checkSelAll.checked = eligibleItems.length > 0 && eligibleItems.every((r) => sel.has(r.name));
            checkSelAll.disabled = eligibleItems.length === 0;
          };
          checkSelAll.addEventListener("change", () => {
            if (checkSelAll.checked) eligibleItems.forEach((r) => sel.add(r.name));
            else sel.clear();
            checkPanel.querySelectorAll('input[type="checkbox"][data-check-skill]').forEach((b) => {
              if (!b.disabled) b.checked = checkSelAll.checked;
            });
            syncApplyBtn();
          });
          syncCheckSelAll();
          parts.push(tableWrap(el("table", { class: "ledger compact tbl-src-check" },
            el("thead", {}, el("tr", {},
              el("th", { class: "cell-check" }, checkSelAll),
              el("th", {}, "Skill"),
              el("th", { class: "hide-sm" }, "Category"),
              el("th", { class: "hide-sm" }, "Current"),
              el("th", { class: "right" }, "Status"))),
            el("tbody", {}, ...res.items.map((r) => {
              const disabled = r.status === "conflict" || r.status === "unchanged";
              const box = el("input", { type: "checkbox", "aria-label": `Select ${r.name}`, "data-check-skill": r.name, checked: sel.has(r.name) ? true : null, disabled: disabled ? true : null });
              box.addEventListener("change", () => { box.checked ? sel.add(r.name) : sel.delete(r.name); syncApplyBtn(); syncCheckSelAll(); });
              const dName = r.target_name || r.name;
              return el("tr", {},
                el("td", { class: "cell-check" }, box),
                el("td", { class: "name-cell" },
                  el("span", { class: "name" }, el("span", { class: "name-text", title: dName }, dName)),
                  r.upstream_path ? el("span", { class: "row-desc mono", title: r.upstream_path }, r.upstream_path) : null,
                  r.conflict_reason ? el("span", { class: "row-desc", style: "color:var(--rust)", title: r.conflict_reason }, r.conflict_reason) : null),
                el("td", { class: "mono hide-sm cell-trunc", title: r.category || "" }, r.category || "—"),
                el("td", { class: "num hide-sm cell-trunc" }, r.existing_semver || "—"),
                el("td", { class: "right" }, previewStatusPill(r)));
            })))));
          parts.push(applyBtn);
        }
        if (res.removed?.length) {
          parts.push(el("h3", { style: "margin-top:24px" }, "Removed from upstream (kept locally)"));
          parts.push(tableWrap(el("table", { class: "ledger compact tbl-src-removed" },
            el("thead", {}, el("tr", {}, el("th", {}, "Skill"), el("th", {}, "Last path"), el("th", { class: "right" }, "Version"))),
            el("tbody", {}, ...res.removed.map((rm) => {
              const openRm = () => { state.page = "skills"; state.skill = rm.name; location.hash = "skills"; render(); };
              return el("tr", { class: "row", tabindex: "0", onclick: openRm, onkeydown: (e) => { if (e.key === "Enter") openRm(); } },
                el("td", { class: "name cell-trunc", title: rm.name }, rm.name),
                el("td", { class: "mono cell-trunc", title: rm.upstream_path || "" }, rm.upstream_path || "—"),
                el("td", { class: "num right", title: rm.current_semver || "" }, rm.current_semver || "—"));
            })))));
        }
        checkPanel.replaceChildren(el("div", { class: "panel" }, ...parts));
      } catch (e) {
        checkPanel.replaceChildren(el("div", { class: "panel" }, el("div", { class: "error-banner" }, e.message)));
      }
    };

    const sourceRows = (list) => list.map((s, i) => {
      const canSync = isAdmin() || s.kind !== "local";
      const policyText = `${s.sync_mode || "all"}${s.require_approval ? " · review" : ""}${s.auto_refresh_hours ? ` · ${s.auto_refresh_hours}h` : ""}`;
      const statusText = s.last_status || "never run";
      const metaText = [
        s.author ? `author:${s.author}` : null,
        s.ref ? `ref:${s.ref}` : null,
        s.name_prefix ? `prefix:${s.name_prefix}` : null,
        s.last_commit ? String(s.last_commit).slice(0, 8) : null,
      ].filter(Boolean).join(" · ") || s.kind;
      return el("tr", {},
        el("td", { class: "idx" }, String(i + 1).padStart(2, "0")),
        el("td", { class: "name-cell", title: s.url },
          el("span", { class: "name" },
            el("span", { class: "name-text", title: s.url }, s.url),
            s.removed_count > 0 ? el("span", { class: "pill flag", title: `${s.removed_count} removed upstream` }, `${s.removed_count} removed`) : null),
          el("span", { class: "row-desc mono", title: metaText }, metaText)),
        el("td", { class: "num hide-sm" },
          el("button", { class: "btn small", onclick: () => { sessionStorage.setItem("skills_filter_source", String(s.id)); go("skills"); } }, `${s.skill_count ?? 0}`)),
        el("td", { class: "num hide-md cell-trunc", title: policyText }, policyText),
        el("td", { class: "num hide-md cell-trunc", title: s.last_run_at ? `${statusText} · ${fmtTip(s.last_run_at)}` : statusText }, statusText),
        el("td", { class: "right col-src-act" }, el("div", { class: "row-actions" },
          canSync ? el("button", { class: "btn small", title: "Check for upstream updates", onclick: () => checkUpdates(s) }, "Check") : null,
          canSync ? el("button", { class: "btn small", title: "Sync now", onclick: async () => {
            try {
              const r = await api(`/api/sources/${s.id}/run`, { method: "POST", body: "{}" });
              report.replaceChildren(formatReport(r));
              toast("Synced");
              const fresh = await api("/api/sources");
              renderSourcesBox(fresh);
            } catch (e) { toast(e.message, true); }
          } }, "Sync") : null,
          isAdmin() ? el("button", { class: "btn small", title: "Source settings", onclick: () => sourceSettingsDialog(s, async () => renderSourcesBox(await api("/api/sources"))) }, "Settings") : null,
          isAdmin() ? el("button", { class: "btn small danger", title: "Remove source", onclick: async () => {
            if (!(await confirmDialog("Remove this source?", "Skills imported from this source will be kept and detached (not deleted).", "Remove source"))) return;
            await api(`/api/sources/${s.id}`, { method: "DELETE", body: "{}" });
            toast("Source removed; skills kept");
            renderSourcesBox(await api("/api/sources"));
          } }, "Remove") : null)));
    });

    const renderSourcesBox = (list) => {
      pageCount.textContent = `${list.length} tracked · pull and sync upstream skills`;
      if (list.length === 0) {
        sourcesBox.replaceChildren(el("div", { class: "empty" }, el("strong", {}, "No tracked sources"), "Import a repo above and it will be tracked here for future upgrades."));
        return;
      }
      sourcesBox.replaceChildren(
        el("div", { class: "table-wrap" }, el("table", { class: `ledger compact tbl-sources${isAdmin() ? "" : " is-editor"}` },
          el("thead", {}, el("tr", {}, el("th", { class: "idx" }, ""), el("th", {}, "Source"), el("th", { class: "hide-sm" }, "Skills"), el("th", { class: "hide-md" }, "Policy"), el("th", { class: "hide-md" }, "Last run"), el("th", { class: "right col-src-act" }, "Actions"))),
          el("tbody", {}, ...sourceRows(list)))),
      );
    };
    renderSourcesBox(sources);

    app.replaceChildren(
      el("div", { class: "page-head" }, el("h1", {}, "Sources"), pageCount),
      el("div", { class: "panel" },
        el("h2", {}, "Import from a source"),
        el("div", { class: "form-row" },
          el("div", {}, el("label", {}, "Source (owner/repo, GitHub/GitLab URL, .tgz URL, or local path)"), url),
          isAdmin() ? el("div", { style: "flex:0 0 130px" }, el("label", {}, "Auto-refresh (h)"), hours) : null),
        el("div", { class: "form-row" },
          el("div", {}, el("label", {}, "Author (optional override)"), authorIn),
          el("div", {}, el("label", {}, "Name prefix (optional)"), prefixIn),
          el("div", {}, el("label", {}, "Sync mode"), syncModeSel)),
        el("div", { class: "checkline", style: "gap:16px;flex-wrap:wrap;margin-bottom:12px" },
          el("label", { style: "display:inline-flex;align-items:center;gap:6px;margin:0" }, reqApprovalIn, "Require approval for updates"),
          el("label", { style: "display:inline-flex;align-items:center;gap:6px;margin:0" }, adoptIn, "Adopt & link existing unlinked imports")),
        el("div", { class: "checkline", style: "gap:8px;flex-wrap:wrap" },
          el("button", { class: "btn", onclick: preview }, "Preview only"),
          el("button", { class: "btn primary", onclick: () => run(null) }, "Import now"),
          isAdmin() ? el("button", { class: "btn", onclick: addSource }, "Save as recurring source") : null),
        renderSecurityNote(),
        report),
      checkPanel,
      el("div", { class: "panel" }, el("h2", {}, "Tracked sources"), sourcesBox),
    );
  } catch (e) { app.replaceChildren(errorPanel(e)); }
}

function renderSecurityNote() {
  return el("p", { class: "muted", style: "font-size:0.8125rem;margin:16px 0 0" },
    "Every import is scanned before it lands: malformed frontmatter is rejected, and prompt-injection or credential patterns force the skill to draft with the flags shown on its record.");
}

// ---------- AI desk: assistant chat (server-side sessions) + advisory jobs ----------

function proposalSummary(p) {
  if (p.action === "set_category") return `File ${p.skill} under ${p.category}${p.create ? " (new category)" : ""}`;
  if (p.action === "set_status") return `Set ${p.skill} → ${p.status}`;
  if (p.action === "set_tags") return `Tag ${p.skill}: ${(p.tags || []).join(", ")}`;
  return `Rewrite description of ${p.skill}`;
}

async function viewAi(app) {
  app.replaceChildren(el("div", { class: "empty" }, "Reading jobs…"));
  try {
    const stats = await api("/api/stats");
    const aiReady = stats.ai_configured === true;
    app.replaceChildren(
      el("div", { class: "page-head" }, el("h1", {}, "AI desk"), el("span", { class: "count" }, "advisory only — nothing changes until you apply it")),
    );
    const chatPanel = el("div", { class: "panel" });
    app.append(chatPanel);
    buildChatPanel(chatPanel, aiReady);
    await viewAiJobs(app, aiReady);
  } catch (e) { app.replaceChildren(errorPanel(e)); }
}

// ---- assistant chat: sessions live server-side; proposals apply through existing REST ----
function buildChatPanel(panel, aiReady) {
  const sessionIdKey = "sp_chat_session";
  let sessionId = localStorage.getItem(sessionIdKey) || null;
  let awaiting = false;
  const freshId = () => crypto.randomUUID ? crypto.randomUUID() : `sess-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  const sessionSel = el("select", { "aria-label": "Saved chat sessions", style: "max-width:340px" });
  const newBtn = el("button", { class: "btn small", onclick: () => { sessionId = null; localStorage.removeItem(sessionIdKey); draw(); refreshSessions(); } }, "New chat");
  const delBtn = el("button", { class: "btn small danger", style: "display:none", onclick: deleteSession }, "Delete");
  const log = el("div", { class: "chat-log", "aria-live": "polite" });
  const input = el("textarea", { class: "chat-input", rows: "2", placeholder: aiReady ? "Ask about the catalog or request changes — Enter sends, Shift+Enter breaks the line" : "AI is not configured — add an endpoint under Settings" });
  const send = el("button", { class: "btn primary", onclick: submit }, "Send");
  const errorBox = el("div");

  const setBusy = (b) => { awaiting = b; send.disabled = b || !aiReady; input.disabled = b || !aiReady; };

  async function refreshSessions() {
    try {
      const list = await api("/api/ai/chat/sessions");
      if (sessionId && !list.some((s) => s.session_id === sessionId)) { sessionId = null; localStorage.removeItem(sessionIdKey); }
      sessionSel.replaceChildren(
        el("option", { value: "" }, list.length ? `${list.length} saved session${list.length === 1 ? "" : "s"}` : "No saved sessions"),
        ...list.map((s) => el("option", { value: s.session_id, selected: s.session_id === sessionId }, `${s.title} (${s.messages})`)),
      );
      sessionSel.disabled = list.length === 0;
      delBtn.style.display = sessionId ? "" : "none";
    } catch { sessionSel.disabled = true; }
  }
  sessionSel.addEventListener("change", () => {
    if (!sessionSel.value) return;
    sessionId = sessionSel.value;
    localStorage.setItem(sessionIdKey, sessionId);
    draw();
    refreshSessions();
  });
  async function deleteSession() {
    if (!sessionId) return;
    if (!(await confirmDialog("Delete this chat session?", "The whole conversation is removed. This cannot be undone.", "Delete session"))) return;
    try {
      await api(`/api/ai/chat/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE", body: "{}" });
      sessionId = null;
      localStorage.removeItem(sessionIdKey);
      toast("Session deleted");
      draw();
      refreshSessions();
    } catch (e) { toast(e.message, true); }
  }

  function renderProposals(msg, proposals) {
    const persist = async () => {
      if (!msg.id) return;
      try { await api(`/api/ai/chat/messages/${msg.id}/proposals`, { method: "PUT", body: JSON.stringify({ proposals }) }); }
      catch { /* worst case the applied pill reverts on reload; re-apply is idempotent */ }
    };
    const applyOne = async (p, row) => {
      try {
        if (p.action === "set_category") {
          await api("/api/ai/apply/categorize", { method: "POST", body: JSON.stringify({ skill: p.skill, category: p.category, create: !!p.create }) });
        } else if (p.action === "set_status") {
          await api(`/api/skills/${encodeURIComponent(p.skill)}`, { method: "PATCH", body: JSON.stringify({ status: p.status }) });
        } else if (p.action === "set_tags") {
          await api(`/api/skills/${encodeURIComponent(p.skill)}`, { method: "PATCH", body: JSON.stringify({ tags: p.tags }) });
        } else if (p.action === "set_description") {
          const s = await api(`/api/skills/${encodeURIComponent(p.skill)}`);
          if (!s.current_version_id) { toast(`${p.skill} has no version to describe yet`, true); return; }
          await api("/api/ai/apply/description", { method: "POST", body: JSON.stringify({ version_id: s.current_version_id, description: p.description }) });
        }
        p.applied = true;
        const btn = row.querySelector("button");
        if (btn) row.replaceChild(el("span", { class: "pill published" }, "applied"), btn);
        toast(proposalSummary(p) + " — applied");
        persist();
        return true;
      } catch (e) { toast(e.message, true); return false; }
    };
    const rows = proposals.map((p) => {
      const row = el("div", { class: "proposal-row" },
        el("span", { class: "proposal-text" }, proposalSummary(p)),
        p.applied ? el("span", { class: "pill published" }, "applied") : el("button", { class: "btn small primary", onclick: () => applyOne(p, row) }, "Apply"));
      return row;
    });
    const unapplied = proposals.filter((p) => !p.applied);
    const wrap = el("div", { class: "proposals" });
    if (unapplied.length > 1) {
      const applyAllBtn = el("button", { class: "btn small", onclick: async () => {
        applyAllBtn.disabled = true;
        for (const p of unapplied) {
          const row = rows[proposals.indexOf(p)];
          if (!(await applyOne(p, row))) break; // stop at the first failure; remaining rows stay applicable
        }
        applyAllBtn.disabled = false;
      } }, "Apply all");
      wrap.append(el("div", { class: "proposal-row head" }, el("span", { class: "muted" }, `${unapplied.length} proposals`), applyAllBtn));
    }
    wrap.append(...rows);
    return wrap;
  }

  function drawMsg(m) {
    if (m.role === "user") return el("div", { class: "msg user" }, el("div", { class: "msg-label" }, "you"), el("div", { class: "msg-body" }, m.content));
    const kids = [el("div", { class: "msg-label" }, "assistant")];
    if (m.reasoning) {
      const block = el("div", { class: "thoughts-block", hidden: true }, m.reasoning);
      const tog = el("button", { class: "thoughts-toggle", "aria-expanded": "false", onclick: () => {
        const open = tog.getAttribute("aria-expanded") === "true";
        tog.setAttribute("aria-expanded", String(!open));
        block.hidden = open;
        tog.textContent = open ? "Thoughts ▸" : "Thoughts ▾";
      } }, "Thoughts ▸");
      kids.push(tog, block);
    }
    // only strip the last proposal JSON fence when proposals are present (matches parseProposals in src/ai/chat.ts)
    let prose = String(m.content ?? "");
    if (m.proposals?.length) {
      const matches = [...prose.matchAll(/```(?:json)?\s*[\s\S]*?```/g)];
      const last = matches.at(-1);
      if (last && last.index != null) {
        prose = prose.slice(0, last.index) + prose.slice(last.index + last[0].length);
      }
    }
    const msgBodyEl = el("div", { class: "msg-body md", html: renderMarkdown(prose.trim()) });
    wireMarkdownInteractions(msgBodyEl, {
      onCopy: () => toast("Copied"),
      onCopyError: () => toast("Copy failed", true),
    });
    kids.push(msgBodyEl);
    if (m.proposals?.length) kids.push(renderProposals(m, m.proposals));
    return el("div", { class: "msg ai" }, ...kids);
  }

  async function draw() {
    errorBox.replaceChildren();
    log.replaceChildren();
    if (!sessionId) {
      log.append(el("div", { class: "empty chat-empty" },
        el("strong", {}, "Ask the catalog assistant"),
        aiReady ? "Nothing changes until you apply a proposal. Chats are saved as sessions you can pick up later." : "Add an OpenAI-compatible endpoint under Settings to start chatting.",
        aiReady ? el("div", { class: "chips" },
          ...["What needs attention?", "File uncategorized skills", "Find duplicate skills"].map((t) =>
            el("button", { class: "chip link", onclick: () => { input.value = t; submit(); } }, t))) : null));
      return;
    }
    log.append(el("div", { class: "empty" }, "Loading session…"));
    try {
      const s = await api(`/api/ai/chat/sessions/${encodeURIComponent(sessionId)}`);
      log.replaceChildren(...s.messages.map(drawMsg));
    } catch {
      sessionId = null;
      localStorage.removeItem(sessionIdKey);
      draw();
      return;
    }
    log.scrollTop = log.scrollHeight;
  }

  async function submit() {
    const text = input.value.trim();
    if (!text || awaiting || !aiReady) return;
    errorBox.replaceChildren();
    setBusy(true);
    // a brand-new session gets its id on first send
    sessionId = sessionId || freshId();
    localStorage.setItem(sessionIdKey, sessionId);
    log.append(el("div", { class: "msg user" }, el("div", { class: "msg-label" }, "you"), el("div", { class: "msg-body" }, text)));
    const pending = el("div", { class: "msg ai pending" }, el("div", { class: "msg-label" }, "assistant"), el("div", { class: "msg-body thinking" }, "thinking"));
    log.append(pending);
    log.scrollTop = log.scrollHeight;
    input.value = "";
    try {
      const r = await api("/api/ai/chat", { method: "POST", body: JSON.stringify({ session_id: sessionId, message: text }) });
      pending.remove();
      log.append(drawMsg({ role: "assistant", content: r.reply, reasoning: r.reasoning, proposals: r.proposals, id: r.message_id }));
    } catch (e) {
      pending.remove();
      errorBox.replaceChildren(el("div", { class: "error-banner" }, e.message));
    }
    setBusy(false);
    log.scrollTop = log.scrollHeight;
    refreshSessions();
  }
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return; // IME: Enter confirms the candidate, not the message
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
  });

  panel.append(
    el("h2", {}, "Assistant"),
    el("div", { class: "chat-sessions" }, newBtn, sessionSel, delBtn),
    ...(aiReady ? [] : [el("div", { class: "error-banner", style: "margin-bottom:12px" },
      "AI is not configured on this server. Add an OpenAI-compatible endpoint under Settings (Ollama works: http://localhost:11434/v1) — no restart needed. Everything else in the hub works without it.")]),
    log,
    errorBox,
    el("div", { class: "chat-composer" }, input, send),
  );
  setBusy(!aiReady);
  draw();
  refreshSessions();
}

// job board (rendered under the chat)
async function viewAiJobs(app, aiReady) {
  try {
    const jobs = await api("/api/ai/jobs");
    const detail = el("div");
    const run = async (kind) => {
      try {
        await api("/api/ai/jobs", { method: "POST", body: JSON.stringify({ kind }) });
        toast("Job queued — it runs in the background"); render();
      } catch (e) { toast(e.message, true); }
    };
    const openJob = async (id) => {
      detail.replaceChildren(el("div", { class: "empty" }, "Reading result…"));
      try {
        const job = await api(`/api/ai/jobs/${id}`);
        detail.replaceChildren(renderJobResult(job));
      } catch (e) { detail.replaceChildren(errorPanel(e)); }
    };
    app.append(
      el("div", { class: "panel" },
        el("h2", {}, "Run a job"),
        el("p", { class: "muted", style: "margin-top:0" }, "Suggestions are proposals; apply them explicitly. Nothing changes until you do."),
        el("div", { class: "checkline", style: "gap:8px" },
          el("button", { class: "btn primary", disabled: !aiReady, title: aiReady ? null : "No AI endpoint configured — see Settings", onclick: () => run("categorize") }, "Sort into categories"),
          el("button", { class: "btn", disabled: !aiReady, title: aiReady ? null : "No AI endpoint configured — see Settings", onclick: () => run("dedupe_review") }, "Review duplicates"),
          el("button", { class: "btn", disabled: !aiReady, title: aiReady ? null : "No AI endpoint configured — see Settings", onclick: () => run("improve_descriptions") }, "Improve descriptions"))),
      el("div", { class: "panel" }, el("h2", {}, "Jobs"),
        jobs.length === 0 ? el("div", { class: "empty" }, el("strong", {}, "No jobs yet"), "Run one above; results appear here with an Apply action.") :
        tableWrap(el("table", { class: "ledger compact tbl-jobs" },
          el("thead", {}, el("tr", {}, el("th", { class: "idx" }, ""), el("th", {}, "Job"), el("th", {}, "State"), el("th", { class: "right hide-sm" }, "When"))),
          el("tbody", {}, ...jobs.map((j, i) => el("tr", { class: "row", tabindex: "0", onclick: () => openJob(j.id), onkeydown: (e) => { if (e.key === "Enter") openJob(j.id); } },
            el("td", { class: "idx" }, String(i + 1).padStart(2, "0")),
            el("td", { class: "mono cell-trunc", title: j.kind.replace(/_/g, " ") }, j.kind.replace(/_/g, " ")),
            el("td", {}, pill(j.status === "done" ? "published" : j.status === "error" ? "flag" : "pending")),
            el("td", { class: "num right hide-sm cell-trunc", title: fmtTip(j.created_at) }, fmtTime(j.created_at, "full")))))))),
      detail,
    );
  } catch (e) { app.replaceChildren(errorPanel(e)); }
}

function renderJobResult(job) {
  const panel = el("div", { class: "panel" }, el("h2", {}, `Result — ${job.kind.replace(/_/g, " ")}`));
  if (job.status !== "done") { panel.append(el("div", { class: "empty" }, job.status === "error" ? `Failed: ${job.error}` : `Job is ${job.status}.`)); return panel; }
  const r = job.result || {};
  if (r.suggestions?.length) {
    const applyButton = (s) => {
      if (s.category) {
        return el("button", { class: "btn small primary", onclick: async () => {
          try {
            await api("/api/ai/apply/categorize", { method: "POST",
              body: JSON.stringify({ skill: s.skill, category: s.category, create: !!s.new_category }) });
            toast("Filed " + s.skill + " under " + s.category);
          } catch (e) { toast(e.message, true); }
        } }, "Apply");
      }
      if (s.description) {
        return el("button", { class: "btn small primary", onclick: async () => {
          try {
            await api("/api/ai/apply/description", { method: "POST",
              body: JSON.stringify({ version_id: s.version_id, description: s.description }) });
            toast("Description updated for " + s.skill);
          } catch (e) { toast(e.message, true); }
        } }, "Apply");
      }
      return "";
    };
    const rows = r.suggestions.map((s) =>
      el("tr", {},
        el("td", { class: "name cell-trunc", title: s.skill }, s.skill),
        el("td", { class: "wrap-cell" }, s.description || s.category || s.error || "—"),
        el("td", { class: "right" }, applyButton(s))));
    panel.append(tableWrap(el("table", { class: "ledger tbl-job-result" },
      el("thead", {}, el("tr", {}, el("th", {}, "Skill"), el("th", {}, "Suggestion"), el("th", { class: "right" }, ""))),
      el("tbody", {}, ...rows))));
  } else if (r.duplicates?.length) {
    panel.append(tableWrap(el("table", { class: "ledger tbl-job-dupes" },
      el("thead", {}, el("tr", {}, el("th", {}, "Skill A"), el("th", {}, "Skill B"), el("th", {}, "Why"))),
      el("tbody", {}, ...r.duplicates.map((d) => el("tr", {}, el("td", { class: "name cell-trunc", title: d.skill_a }, d.skill_a), el("td", { class: "name cell-trunc", title: d.skill_b }, d.skill_b), el("td", { class: "wrap-cell" }, d.reason)))))));
  } else {
    panel.append(el("div", { class: "empty" }, el("strong", {}, "Nothing to change"), `Compared ${r.compared ?? 0} pairs; no suggestions came back.`));
  }
  return panel;
}

// ---------- users & group default assignments (admin) ----------
async function viewUsers(app) {
  app.replaceChildren(el("div", { class: "empty" }, "Reading users…"));
  try {
    const [users, groupAssigns, cats, cols, skills] = await Promise.all([
      api("/api/users"),
      api("/api/group-assignments"),
      api("/api/categories"),
      api("/api/collections"),
      api("/api/skills"),
    ]);

    const emailIn = el("input", { type: "email", placeholder: "alice@example.com" });
    const nameIn = el("input", { type: "text", placeholder: "Alice" });
    const roleIn = el("select", {}, ...["viewer", "editor", "admin"].map((r) => el("option", { value: r }, r)));
    const pwIn = el("input", { type: "password", placeholder: "optional (blank = SSO only)" });
    const createUser = async () => {
      try {
        await api("/api/users", {
          method: "POST",
          body: JSON.stringify({
            email: emailIn.value.trim(),
            display_name: nameIn.value.trim() || emailIn.value.trim(),
            role: roleIn.value,
            ...(pwIn.value ? { password: pwIn.value } : {}),
          }),
        });
        toast("User created");
        render();
      } catch (e) { toast(e.message, true); }
    };

    const userRows = users.map((u, i) => {
      const roleSel = el("select", { "aria-label": `Role for ${u.email}` },
        ...["viewer", "editor", "admin"].map((r) => el("option", { value: r, selected: u.role === r }, r)));
      roleSel.addEventListener("change", async () => {
        try {
          await api(`/api/users/${u.id}`, { method: "PATCH", body: JSON.stringify({ role: roleSel.value }) });
          toast(`Updated role for ${u.email}`);
          render();
        } catch (e) { toast(e.message, true); roleSel.value = u.role; }
      });
      const authBadges = el("div", { class: "chips" },
        u.oidc_linked ? el("span", { class: "pill published" }, "SSO") : null,
        u.has_password ? el("span", { class: "pill draft" }, "local") : null,
        !u.oidc_linked && !u.has_password ? el("span", { class: "pill pending" }, "pending SSO") : null);
      const toggleDisabled = async () => {
        try {
          await api(`/api/users/${u.id}`, { method: "PATCH", body: JSON.stringify({ disabled: !u.disabled_at }) });
          toast(u.disabled_at ? `Enabled ${u.email}` : `Disabled ${u.email}`);
          render();
        } catch (e) { toast(e.message, true); }
      };
      const revokeSess = async () => {
        try {
          await api(`/api/users/${u.id}/revoke-sessions`, { method: "POST", body: "{}" });
          toast(`Revoked sessions for ${u.email}`);
        } catch (e) { toast(e.message, true); }
      };
      const delUser = async () => {
        if (!(await confirmDialog(`Delete user '${u.email}'?`, "Their sessions are revoked and personal tokens are unlinked (or remain valid until revoked). This cannot be undone.", "Delete user"))) return;
        try {
          await api(`/api/users/${u.id}`, { method: "DELETE", body: "{}" });
          toast(`Deleted ${u.email}`);
          render();
        } catch (e) { toast(e.message, true); }
      };
      return el("tr", {},
        el("td", { class: "idx" }, String(i + 1).padStart(2, "0")),
        el("td", { class: "name-cell" }, el("span", { class: "name" }, el("span", { class: "name-text", title: u.display_name }, u.display_name)), el("span", { class: "row-desc", title: u.email }, u.email)),
        el("td", {}, roleSel),
        el("td", { class: "hide-md" }, authBadges),
        el("td", { class: "tags-cell hide-lg" }, u.groups?.length ? tagChips(u.groups, 2) : el("span", { class: "muted" }, "—")),
        el("td", { class: "hide-sm" }, u.disabled_at ? el("span", { class: "pill deprecated" }, "disabled") : el("span", { class: "pill published" }, "active")),
        el("td", { class: "num hide-lg cell-trunc", title: u.last_login_at ? fmtTip(u.last_login_at) : "never" }, u.last_login_at ? fmtTime(u.last_login_at, "date") : "never"),
        el("td", { class: "right" }, el("div", { class: "row-actions" },
          el("button", { class: "btn small", onclick: revokeSess, title: "Sign out all sessions" }, "Revoke"),
          el("button", { class: "btn small", onclick: toggleDisabled }, u.disabled_at ? "Enable" : "Disable"),
          el("button", { class: "btn small danger", onclick: delUser }, "Delete"))));
    });

    // OIDC Group Default Assignments
    const gNameIn = el("input", { type: "text", placeholder: "engineering" });
    const gKind = el("select", {}, el("option", { value: "category" }, "category"), el("option", { value: "collection" }, "collection"), el("option", { value: "skill" }, "skill"));
    const gTarget = el("select");
    const gPin = el("select", {}, el("option", { value: "latest" }, "latest"), el("option", { value: "major:1" }, "pin major 1"), el("option", { value: "major:2" }, "pin major 2"));
    const fillGTargets = () => {
      const opts = gKind.value === "category" ? cats.map((c) => [c.id, c.name]) : gKind.value === "collection" ? cols.map((c) => [c.id, c.name]) : skills.map((s) => [s.id, s.name]);
      gTarget.replaceChildren(...opts.map(([id, label]) => el("option", { value: id }, label)));
    };
    fillGTargets();
    gKind.addEventListener("change", fillGTargets);
    const addGroupAssign = async () => {
      try {
        await api("/api/group-assignments", {
          method: "PUT",
          body: JSON.stringify({ group_name: gNameIn.value.trim(), kind: gKind.value, target_id: Number(gTarget.value), pin: gPin.value }),
        });
        toast("Group default assignment saved");
        render();
      } catch (e) { toast(e.message, true); }
    };

    app.replaceChildren(
      el("div", { class: "page-head" }, el("h1", {}, "Users"), el("span", { class: "count" }, `${users.length} accounts`)),
      el("div", { class: "panel" },
        el("h2", {}, "Add user"),
        el("p", { class: "muted", style: "margin:4px 0 12px" }, "Leave password blank to pre-provision an SSO-only account (it links automatically on first Pocket ID login with matching verified email)."),
        el("div", { class: "form-row" },
          el("div", {}, el("label", {}, "Email"), emailIn),
          el("div", {}, el("label", {}, "Display name"), nameIn),
          el("div", { style: "flex:0 0 120px" }, el("label", {}, "Role"), roleIn),
          el("div", {}, el("label", {}, "Password (optional)"), pwIn),
          el("button", { class: "btn primary", onclick: createUser }, "Add user"))),
      el("div", { class: "panel" },
        el("h2", {}, "Accounts"),
        users.length === 0 ? el("div", { class: "empty" }, el("strong", {}, "No user accounts yet"), "Create one above or sign in with Pocket ID SSO.") :
        el("div", { class: "table-wrap" }, el("table", { class: "ledger compact tbl-users" },
          el("thead", {}, el("tr", {}, el("th", { class: "idx" }, ""), el("th", {}, "User"), el("th", {}, "Role"), el("th", { class: "hide-md" }, "Auth"), el("th", { class: "hide-lg" }, "Groups"), el("th", { class: "hide-sm" }, "Status"), el("th", { class: "hide-lg" }, "Last login"), el("th", { class: "right" }, "Actions"))),
          el("tbody", {}, ...userRows)))),
      el("div", { class: "panel" },
        el("h2", {}, "SSO group default assignments"),
        el("p", { class: "muted", style: "margin:4px 0 12px" }, "When an SSO user mints a new personal token, matching Pocket ID group assignments are copied automatically."),
        el("div", { class: "form-row" },
          el("div", {}, el("label", {}, "Group name"), gNameIn),
          el("div", { style: "flex:0 0 130px" }, el("label", {}, "Kind"), gKind),
          el("div", {}, el("label", {}, "Target"), gTarget),
          el("div", { style: "flex:0 0 130px" }, el("label", {}, "Pin"), gPin),
          el("button", { class: "btn primary", onclick: addGroupAssign }, "Assign")),
        groupAssigns.length === 0 ? el("div", { class: "empty" }, el("strong", {}, "No group defaults configured")) :
        el("div", { class: "table-wrap" }, el("table", { class: "ledger compact tbl-group-assigns" },
          el("thead", {}, el("tr", {}, el("th", {}, "Group"), el("th", {}, "Kind"), el("th", {}, "Target"), el("th", {}, "Pin"), el("th", { class: "right" }, ""))),
          el("tbody", {}, ...groupAssigns.map((g) => el("tr", {},
            el("td", { class: "name cell-trunc", title: g.group_name }, g.group_name),
            el("td", { class: "muted cell-trunc" }, g.kind),
            el("td", { class: "name cell-trunc", title: g.target_name || "#" + g.target_id }, g.target_name || "#" + g.target_id),
            el("td", { class: "num cell-trunc", title: g.pin }, g.pin),
            el("td", { class: "right" }, el("button", { class: "btn small danger", onclick: async () => { await api(`/api/group-assignments/${g.id}`, { method: "DELETE", body: "{}" }); toast("Removed"); render(); } }, "Remove")))))))),
    );
  } catch (e) { app.replaceChildren(errorPanel(e)); }
}

// ---------- audit ----------
async function viewAudit(app) {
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
async function viewSettings(app) {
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
        providersCache = null;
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
        if (currentUser) currentUser.timezone = r.timezone.effective;
        toast("Time zone saved — live immediately");
        render();
      } catch (e) { toast(e.message, true); }
    };
    const resetTz = async () => {
      try {
        const r = await api("/api/settings/timezone", { method: "PUT", body: JSON.stringify({ timezone: null }) });
        if (currentUser) currentUser.timezone = r.timezone.effective;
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

// boot: restore cookie session via GET /api/me
const initial = location.hash.replace("#", "");
if (ALL_PAGES.some(([id]) => id === initial)) state.page = initial;
window.addEventListener("hashchange", () => {
  const p = location.hash.replace("#", "");
  if (ALL_PAGES.some(([id]) => id === p) && p !== state.page) { state.page = p; state.skill = null; state.token = null; render(); }
});
(async () => {
  try {
    currentUser = await api("/api/me");
  } catch {
    currentUser = null;
  }
  const nextUrl = safeNextUrl();
  if (currentUser && nextUrl) {
    location.href = nextUrl;
    return;
  }
  render();
})();
