import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { syncErrorHttpStatus, type SyncError } from "../ingest/sync.ts";
import { aiDeskErrorHttpStatus, type AiDeskError } from "../ai/desk.ts";
import { requireRole, actorOf } from "../auth.ts";
import type { HubContext } from "../hub.ts";

function sendAiDeskError(reply: any, error: AiDeskError) {
  return reply.code(aiDeskErrorHttpStatus(error.code)).send({
    error: error.message,
    ...(error.lint ? { lint: error.lint } : {}),
  });
}

function sendSyncError(reply: any, error: SyncError) {
  return reply.code(syncErrorHttpStatus(error.code)).send({
    error: error.message,
    ...(error.code === "conflict" && error.existingId != null ? { id: error.existingId } : {}),
  });
}

export function registerOpsRoutes(app: FastifyInstance, ctx: HubContext) {
  // ---------- EDITOR + ADMIN: imports, AI chat (private per user), apply proposals ----------
  app.register(async (scope) => {
    scope.addHook("preHandler", requireRole(ctx, "editor"));

    // dry run: fetch + scan, store nothing
    scope.post("/api/import/preview", async (req, reply) => {
      const p = z
        .object({
          url: z.string().min(4),
          author: z.string().max(64).optional(),
          name_prefix: z.string().max(32).optional(),
          adopt_unlinked: z.boolean().optional(),
        })
        .parse(req.body);
      const res = await ctx.upstreamSync.for(actorOf(req)).previewImport(p);
      return res.ok ? res.value : sendSyncError(reply, res.error);
    });

    scope.post("/api/import/run", async (req, reply) => {
      const parsedBody = z
        .object({
          url: z.string().min(4),
          skills: z.array(z.string().min(1)).min(1).optional(),
          author: z.string().max(64).optional(),
          name_prefix: z.string().max(32).optional(),
          sync_mode: z.enum(["all", "selected"]).optional(),
          require_approval: z.boolean().optional(),
          adopt_unlinked: z.boolean().optional(),
          auto_refresh_hours: z.number().int().min(1).nullable().optional(),
        })
        .safeParse(req.body);
      if (!parsedBody.success) return reply.code(400).send({ error: parsedBody.error.issues[0]?.message ?? "invalid body" });
      const res = await ctx.upstreamSync.for(actorOf(req)).importFromUrl(parsedBody.data);
      return res.ok ? res.value : sendSyncError(reply, res.error);
    });

    // Sources read / check / manual sync (Editor + Admin)
    scope.get("/api/sources", async (req, reply) => {
      const res = ctx.upstreamSync.for(actorOf(req)).listSources();
      return res.ok ? res.value : sendSyncError(reply, res.error);
    });

    scope.post("/api/sources/:id/check", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const res = await ctx.upstreamSync.for(actorOf(req)).checkSourceUpdates(id);
      return res.ok ? res.value : sendSyncError(reply, res.error);
    });

    scope.post("/api/sources/:id/run", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const p = z
        .object({
          skills: z.array(z.string().min(1)).min(1).optional(),
          adopt_unlinked: z.boolean().optional(),
        })
        .parse((req as any).body ?? {});
      const res = await ctx.upstreamSync.for(actorOf(req)).syncSource(id, p);
      return res.ok ? res.value : sendSyncError(reply, res.error);
    });

    scope.post("/api/skills/:name/sync", async (req, reply) => {
      const { name } = z.object({ name: z.string().min(1) }).parse((req as any).params);
      const res = await ctx.upstreamSync.for(actorOf(req)).syncSkill(name);
      return res.ok ? res.value : sendSyncError(reply, res.error);
    });

    // ---------- AI chat (sessions scoped privately per user) ----------
    scope.post("/api/ai/chat", async (req, reply) => {
      const parsed = z
        .object({
          session_id: z.string().min(8).max(64).optional(),
          message: z.string().min(1).max(32000),
        })
        .safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid body" });
      const res = await ctx.aiDesk.for(actorOf(req)).chat(parsed.data);
      return res.ok ? res.value : sendAiDeskError(reply, res.error);
    });

    scope.get("/api/ai/chat/sessions", async (req, reply) => {
      const res = ctx.aiDesk.for(actorOf(req)).listSessions();
      return res.ok ? res.value : sendAiDeskError(reply, res.error);
    });

    scope.get("/api/ai/chat/sessions/:id", async (req, reply) => {
      const parsed = z.string().min(8).max(64).safeParse((req as any).params.id);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid id" });
      const res = ctx.aiDesk.for(actorOf(req)).getSession(parsed.data);
      return res.ok ? res.value : sendAiDeskError(reply, res.error);
    });

    scope.delete("/api/ai/chat/sessions/:id", async (req, reply) => {
      const parsed = z.string().min(8).max(64).safeParse((req as any).params.id);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid id" });
      const res = ctx.aiDesk.for(actorOf(req)).deleteSession(parsed.data);
      return res.ok ? res.value : sendAiDeskError(reply, res.error);
    });

    scope.post("/api/ai/chat/messages/:id/proposals/apply", async (req, reply) => {
      const parsedId = z.coerce.number().int().positive().safeParse((req as any).params.id);
      if (!parsedId.success) return reply.code(400).send({ error: "invalid message id" });
      const parsedBody = z
        .union([z.object({ index: z.number().int().min(0) }), z.object({ all: z.literal(true) })])
        .safeParse(req.body);
      if (!parsedBody.success) return reply.code(400).send({ error: parsedBody.error.issues[0]?.message ?? "invalid body" });
      const res = ctx.aiDesk.for(actorOf(req)).applyMessageProposals(parsedId.data, parsedBody.data);
      return res.ok ? res.value : sendAiDeskError(reply, res.error);
    });

    // apply an AI suggestion through AI Desk -> Catalog (AI never mutates directly)
    scope.post("/api/ai/apply/categorize", async (req, reply) => {
      const p = z.object({ skill: z.string(), category: z.string(), create: z.boolean().default(false) }).parse(req.body);
      const res = ctx.aiDesk.for(actorOf(req)).applyProposal({
        action: "set_category",
        skill: p.skill,
        category: p.category,
        create: p.create,
      });
      return res.ok ? res.value : sendAiDeskError(reply, res.error);
    });

    scope.post("/api/ai/apply/description", async (req, reply) => {
      const p = z.object({ version_id: z.number(), description: z.string().min(1).max(1024) }).parse(req.body);
      const res = ctx.aiDesk.for(actorOf(req)).applyProposal({
        action: "set_description",
        version_id: p.version_id,
        description: p.description,
      });
      return res.ok ? res.value : sendAiDeskError(reply, res.error);
    });
  });

  // ---------- ADMIN ONLY: source config/delete & batch AI jobs ----------
  app.register(async (scope) => {
    scope.addHook("preHandler", requireRole(ctx, "admin"));

    scope.post("/api/sources", async (req, reply) => {
      const p = z
        .object({
          url: z.string().min(4),
          author: z.string().max(64).optional(),
          name_prefix: z.string().max(32).optional(),
          sync_mode: z.enum(["all", "selected"]).default("all"),
          require_approval: z.boolean().default(false),
          auto_refresh_hours: z.number().int().min(1).nullable().default(null),
        })
        .parse(req.body);
      const res = ctx.upstreamSync.for(actorOf(req)).createSource(p);
      if (!res.ok) return sendSyncError(reply, res.error);
      reply.code(201);
      return { id: res.value.id, kind: res.value.kind, author: res.value.author, name_prefix: res.value.name_prefix };
    });

    scope.patch("/api/sources/:id", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const p = z
        .object({
          author: z.string().max(64).nullable().optional(),
          name_prefix: z.string().max(32).optional(),
          sync_mode: z.enum(["all", "selected"]).optional(),
          require_approval: z.boolean().optional(),
          auto_refresh_hours: z.number().int().min(1).nullable().optional(),
          enabled: z.boolean().optional(),
        })
        .parse(req.body ?? {});
      const res = ctx.upstreamSync.for(actorOf(req)).updateSource(id, p);
      return res.ok ? res.value : sendSyncError(reply, res.error);
    });

    scope.delete("/api/sources/:id", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const res = ctx.upstreamSync.for(actorOf(req)).deleteSource(id);
      return res.ok ? res.value : sendSyncError(reply, res.error);
    });

    scope.post("/api/ai/jobs", async (req, reply) => {
      const p = z
        .object({ kind: z.enum(["categorize", "dedupe_review", "improve_descriptions"]), params: z.record(z.any()).default({}) })
        .parse(req.body);
      const res = ctx.aiDesk.for(actorOf(req)).enqueueJob(p.kind, p.params);
      if (!res.ok) return sendAiDeskError(reply, res.error);
      reply.code(201);
      return res.value;
    });

    scope.get("/api/ai/jobs", async (req, reply) => {
      const res = ctx.aiDesk.for(actorOf(req)).listJobs();
      return res.ok ? res.value : sendAiDeskError(reply, res.error);
    });

    scope.get("/api/ai/jobs/:id", async (req, reply) => {
      const { id } = z.object({ id: z.coerce.number() }).parse((req as any).params);
      const res = ctx.aiDesk.for(actorOf(req)).getJob(id);
      return res.ok ? res.value : sendAiDeskError(reply, res.error);
    });
  });
}
