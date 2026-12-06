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

const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
const DEFAULT_OLLAMA_MODEL = "qwen2.5:1.5b";
const DEFAULT_TIMEOUT_MS = 8_000;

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
 * Local small-model DecisionProvider over Ollama's HTTP /api/chat endpoint.
 * Zero SaaS, fully local, uses structured JSON output with optional fallback to local BM25.
 */
export class OllamaDecisionProvider implements DecisionProvider {
  readonly kind = "ollama" as const;
  readonly name: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fallbackToLocal: boolean;
  private readonly fetchFn: typeof fetch;
  private readonly fallback = new LocalDecisionProvider();

  constructor(config: DecisionProviderConfig = {}) {
    this.baseUrl = (config.baseUrl || process.env.VERILOOP_OLLAMA_URL || process.env.OLLAMA_HOST || DEFAULT_OLLAMA_URL).replace(/\/$/, "");
    this.model = config.model || process.env.VERILOOP_OLLAMA_MODEL || DEFAULT_OLLAMA_MODEL;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fallbackToLocal = config.fallbackToLocal ?? true;
    this.fetchFn = config.fetchFn ?? fetch;
    this.name = `ollama:${this.model}`;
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

    const optionList = options
      .map((o) => `- id: "${o.id}" | label: "${o.label}" | description: "${(o.description ?? "").slice(0, 220)}"`)
      .join("\n");

    const prompt = [
      context?.systemHint ?? "Select the single best matching option for the user query, or null if none clearly applies.",
      "Respond ONLY with JSON: {\"chosen_id\": string | null, \"confidence\": number (0..1), \"reason\": string}.",
      "",
      `Query: ${query.slice(0, 1200)}`,
      "",
      "Options:",
      optionList,
    ].join("\n");

    try {
      const json = await this.callJson(prompt);
      const parsed = choiceResponseSchema.parse(json);
      const validIds = new Set(options.map((o) => o.id));
      const matchedId = parsed.chosen_id && validIds.has(parsed.chosen_id) ? parsed.chosen_id : null;
      const threshold = context?.threshold ?? 0;
      const chosenId = matchedId && parsed.confidence >= threshold ? matchedId : null;
      const scores = options.map((o) => ({
        id: o.id,
        score: o.id === matchedId ? parsed.confidence : 0,
        probability: o.id === matchedId ? parsed.confidence : +((1 - parsed.confidence) / Math.max(options.length - 1, 1)).toFixed(4),
      }));
      scores.sort((a, b) => b.score - a.score);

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
    const prompt = [
      "Answer this binary decision strictly as JSON: {\"decision\": boolean, \"confidence\": number (0..1), \"reason\": string}.",
      `Criterion: ${criterion}`,
      `Input: ${query.slice(0, 1200)}`,
    ].join("\n");

    try {
      const json = await this.callJson(prompt);
      const parsed = noulResponseSchema.parse(json);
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
    const prompt = [
      "Score the input against the rubric from 0.0 to 1.0 strictly as JSON: {\"score\": number (0..1), \"reason\": string}.",
      `Rubric: ${rubric}`,
      `Input: ${query.slice(0, 1200)}`,
    ].join("\n");

    try {
      const json = await this.callJson(prompt);
      const parsed = scoreResponseSchema.parse(json);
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

  private async callJson(prompt: string): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(`${this.baseUrl}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          model: this.model,
          stream: false,
          format: "json",
          options: { temperature: 0 },
          messages: [{ role: "user", content: prompt }],
        }),
      });
      if (!res.ok) {
        throw new Error(`Ollama HTTP ${res.status}`);
      }
      const data = (await res.json()) as { message?: { content?: string }; response?: string };
      const text = data.message?.content ?? data.response ?? "";
      return JSON.parse(text);
    } finally {
      clearTimeout(timer);
    }
  }
}
