// Upstream sources management, preview, update checks, and import flows.
import { api, confirmDialog, el, errorPanel, fmtTip, go, isAdmin, render, state, tableWrap, tagChips, toast } from "./core.js";

export function previewStatusPill(r) {
  if (r.security_flags?.length) {
    return el("span", { class: "pill flag", title: r.security_flags.join("\n") }, `${r.security_flags.length} flag${r.security_flags.length === 1 ? "" : "s"}`);
  }
  if (r.status === "conflict") return el("span", { class: "pill flag", title: r.conflict_reason || "Name collision" }, "conflict");
  if (r.status === "adoptable") return el("span", { class: "pill pending", title: "Existing unlinked import — enable 'Adopt unlinked' to link" }, "adopt");
  if (r.status === "update") return el("span", { class: "pill pending", title: r.local_modified ? "Updated upstream (skill has local edits; will land pending)" : "Updated upstream" }, r.local_modified ? "update*" : "update");
  if (r.status === "unchanged") return el("span", { class: "pill draft" }, "unchanged");
  return el("span", { class: "pill published" }, "new");
}

export function sourceSettingsDialog(s, onSaved) {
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

export async function viewSources(app) {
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

export function renderSecurityNote() {
  return el("p", { class: "muted", style: "font-size:0.8125rem;margin:16px 0 0" },
    "Every import is scanned before it lands: malformed frontmatter is rejected, and prompt-injection or credential patterns force the skill to draft with the flags shown on its record.");
}
