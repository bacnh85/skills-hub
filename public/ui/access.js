// Access views: personal/client tokens, assignment matrix, users, and SSO group defaults.
import { formatTzOffset } from "../time.js";
import { activeTz, api, confirmDialog, copyBtn, el, errorPanel, fmtTime, fmtTip, go, isAdmin, isEditorOrAdmin, mcpJson, render, state, tableWrap, tagChips, toast } from "./core.js";

// ---------- tokens + assignment matrix ----------
export async function viewTokens(app) {
  if (state.token) return viewTokenDetail(app, state.token);
  app.replaceChildren(el("div", { class: "empty" }, "Reading tokens…"));
  try {
    const tokens = await api("/api/tokens");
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

export async function viewTokenDetail(app, tokenId) {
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

// ---------- users & group default assignments (admin) ----------
export async function viewUsers(app) {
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
