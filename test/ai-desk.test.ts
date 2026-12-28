import { test } from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../src/db.ts";
import { createCatalog } from "../src/skills/catalog.ts";
import { createHub } from "../src/hub.ts";
import {
  createAiDesk,
  parseProposals,
  buildChatSystemPrompt,
} from "../src/ai/desk.ts";
import type { LlmClient, LlmCompletion, LlmMessage, LlmModelProbe } from "../src/ai/llm.ts";
import type { AdminInfo, UserInfo } from "../src/auth.ts";

const ADMIN: AdminInfo = { kind: "admin", id: 1, name: "admin", role: "admin", via: "token" };
const EDITOR_A: UserInfo = {
  kind: "user",
  id: 10,
  email: "a@example.com",
  display_name: "Alice",
  role: "editor",
  groups: [],
  has_password: true,
  via: "session",
};
const EDITOR_B: UserInfo = {
  kind: "user",
  id: 11,
  email: "b@example.com",
  display_name: "Bob",
  role: "editor",
  groups: [],
  has_password: true,
  via: "session",
};
const VIEWER: UserInfo = {
  kind: "user",
  id: 12,
  email: "v@example.com",
  display_name: "Viewer",
  role: "viewer",
  groups: [],
  has_password: true,
  via: "session",
};

function makeFakeLlm(
  handler: (messages: LlmMessage[], opts?: { json?: boolean }) => LlmCompletion | Promise<LlmCompletion>,
  opts?: { configured?: boolean; probe?: LlmModelProbe },
): LlmClient {
  return {
    isConfigured: () => opts?.configured ?? true,
    complete: async (messages, cOpts) => handler(messages, cOpts),
    testConnection: async () => opts?.probe ?? { ok: true, ms: 5, models: ["mock-1"], model_configured: "mock-1", model_known: true },
  };
}

function setup(llm: LlmClient) {
  const db = openDatabase(":memory:");
  db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (10, 'a@example.com', 'Alice', 'editor')").run();
  db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (11, 'b@example.com', 'Bob', 'editor')").run();
  db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (12, 'v@example.com', 'Viewer', 'viewer')").run();
  const auditEvents: { kind: string; id: number | null; action: string; detail: unknown }[] = [];
  const audit = (kind: "admin" | "user" | "token" | "system", id: number | null, action: string, detail?: unknown) => {
    auditEvents.push({ kind, id, action, detail });
  };
  const catalog = createCatalog({ db, publicSkillAccess: false, audit });
  const aiDesk = createAiDesk({ db, catalog, llm, audit });

  const s1 = catalog.for(ADMIN).publish({
    skillName: "alpha-skill",
    semver: "1.0.0",
    body: "Detailed instructions for alpha skill workflow.\n".repeat(6),
    frontmatter: { description: "Short desc" },
    publish: true,
    createIfMissing: true,
  });
  assert.equal(s1.ok, true);

  const s2 = catalog.for(ADMIN).publish({
    skillName: "beta-skill",
    semver: "1.0.0",
    body: "Detailed instructions for beta skill workflow.\n".repeat(6),
    frontmatter: { description: "Generate structured release summaries from commits. Use when preparing release notes." },
    publish: true,
    createIfMissing: true,
  });
  assert.equal(s2.ok, true);

  return { db, catalog, aiDesk, auditEvents };
}

test("parseProposals extracts last valid JSON fence and buildChatSystemPrompt truncates cleanly", () => {
  const content = [
    "Draft example:",
    "```json\n[{\"action\":\"set_status\",\"skill\":\"ignored\",\"status\":\"draft\"}]\n```",
    "Actual plan:",
    "```json",
    JSON.stringify([
      { action: "set_category", skill: "alpha-skill", category: "ops", create: true },
      { action: "set_status", skill: "alpha-skill", status: "invalid" },
      { action: "delete_everything", skill: "alpha-skill" },
      { action: "set_tags", skill: "alpha-skill", tags: ["ci", "ops"] },
    ]),
    "```",
  ].join("\n");

  const proposals = parseProposals(content);
  assert.equal(proposals.length, 2);
  assert.equal(proposals[0].action, "set_category");
  assert.equal(proposals[1].action, "set_tags");

  const prompt = buildChatSystemPrompt({
    categories: ["dev"],
    collections: ["core"],
    totalSkills: 95,
    skills: [
      { name: "alpha-skill", status: "published", category: null, tags: ["ci"], flagged: true, description: "Alpha desc" },
    ],
  });
  assert.match(prompt, /Skills Hub catalog assistant/);
  assert.match(prompt, /alpha-skill · published · uncategorized · \[ci\] \[flagged\] — Alpha desc/);
  assert.match(prompt, /\(\+15 more not listed\)/);
});

