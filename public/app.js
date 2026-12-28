// Skills Hub admin SPA — native ESM entry point, no build step, hash routing.
import {
  $,
  ALL_PAGES,
  api,
  el,
  getCurrentUser,
  go,
  initTheme,
  openAccountModal,
  render,
  safeNextUrl,
  setCurrentUser,
  setRenderer,
  signOut,
  state,
  visiblePages,
} from "./ui/core.js";
import { viewEditor } from "./ui/editor.js";
import { viewPending, viewSkills, viewTaxonomy } from "./ui/catalog.js";
import { viewTokens, viewUsers } from "./ui/access.js";
import { viewSources } from "./ui/sources.js";
import { viewAi } from "./ui/ai-desk.js";
import { renderLogin, viewAudit, viewDashboard, viewSettings } from "./ui/admin.js";

const VIEWS = {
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

function renderApp() {
  const user = getCurrentUser();
  const nav = $("#nav");
  const badge = $("#user-badge");
  nav.replaceChildren();
  if (badge) badge.replaceChildren();
  if (user) {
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
          el("span", {}, user.display_name || user.email || "admin"),
          el("span", { class: "role-tag" }, user.role)),
        el("button", { class: "tb-btn", type: "button", onclick: signOut }, "Sign out"),
      );
    }
  }
  const app = $("#app");
  if (!user) return renderLogin(app);
  if (state.editor) return viewEditor(app);
  const view = VIEWS[state.page] || viewDashboard;
  view(app);
}

initTheme();
setRenderer(renderApp);

// boot: restore cookie session via GET /api/me
const initial = location.hash.replace("#", "");
if (ALL_PAGES.some(([id]) => id === initial)) state.page = initial;
window.addEventListener("hashchange", () => {
  const p = location.hash.replace("#", "");
  if (ALL_PAGES.some(([id]) => id === p) && p !== state.page) {
    state.page = p;
    state.skill = null;
    state.token = null;
    render();
  }
});

(async () => {
  try {
    setCurrentUser(await api("/api/me"));
  } catch {
    setCurrentUser(null);
  }
  const nextUrl = safeNextUrl();
  if (getCurrentUser() && nextUrl) {
    location.href = nextUrl;
    return;
  }
  render();
})();
