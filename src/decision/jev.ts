import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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

const DEFAULT_TYPESAFE_BASE_URL = "https://api.typesafe.ai";
const DEFAULT_TYPESAFE_MODEL = "jev-latest";
const DEFAULT_OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const DEFAULT_OPENROUTER_MODEL = "google/gemini-2.5-flash-lite";
const DEFAULT_TIMEOUT_MS = 12_000;
const NONE_OPTION_KEY = "__none__";
const MAX_JEV_CHOICES = 254; // TypeSafe Jev supports up to 255 options including __none__

const chatChoiceSchema = z.object({
  chosen_id: z.string().nullable(),
  confidence: z.number().min(0).max(1),
  reason: z.string().optional(),
});

const chatNoulSchema = z.object({
  decision: z.boolean(),
  confidence: z.number().min(0).max(1),
  reason: z.string().optional(),
});

const chatScoreSchema = z.object({
  score: z.number().min(0).max(1),
  reason: z.string().optional(),
});

const systemOneResponseSchema = z.object({
  model: z.string().optional(),
  answers: z.record(z.record(z.unknown())),
});

/**
 * Auto-discover a TypeSafe API key from `~/.config/typesafe/api_key` (if present).
 */
export function readTypeSafeApiKeyFile(homeDir = homedir()): string {
  const keyPath = join(homeDir, ".config", "typesafe", "api_key");
  if (!existsSync(keyPath)) return "";
  try {
    return readFileSync(keyPath, "utf8").trim();
  } catch {
    return "";
  }
}

/**
 * TypeSafe AI Jev (`POST https://api.typesafe.ai/v1/systemone`) calibrated
 * System-1 DecisionProvider, with OpenRouter chat-JSON compatibility fallback.
 *
 * Key resolution order for native TypeSafe Jev:
 *   1. `config.apiKey`
 *   2. `TYPESAFE_API_KEY` / `VERILOOP_JEV_API_KEY` / `JEV_API_KEY`
 *   3. `~/.config/typesafe/api_key`
 */
export class JevDecisionProvider implements DecisionProvider {
  readonly kind = "jev" as const;
  readonly name: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly mode: "systemone" | "openrouter";
  private readonly timeoutMs: number;
  private readonly fallbackToLocal: boolean;
  private readonly fetchFn: typeof fetch;
  private readonly fallback = new LocalDecisionProvider();

  constructor(config: DecisionProviderConfig = {}) {
    const envTypeSafeUrl =
      process.env.VERILOOP_JEV_URL || process.env.TYPESAFE_API_URL || process.env.JEV_API_URL;
    const explicitUrl = (config.baseUrl || envTypeSafeUrl || "").replace(/\/$/, "");
    const openRouterKey =
      process.env.VERILOOP_OPENROUTER_API_KEY || process.env.OPENROUTER_API_KEY || "";
    const typeSafeKey =
      process.env.TYPESAFE_API_KEY ||
      process.env.VERILOOP_JEV_API_KEY ||
      process.env.JEV_API_KEY ||
      readTypeSafeApiKeyFile();

    const looksOpenRouter =
      explicitUrl.includes("/chat/completions") ||
      explicitUrl.includes("openrouter.ai") ||
      (!explicitUrl && !config.apiKey && !typeSafeKey && Boolean(openRouterKey));

    if (looksOpenRouter) {
      this.mode = "openrouter";
      this.baseUrl = explicitUrl || DEFAULT_OPENROUTER_URL;
      this.apiKey = config.apiKey || openRouterKey;
      this.model = config.model || process.env.VERILOOP_DECISION_MODEL || DEFAULT_OPENROUTER_MODEL;
      this.name = `jev-openrouter:${this.model}`;
    } else {
      this.mode = "systemone";
      this.baseUrl = explicitUrl || DEFAULT_TYPESAFE_BASE_URL;
      this.apiKey = config.apiKey || typeSafeKey;
      this.model =
        config.model ||
        process.env.VERILOOP_JEV_MODEL ||
        process.env.VERILOOP_DECISION_MODEL ||
        DEFAULT_TYPESAFE_MODEL;
      this.name = `jev:${this.model}`;
    }

    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fallbackToLocal = config.fallbackToLocal ?? true;
    this.fetchFn = config.fetchFn ?? fetch;
  }