test("chat session privacy, RBAC, and upstream error mapping", async () => {
  let failNext = false;
  const { aiDesk } = setup(
    makeFakeLlm(async () => {
      if (failNext) throw new Error("provider 503");
      return { content: "All good.", reasoning: "brief thought" };
    }),
  );

  // Viewer rejected everywhere
  assert.equal((await aiDesk.for(VIEWER).chat({ message: "hi" })).ok, false);
  assert.equal(aiDesk.for(VIEWER).listSessions().ok, false);
  assert.equal(aiDesk.for(VIEWER).applyProposal({ action: "set_status", skill: "alpha-skill", status: "draft" }).ok, false);

  // Editor A creates a session
  const turn = await aiDesk.for(EDITOR_A).chat({ session_id: "sess-alice-0001", message: "hello" });
  assert.equal(turn.ok, true);
  assert.equal(turn.value.reasoning, "brief thought");
  assert.equal(typeof turn.value.message_id, "number");

  // Editor B cannot see Alice's session or apply proposals on Alice's message
  const bobList = aiDesk.for(EDITOR_B).listSessions();
  assert.equal(bobList.ok, true);
  assert.deepEqual(bobList.value, []);
  const bobGet = aiDesk.for(EDITOR_B).getSession("sess-alice-0001");
  assert.equal(bobGet.ok, false);
  assert.equal(bobGet.error.code, "not_found");
  const bobApply = aiDesk.for(EDITOR_B).applyMessageProposals(turn.value.message_id!, { all: true });
  assert.equal(bobApply.ok, false);
  assert.equal(bobApply.error.code, "not_found");

  // Upstream failure maps to upstream (502)
  failNext = true;
  const failed = await aiDesk.for(EDITOR_A).chat({ session_id: "sess-alice-0001", message: "again" });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, "upstream");
});

test("server-side proposal apply supports all 4 actions, idempotency, and stop-on-first-failure for all: true", async () => {
  const proposalsJson = JSON.stringify([
    { action: "set_category", skill: "alpha-skill", category: "ops", create: true },
    { action: "set_tags", skill: "alpha-skill", tags: ["deploy", "ops"] },
    { action: "set_description", skill: "alpha-skill", description: "Automate alpha workflows cleanly. Use when deploying alpha services." },
    { action: "set_status", skill: "alpha-skill", status: "deprecated" },
  ]);
  const { aiDesk, catalog, db } = setup(
    makeFakeLlm(async () => ({ content: `Plan:\n\`\`\`json\n${proposalsJson}\n\`\`\`` })),
  );

  const turn = await aiDesk.for(EDITOR_A).chat({ session_id: "sess-apply-0001", message: "clean up alpha" });
  assert.equal(turn.ok, true);
  const msgId = turn.value.message_id!;

  // Apply single index 0
  const one = aiDesk.for(EDITOR_A).applyMessageProposals(msgId, { index: 0 });
  assert.equal(one.ok, true);
  assert.deepEqual(one.value.applied_indices, [0]);
  assert.equal(one.value.proposals[0].applied, true);
  assert.equal(one.value.proposals[1].applied, false);

  // Re-applying already-applied index is idempotent
  const repeat = aiDesk.for(EDITOR_A).applyMessageProposals(msgId, { index: 0 });
  assert.equal(repeat.ok, true);
  assert.deepEqual(repeat.value.applied_indices, []);

  // Apply all remaining
  const all = aiDesk.for(EDITOR_A).applyMessageProposals(msgId, { all: true });
  assert.equal(all.ok, true);
  assert.deepEqual(all.value.applied_indices, [1, 2, 3]);
  assert.equal(all.value.failed, undefined);

  const detail = catalog.for(ADMIN).getSkill("alpha-skill");
  assert.equal(detail.ok, true);
  assert.equal(detail.value.category, "ops");
  assert.deepEqual(detail.value.tags, ["deploy", "ops"]);
  assert.equal(detail.value.status, "deprecated");
  assert.match(detail.value.current?.frontmatter.description as string, /Automate alpha/);

  // Stop-on-first-failure: index 0 succeeds and persists, index 1 fails, index 2 stays unapplied
  const partialProposals = JSON.stringify([
    { action: "set_status", skill: "beta-skill", status: "draft", applied: false },
    { action: "set_status", skill: "nonexistent-skill", status: "draft", applied: false },
    { action: "set_tags", skill: "beta-skill", tags: ["after-fail"], applied: false },
  ]);
  const r = db
    .prepare("INSERT INTO chat_messages (session_id, user_id, role, content, proposals_json) VALUES (?, ?, 'assistant', 'x', ?)")
    .run("sess-apply-0001", EDITOR_A.id, partialProposals);
  const partialId = Number(r.lastInsertRowid);

  const partialRes = aiDesk.for(EDITOR_A).applyMessageProposals(partialId, { all: true });
  assert.equal(partialRes.ok, true);
  assert.deepEqual(partialRes.value.applied_indices, [0]);
  assert.equal(partialRes.value.failed?.index, 1);
  assert.equal(partialRes.value.proposals[0].applied, true);
  assert.equal(partialRes.value.proposals[1].applied, false);
  assert.equal(partialRes.value.proposals[2].applied, false);
  assert.equal(catalog.for(ADMIN).getSkill("beta-skill").ok && catalog.for(ADMIN).getSkill("beta-skill").value.status, "draft");
});

