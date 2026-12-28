// Catalog views: skills list, skill detail, bundled file viewer, pending queue, and taxonomy.
import { renderMarkdown, scrollToMarkdownSlug, splitFrontmatter, wireMarkdownInteractions } from "../markdown.js";
import { api, confirmDialog, copyBtn, dirOf, el, errorPanel, fmtTime, fmtTip, go, isAdmin, isEditorOrAdmin, pill, render, segToggle, state, tableWrap, tagChips, toast } from "./core.js";
import { clearDraft, draftFilesChanged, loadCodeMirror, loadDraft, modeForPath } from "./editor.js";

// ---------- skills ----------
export async function viewSkills(app) {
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
        for (const s of items) {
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

export function newSkillDialog(cats) {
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

export async function viewSkillDetail(app, name) {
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
export async function openFileViewer(name, versionId, f, allFiles = [], opts = {}) {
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
export async function viewPending(app) {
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
export async function viewTaxonomy(app) {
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
