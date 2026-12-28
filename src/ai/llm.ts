import type { AiSettings } from "../config.ts";

export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmCompletion {
  content: string;
  reasoning?: string;
}

export interface LlmModelProbe {
  ok: boolean;
  detail?: string;
  ms?: number;
  models?: string[];
  model_configured?: string | null;
  model_known?: boolean | null;
}

export interface LlmClient {
  isConfigured(): boolean;
  complete(messages: LlmMessage[], opts?: { json?: boolean }): Promise<LlmCompletion>;
  testConnection(): Promise<LlmModelProbe>;
}

export function createOpenAiLlmClient(opts: {
  getConfig: () => AiSettings;
  fetch: typeof globalThis.fetch;
}): LlmClient {
  return {
    isConfigured() {
      return Boolean(opts.getConfig().base_url);
    },

    async complete(messages, completeOpts = {}) {
      const cfg = opts.getConfig();
      const { base_url: baseUrl, api_key: apiKey, model } = cfg;
      if (!baseUrl) {
        throw new Error("AI not configured: set AI_BASE_URL or add it in Settings → AI desk");
      }
      const res = await opts.fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: model ?? "default",
          messages,
          ...(completeOpts.json ? { response_format: { type: "json_object" } } : {}),
          // medium = the common default; omitting the field keeps strict endpoints happy
          ...(cfg.thinking_level && cfg.thinking_level !== "medium"
            ? { reasoning_effort: cfg.thinking_level }
            : {}),
        }),
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) {
        throw new Error(`AI request failed: ${res.status} ${await res.text().catch(() => "")}`);
      }
      const data = (await res.json()) as any;
      const msg = data.choices?.[0]?.message;
      return { content: msg?.content ?? "", reasoning: msg?.reasoning ?? msg?.reasoning_content };
    },

    async testConnection() {
      const ai = opts.getConfig();
      if (!ai.base_url) return { ok: false, detail: "No AI endpoint configured" };
      const started = Date.now();
      try {
        const res = await opts.fetch(`${ai.base_url.replace(/\/$/, "")}/models`, {
          headers: { ...(ai.api_key ? { authorization: `Bearer ${ai.api_key}` } : {}) },
        });
        if (!res.ok) {
          return { ok: false, detail: `Endpoint responded ${res.status}`, ms: Date.now() - started };
        }
        const data = (await res.json().catch(() => null)) as any;
        const models: string[] = Array.isArray(data?.data)
          ? data.data.map((m: any) => m?.id).filter(Boolean)
          : [];
        return {
          ok: true,
          ms: Date.now() - started,
          models,
          model_configured: ai.model || null,
          model_known: ai.model ? models.includes(ai.model) : null,
        };
      } catch (e: any) {
        return { ok: false, detail: e?.message ?? "request failed", ms: Date.now() - started };
      }
    },
  };
}