test("AI jobs enforce admin RBAC and run deterministically via runNextQueuedJob", async () => {
  let failJob = false;
  const { aiDesk, auditEvents } = setup(
    makeFakeLlm(async (messages) => {
      if (failJob) throw new Error("boom");
      const text = JSON.stringify(messages);
      if (text.includes("Existing categories")) {
        return { content: JSON.stringify({ category: "dev", new_category: false, reason: "tooling" }) };
      }
      if (text.includes("overlap")) {
        return { content: JSON.stringify({ duplicate: true, reason: "same job" }) };
      }
      return { content: JSON.stringify({ description: "Improved alpha workflow description. Use when running alpha." }) };
    }),
  );

  // Editor cannot manage jobs or test connection
  assert.equal(aiDesk.for(EDITOR_A).enqueueJob("categorize").ok, false);
  assert.equal(aiDesk.for(EDITOR_A).listJobs().ok, false);
  assert.equal(aiDesk.for(EDITOR_A).getJob(1).ok, false);
  assert.equal((await aiDesk.for(EDITOR_A).testConnection()).ok, false);

  // Empty queue is a clean no-op
  assert.deepEqual(await aiDesk.system().runNextQueuedJob(), { ran: false });

  // Run all three job kinds deterministically
  const jCat = aiDesk.for(ADMIN).enqueueJob("categorize");
  const jDup = aiDesk.for(ADMIN).enqueueJob("dedupe_review");
  const jImp = aiDesk.for(ADMIN).enqueueJob("improve_descriptions");
  assert.equal(jCat.ok && jDup.ok && jImp.ok, true);
  if (!jCat.ok || !jDup.ok || !jImp.ok) return;

  assert.deepEqual(await aiDesk.system().runNextQueuedJob(), { ran: true, jobId: jCat.value.id, status: "done" });
  assert.deepEqual(await aiDesk.system().runNextQueuedJob(), { ran: true, jobId: jDup.value.id, status: "done" });
  assert.deepEqual(await aiDesk.system().runNextQueuedJob(), { ran: true, jobId: jImp.value.id, status: "done" });

  assert.equal((aiDesk.for(ADMIN).getJob(jCat.value.id) as any).value.result.suggestions.length, 2);
  assert.equal((aiDesk.for(ADMIN).getJob(jDup.value.id) as any).value.result.duplicates.length, 1);
  assert.equal((aiDesk.for(ADMIN).getJob(jImp.value.id) as any).value.result.suggestions.length, 1);
  assert.equal(auditEvents.filter((e) => e.action === "ai.job.done").length, 3);

  // Failure path marks job error without throwing
  const jErr = aiDesk.for(ADMIN).enqueueJob("categorize");
  assert.equal(jErr.ok, true);
  if (!jErr.ok) return;
  failJob = true;
  const errRun = await aiDesk.system().runNextQueuedJob();
  assert.equal(errRun.ran, true);
  assert.equal(errRun.status, "error");
  assert.equal((aiDesk.for(ADMIN).getJob(jErr.value.id) as any).value.error, "boom");
});