  private systemOneEndpoint(): string {
    return this.baseUrl.endsWith("/v1/systemone")
      ? this.baseUrl
      : `${this.baseUrl}/v1/systemone`;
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
      if (!this.apiKey) {
        throw new Error(
          "Missing TypeSafe API key (set TYPESAFE_API_KEY or create ~/.config/typesafe/api_key)",
        );
      }

      if (this.mode === "systemone") {
        const capped = options.slice(0, MAX_JEV_CHOICES);
        const criteria: Record<string, string> = {};
        for (const opt of capped) {
          const desc = (opt.description ?? "").replace(/\s+/g, " ").trim().slice(0, 260);
          criteria[opt.id] = desc ? `${opt.label}: ${desc}` : opt.label;
        }
        criteria[NONE_OPTION_KEY] =
          "None of the listed skills or options clearly fits this user request.";

        const raw = await this.postJson(this.systemOneEndpoint(), {
          state: query.slice(0, 2000),
          model: this.model,
          questions: {
            choice: {
              type: "choice",
              instructions:
                context?.systemHint ??
                `Pick the single best matching option for this request, or '${NONE_OPTION_KEY}' if none clearly applies.`,
              criteria,
            },
          },
        });

        const parsed = systemOneResponseSchema.parse(raw);
        const ans = parsed.answers.choice ?? {};
        const picked = typeof ans.choice === "string" ? ans.choice : NONE_OPTION_KEY;
        const rawConfidence = typeof ans.confidence === "number" ? ans.confidence : 0;
        const probs =
          ans.probabilities && typeof ans.probabilities === "object"
            ? (ans.probabilities as Record<string, number>)
            : {};

        const validIds = new Set(capped.map((o) => o.id));
        const scores = capped
          .map((o) => {
            const p = typeof probs[o.id] === "number" ? probs[o.id]! : o.id === picked ? rawConfidence : 0;
            return { id: o.id, score: +p.toFixed(4), probability: +p.toFixed(4) };
          })
          .sort((a, b) => b.probability - a.probability);

        const isNone = picked === NONE_OPTION_KEY || !validIds.has(picked);
        const pickedProb = isNone
          ? typeof probs[NONE_OPTION_KEY] === "number"
            ? probs[NONE_OPTION_KEY]!
            : rawConfidence
          : typeof probs[picked] === "number"
            ? probs[picked]!
            : rawConfidence;

        const threshold = context?.threshold ?? 0;
        const chosenId = !isNone && pickedProb >= threshold ? picked : null;
        const modelLabel = parsed.model ? `jev:${parsed.model}` : this.name;

        return {
          chosenId,
          confidence: +Math.max(0, Math.min(1, pickedProb)).toFixed(4),
          margin: +(
            scores[0] ? Math.max(0, scores[0].probability - (scores[1]?.probability ?? 0)) : 0
          ).toFixed(4),
          scores,
          provider: modelLabel,
          latencyMs: +(performance.now() - started).toFixed(2),
          reason: isNone
            ? `jev chose ${NONE_OPTION_KEY} (p=${pickedProb.toFixed(2)})`
            : `jev chose ${picked} (p=${pickedProb.toFixed(2)}, conf=${rawConfidence.toFixed(2)})`,
        };
      }

      // OpenRouter / OpenAI-compatible chat JSON mode
      const raw = await this.chatJson(
        [
          context?.systemHint ??
            "Select the single best matching option for the query, or null if none clearly applies.",
          'Return strict JSON: {"chosen_id": string | null, "confidence": number (0..1), "reason": string}.',
          `Query: ${query.slice(0, 1500)}`,
          "Options:",
          ...options.map((o) => `- ${o.id}: ${o.label} - ${(o.description ?? "").slice(0, 240)}`),
        ].join("\n"),
      );
      const parsed = chatChoiceSchema.parse(raw);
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
      if (!this.apiKey) {
        throw new Error(
          "Missing TypeSafe API key (set TYPESAFE_API_KEY or create ~/.config/typesafe/api_key)",
        );
      }

      if (this.mode === "systemone") {
        const raw = await this.postJson(this.systemOneEndpoint(), {
          state: query.slice(0, 2000),
          model: this.model,
          questions: {
            noul: {
              type: "noul",
              instructions: criterion,
            },
          },
        });
        const parsed = systemOneResponseSchema.parse(raw);
        const ans = parsed.answers.noul ?? {};
        const probYes =
          typeof ans.noul === "number" && Number.isFinite(ans.noul)
            ? Math.max(0, Math.min(1, ans.noul))
            : 0.5;
        const decision = probYes >= 0.5;
        const confidence = +(decision ? probYes : 1 - probYes).toFixed(4);
        const modelLabel = parsed.model ? `jev:${parsed.model}` : this.name;
        return {
          decision,
          confidence,
          provider: modelLabel,
          latencyMs: +(performance.now() - started).toFixed(2),
          reason: `jev noul=${probYes.toFixed(3)}`,
        };
      }

      const raw = await this.chatJson(
        [
          'Return strict JSON: {"decision": boolean, "confidence": number (0..1), "reason": string}.',
          `Criterion: ${criterion}`,
          `Input: ${query.slice(0, 1500)}`,
        ].join("\n"),
      );
      const parsed = chatNoulSchema.parse(raw);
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
      if (!this.apiKey) {
        throw new Error(
          "Missing TypeSafe API key (set TYPESAFE_API_KEY or create ~/.config/typesafe/api_key)",
        );
      }

      if (this.mode === "systemone") {
        const levels = [
          "Does not satisfy the rubric at all",
          "Partially satisfies the rubric with clear gaps",
          "Mostly satisfies the rubric with minor gaps",
          "Fully and clearly satisfies the rubric",
        ];
        const raw = await this.postJson(this.systemOneEndpoint(), {
          state: query.slice(0, 2000),
          model: this.model,
          questions: {
            score: {
              type: "score",
              instructions: rubric,
              criteria: levels,
            },
          },
        });
        const parsed = systemOneResponseSchema.parse(raw);
        const ans = parsed.answers.score ?? {};
        const rawScore = typeof ans.score === "number" && Number.isFinite(ans.score) ? ans.score : 0;
        const normalized = +Math.max(0, Math.min(1, rawScore / (levels.length - 1))).toFixed(4);
        const modelLabel = parsed.model ? `jev:${parsed.model}` : this.name;
        return {
          score: normalized,
          provider: modelLabel,
          latencyMs: +(performance.now() - started).toFixed(2),
          reason: `jev score=${rawScore.toFixed(2)}/${levels.length - 1}`,
        };
      }

      const raw = await this.chatJson(
        [
          'Return strict JSON: {"score": number (0..1), "reason": string}.',
          `Rubric: ${rubric}`,
          `Input: ${query.slice(0, 1500)}`,
        ].join("\n"),
      );
      const parsed = chatScoreSchema.parse(raw);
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
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "user-agent": "veriloop/0.2.0",
      };
      if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
      const res = await this.fetchFn(url, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Jev HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ""}`);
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
