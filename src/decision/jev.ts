import { z } from "zod";
import { LocalDecisionProvider } from "./local.js";
import type {
  ChoiceContext,
  ChoiceOption,
  ChoiceResult,
  DecisionProvider,
  DecisionProviderConfig,
  NoulResult,
  ScoreResult,
} from "./types.js";

const DEFAULT_OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const DEFAULT_JEV_MODEL = "google/gemini-2.5-flash-lite";
const DEFAULT_TIMEOUT_MS = 10_000;

const choiceResponseSchema = z.object({
  chosen_id: z.string().nullable(),
  confidence: z.number().min(0).max(1),
  reason: z.string().optional(),
});

const noulResponseSchema = z.object({
  decision: z.boolean(),
  confidence: z.number().min(0).max(1),
  reason: z.string().optional(),
});

const scoreResponseSchema = z.object({
  score: z.number().min(0).max(1),
  reason: z.string().optional(),
});

/**
 * TypeSafe Jev / OpenRouter calibrated System-1 DecisionProvider.
 *
 * Supports two transport modes automatically:
 * 1. Native Jev decision API when `VERILOOP_JEV_URL` / `JEV_API_URL` points to a Jev server
 *    (POST `/v1/choice`, `/v1/noul`, `/v1/score`).
 * 2. OpenRouter / OpenAI-compatible chat completions endpoint (default) with strict JSON
 *    response schema and optional fallback to local BM25 when offline.
 */
export class JevDecisionProvider implements DecisionProvider {
  readonly kind = "jev" as const;
  readonly name: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly nativeJev: boolean;
  private readonly timeoutMs: number;
  private readonly fallbackToLocal: boolean;
  private readonly fetchFn: typeof fetch;
  private readonly fallback = new LocalDecisionProvider();

  constructor(config: DecisionProviderConfig = {}) {
    const envJevUrl = process.env.VERILOOP_JEV_URL || process.env.JEV_API_URL;
    this.baseUrl = (config.baseUrl || envJevUrl || DEFAULT_OPENROUTER_URL).replace(/\/$/, "");
    this.apiKey =
      config.apiKey ||
      process.env.VERILOOP_JEV_API_KEY ||
      process.env.JEV_API_KEY ||
      process.env.VERILOOP_OPENROUTER_API_KEY ||
      process.env.OPENROUTER_API_KEY ||
      "";
    this.model = config.model || process.env.VERILOOP_DECISION_MODEL || DEFAULT_JEV_MODEL;
    this.nativeJev = !this.baseUrl.includes("/chat/completions") && Boolean(config.baseUrl || envJevUrl);
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fallbackToLocal = config.fallbackToLocal ?? true;
    this.fetchFn = config.fetchFn ?? fetch;
    this.name = this.nativeJev ? `jev:${this.model}` : `jev-openrouter:${this.model}`;
  }