test("createHub accepts injected llmClient and retires PUT /api/ai/chat/messages/:id/proposals", async () => {
  const llm = makeFakeLlm(async () => ({
    content: 'Done.\n```json\n[{"action":"set_category","skill":"desk-skill","category":"ops","create":true}]\n```',
  }));
  const hub = await createHub({ dbPath: ":memory:", env: { ADMIN_TOKEN: "sk_ai" }, llmClient: llm });
  const headers = { authorization: "Bearer sk_ai", "content-type": "application/json" };
  try {
    const created = await hub.app.inject({
      method: "POST",
      url: "/api/skills",
      headers,
      payload: {
        name: "desk-skill",
        description: "Test skill for injected AI Desk HTTP route tests. Use when verifying AI Desk.",
        body: "Run step 1 and step 2.\n".repeat(6),
      },
    });
    assert.equal(created.statusCode, 201);

    const probe = await hub.app.inject({
      method: "POST",
      url: "/api/settings/ai/test",
      headers: { authorization: "Bearer sk_ai" },
    });
    assert.equal(probe.statusCode, 200);
    assert.equal(probe.json().ok, true);
    assert.deepEqual(probe.json().models, ["mock-1"]);

    const chat = await hub.app.inject({
      method: "POST",
      url: "/api/ai/chat",
      headers,
      payload: { session_id: "sess-http-0001", message: "categorize desk-skill" },
    });
    assert.equal(chat.statusCode, 200);
    const msgId = chat.json().message_id;

    // Retired PUT endpoint returns 404
    const putOld = await hub.app.inject({
      method: "PUT",
      url: `/api/ai/chat/messages/${msgId}/proposals`,
      headers,
      payload: { proposals: [] },
    });
    assert.equal(putOld.statusCode, 404);

    // Server-side apply endpoint mutates Catalog and persists applied: true
    const applyRes = await hub.app.inject({
      method: "POST",
      url: `/api/ai/chat/messages/${msgId}/proposals/apply`,
      headers,
      payload: { index: 0 },
    });
    assert.equal(applyRes.statusCode, 200);
    assert.equal(applyRes.json().proposals[0].applied, true);

    const skill = await hub.app.inject({
      method: "GET",
      url: "/api/skills/desk-skill",
      headers: { authorization: "Bearer sk_ai" },
    });
    assert.equal(skill.json().category, "ops");
  } finally {
    await hub.close();
  }
});

test("applyMessageProposals rolls back cleanly when chat_messages update fails inside enclosing transaction", () => {
  const proposalsJson = JSON.stringify([
    { action: "set_status", skill: "alpha-skill", status: "draft", applied: false },
  ]);
  const { aiDesk, catalog, db } = setup(makeFakeLlm(async () => ({ content: "unused" })));
  const r = db
    .prepare("INSERT INTO chat_messages (session_id, user_id, role, content, proposals_json) VALUES (?, ?, 'assistant', 'x', ?)")
    .run("sess-atom-0001", EDITOR_A.id, proposalsJson);
  const msgId = Number(r.lastInsertRowid);

  // Trigger a failure on the proposals_json update AFTER Catalog.updateSkill ran
  db.exec(`
    CREATE TRIGGER fail_proposal_update BEFORE UPDATE OF proposals_json ON chat_messages
    BEGIN
      SELECT RAISE(ABORT, 'simulated persistence failure');
    END;
  `);

  assert.throws(
    () => aiDesk.for(EDITOR_A).applyMessageProposals(msgId, { index: 0 }),
    /simulated persistence failure/,
  );

  // Catalog status MUST remain 'published' because the outer transaction rolled back the savepoint
  const skillAfter = catalog.for(ADMIN).getSkill("alpha-skill");
  assert.equal(skillAfter.ok, true);
  if (skillAfter.ok) assert.equal(skillAfter.value.status, "published");
  const msgAfter = db.prepare("SELECT proposals_json FROM chat_messages WHERE id = ?").get(msgId) as {
    proposals_json: string;
  };
  assert.equal(JSON.parse(msgAfter.proposals_json)[0].applied, false);

  db.close();
});
