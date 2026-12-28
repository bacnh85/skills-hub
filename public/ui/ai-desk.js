// AI desk: assistant chat (server-side sessions & proposals) + advisory batch jobs.
import { renderMarkdown, wireMarkdownInteractions } from "../markdown.js";
import { api, confirmDialog, el, errorPanel, fmtTime, fmtTip, pill, render, tableWrap, toast } from "./core.js";

export function proposalSummary(p) {
  if (p.action === "set_category") return `File ${p.skill} under ${p.category}${p.create ? " (new category)" : ""}`;
  if (p.action === "set_status") return `Set ${p.skill} → ${p.status}`;
  if (p.action === "set_tags") return `Tag ${p.skill}: ${(p.tags || []).join(", ")}`;
  return `Rewrite description of ${p.skill}`;
}

export async function viewAi(app) {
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

// ---- assistant chat: sessions and proposal application live server-side ----
export function buildChatPanel(panel, aiReady) {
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
    let busy = false;
    let applyAllBtn = null;
    const markRowApplied = (row) => {
      const btn = row.querySelector("button");
      if (btn) row.replaceChild(el("span", { class: "pill published" }, "applied"), btn);
    };
    const setBusy = (next) => {
      busy = next;
      for (const row of rows) {
        const btn = row.querySelector("button");
        if (btn) btn.disabled = next;
      }
      if (applyAllBtn) applyAllBtn.disabled = next;
    };
    let headRow = null;
    const syncHead = () => {
      if (!headRow) return;
      const remaining = proposals.filter((p) => !p.applied).length;
      if (remaining === 0) {
        headRow.remove();
        applyAllBtn = null;
      } else {
        const label = headRow.querySelector("span");
        if (label) label.textContent = `${remaining} proposals`;
      }
    };
    const applyOne = async (i) => {
      if (busy) return false;
      if (!msg.id) { toast("Save the chat session before applying proposals", true); return false; }
      setBusy(true);
      try {
        await api(`/api/ai/chat/messages/${msg.id}/proposals/apply`, {
          method: "POST",
          body: JSON.stringify({ index: i }),
        });
        proposals[i].applied = true;
        markRowApplied(rows[i]);
        syncHead();
        toast(proposalSummary(proposals[i]) + " — applied");
        return true;
      } catch (e) { toast(e.message, true); return false; }
      finally { setBusy(false); }
    };
    const rows = proposals.map((p, i) => {
      return el("div", { class: "proposal-row" },
        el("span", { class: "proposal-text" }, proposalSummary(p)),
        p.applied ? el("span", { class: "pill published" }, "applied") : el("button", { class: "btn small primary", onclick: () => applyOne(i) }, "Apply"));
    });
    const unapplied = proposals.filter((p) => !p.applied);
    const wrap = el("div", { class: "proposals" });
    if (unapplied.length > 1) {
      applyAllBtn = el("button", { class: "btn small", onclick: async () => {
        if (busy) return;
        if (!msg.id) { toast("Save the chat session before applying proposals", true); return; }
        setBusy(true);
        try {
          const res = await api(`/api/ai/chat/messages/${msg.id}/proposals/apply`, {
            method: "POST",
            body: JSON.stringify({ all: true }),
          });
          for (const idx of res.applied_indices || []) {
            proposals[idx].applied = true;
            markRowApplied(rows[idx]);
          }
          syncHead();
          if (res.failed) {
            toast(res.failed.error, true);
          } else {
            const count = (res.applied_indices || []).length;
            toast(`${count} proposal${count === 1 ? "" : "s"} applied`);
          }
        } catch (e) {
          toast(e.message, true);
        } finally {
          setBusy(false);
        }
      } }, "Apply all");
      headRow = el("div", { class: "proposal-row head" }, el("span", { class: "muted" }, `${unapplied.length} proposals`), applyAllBtn);
      wrap.append(headRow);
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
    // only strip the last proposal JSON fence when proposals are present (matches parseProposals in src/ai/desk.ts)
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
      "AI is not configured on this hub. Add an OpenAI-compatible endpoint under Settings (Ollama works: http://localhost:11434/v1) — no restart needed. Everything else in the hub works without it.")]),
    log,
    errorBox,
    el("div", { class: "chat-composer" }, input, send),
  );
  setBusy(!aiReady);
  draw();
  refreshSessions();
}

// job board (rendered under the chat)
export async function viewAiJobs(app, aiReady) {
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

export function renderJobResult(job) {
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