  async choice(
    query: string,
    options: ChoiceOption[],
    context?: ChoiceContext,
  ): Promise<ChoiceResult> {
    const started = performance.now();
    if (options.length === 0) {
      return {
        chosenId: null,
        confidence: 0,
        margin: 0,
        scores: [],
        provider: this.name,
        latencyMs: 0,
      };
    }

    try {
      if (!this.apiKey && !this.nativeJev) {
        throw new Error("Missing API key (set OPENROUTER_API_KEY or VERILOOP_JEV_API_KEY)");
      }

      const raw = this.nativeJev
        ? await this.postJson(`${this.baseUrl}/v1/choice`, {
            model: this.model,
            query,
            options: options.map((o) => ({ id: o.id, label: o.label, description: o.description })),
            system_hint: context?.systemHint,
          })
        : await this.chatJson([
            context?.systemHint ?? "Select the single best matching option for the query, or null if none clearly applies.",
            'Return strict JSON: {"chosen_id": string | null, "confidence": number (0..1), "reason": string}.',
            `Query: ${query.slice(0, 1500)}`,
            "Options:",
            ...options.map((o) => `- ${o.id}: ${o.label} — ${(o.description ?? "").slice(0, 240)}`),
          ].join("\n"));

      const parsed = choiceResponseSchema.parse(raw);
      const validIds = new Set(options.map((o) => o.id));
      const matchedId = parsed.chosen_id && validIds.has(parsed.chosen_id) ? parsed.chosen_id : null;
      const threshold = context?.threshold ?? 0;
      const chosenId = matchedId && parsed.confidence >= threshold ? matchedId : null;
      const scores = options
        .map((o) => ({
          id: o.id,
          score: o.id === matchedId ? parsed.confidence : 0,
          probability:
            o.id === matchedId
              ? parsed.confidence
              : +((1 - parsed.confidence) / Math.max(options.length - 1, 1)).toFixed(4),
        }))
        .sort((a, b) => b.score - a.score);

      return {
        chosenId,
        confidence: +parsed.confidence.toFixed(4),
        margin: +(scores[0] ? scores[0].probability - (scores[1]?.probability ?? 0) : 0).toFixed(4),
        scores,
        provider: this.name,
        latencyMs: +(performance.now() - started).toFixed(2),
        reason: parsed.reason,
      };
    } catch (err) {
      if (this.fallbackToLocal) {
        const res = await this.fallback.choice(query, options, context);
        return {
          ...res,
          reason: `fallback(${this.name} error: ${err instanceof Error ? err.message : String(err)}); ${res.reason ?? ""}`,
        };
      }
      throw err;
    }
  }

  async noul(query: string, criterion: string): Promise<NoulResult> {
    const started = performance.now();
    try {
      if (!this.apiKey && !this.nativeJev) {
        throw new Error("Missing API key (set OPENROUTER_API_KEY or VERILOOP_JEV_API_KEY)");
      }
      const raw = this.nativeJev
        ? await this.postJson(`${this.baseUrl}/v1/noul`, { model: this.model, query, criterion })
        : await this.chatJson([
            'Return strict JSON: {"decision": boolean, "confidence": number (0..1), "reason": string}.',
            `Criterion: ${criterion}`,
            `Input: ${query.slice(0, 1500)}`,
          ].join("\n"));
      const parsed = noulResponseSchema.parse(raw);
      return {
        decision: parsed.decision,
        confidence: +parsed.confidence.toFixed(4),
        provider: this.name,
        latencyMs: +(performance.now() - started).toFixed(2),
        reason: parsed.reason,
      };
    } catch (err) {
      if (this.fallbackToLocal) {
        return this.fallback.noul(query, criterion);
      }
      throw err;
    }
  }

  async score(query: string, rubric: string): Promise<ScoreResult> {
    const started = performance.now();
    try {
      if (!this.apiKey && !this.nativeJev) {
        throw new Error("Missing API key (set OPENROUTER_API_KEY or VERILOOP_JEV_API_KEY)");
      }
      const raw = this.nativeJev
        ? await this.postJson(`${this.baseUrl}/v1/score`, { model: this.model, query, rubric })
        : await this.chatJson([
            'Return strict JSON: {"score": number (0..1), "reason": string}.',
            `Rubric: ${rubric}`,
            `Input: ${query.slice(0, 1500)}`,
          ].join("\n"));
      const parsed = scoreResponseSchema.parse(raw);
      return {
        score: +parsed.score.toFixed(4),
        provider: this.name,
        latencyMs: +(performance.now() - started).toFixed(2),
        reason: parsed.reason,
      };
    } catch (err) {
      if (this.fallbackToLocal) {
        return this.fallback.score(query, rubric);
      }
      throw err;
    }
  }

  private async postJson(url: string, body: unknown): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
      const res = await this.fetchFn(url, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        throw new Error(`Jev HTTP ${res.status}`);
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  private async chatJson(prompt: string): Promise<unknown> {
    const payload = (await this.postJson(this.baseUrl, {
      model: this.model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "You are a fast, calibrated System-1 decision model. Reply with valid JSON only." },
        { role: "user", content: prompt },
      ],
    })) as { choices?: Array<{ message?: { content?: string } }> };

    const text = payload.choices?.[0]?.message?.content?.trim() ?? "";
    const stripped = text.replace(/^```(?:json)?\s*\n/i, "").replace(/\n```\s*$/, "");
    return JSON.parse(stripped);
  }
}
