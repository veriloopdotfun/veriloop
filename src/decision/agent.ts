/**
 * BYOA (Bring Your Own Agent) DecisionProvider (`--provider agent`).
 *
 * Executes the 3 System-1 decision primitives (`choice`, `noul`, `score`) using
 * the user's already-authenticated coding agent CLI (`codex`, `claude`, `opencode`,
 * `gemini`, or `--agent-cmd`) in isolated fast text-only mode with ZERO extra
 * API keys and ZERO Ollama setup.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveAgentDriver,
  runAgentPrompt,
  type AgentDriverName,
  type ResolvedAgentDriver,
} from "../agents/drivers.js";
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

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export class AgentDecisionProvider implements DecisionProvider {
  readonly kind = "agent" as const;
  readonly driver: ResolvedAgentDriver;
  readonly name: string;
  private readonly agentCmd?: string;
  private readonly timeoutMs: number;
  private readonly fallbackToLocal: boolean;
  private readonly localFallback = new LocalDecisionProvider();

  constructor(
    config: DecisionProviderConfig = {},
    env: Record<string, string | undefined> = process.env,
  ) {
    const requested = (config.driver ?? env.VERILOOP_DECISION_DRIVER ?? "auto") as AgentDriverName;
    this.agentCmd = config.agentCmd ?? env.VERILOOP_DECISION_AGENT_CMD;
    this.driver = resolveAgentDriver({ driver: requested, agentCmd: this.agentCmd });
    this.name = `agent:${this.driver}`;
    this.timeoutMs = config.timeoutMs ?? 45_000;
    this.fallbackToLocal = config.fallbackToLocal ?? true;
  }

  private async askJson(prompt: string): Promise<Record<string, unknown>> {
    const scratch = await mkdtemp(join(tmpdir(), "veriloop-dm-"));
    try {
      const res = await runAgentPrompt(prompt, {
        driver: this.driver,
        agentCmd: this.agentCmd,
        cwd: scratch,
        timeoutMs: this.timeoutMs,
        fast: true,
      });
      if (!res.ok) {
        throw new Error(res.stderr || res.output || `${this.driver} exited ${res.exitCode}`);
      }
      const parsed = extractJsonObject(res.output);
      if (!parsed) {
        throw new Error(`Non-JSON response from ${this.driver}: ${res.output.slice(0, 120)}`);
      }
      return parsed;
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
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
        latencyMs: +(performance.now() - started).toFixed(2),
        reason: "no options provided",
      };
    }

    const candidatesText = options
      .slice(0, 30)
      .map(
        (o, idx) =>
          `${idx + 1}. id="${o.id}" | ${o.label}${o.description ? ` | ${o.description.slice(0, 180)}` : ""}`,
      )
      .join("\n");

    const prompt = [
      "You are a strict semantic skill/option router. Do NOT run any tools or commands.",
      context?.systemHint ?? "Pick the single best matching option id, or null if none clearly fits.",
      "",
      `User query: ${JSON.stringify(query.slice(0, 600))}`,
      "",
      "Candidate options:",
      candidatesText,
      "",
      'Reply ONLY with valid JSON: {"chosenId": "<exact id or null>", "confidence": 0.0_to_1.0, "reason": "<short reason>"}',
    ].join("\n");

    try {
      const data = await this.askJson(prompt);
      const rawId = typeof data.chosenId === "string" && data.chosenId.trim() ? data.chosenId.trim() : null;
      const validId = rawId && options.some((o) => o.id === rawId) ? rawId : null;
      const conf =
        typeof data.confidence === "number" && Number.isFinite(data.confidence)
          ? +Math.max(0, Math.min(1, data.confidence)).toFixed(4)
          : validId
            ? 0.75
            : 0.2;
      const threshold = context?.threshold ?? 0;
      const chosenId = validId && conf >= threshold ? validId : null;

      return {
        chosenId,
        confidence: conf,
        margin: chosenId ? conf : 0,
        scores: options.map((o) => ({
          id: o.id,
          score: o.id === validId ? conf : 0,
          probability: o.id === validId ? conf : 0,
        })),
        provider: this.name,
        latencyMs: +(performance.now() - started).toFixed(2),
        reason: typeof data.reason === "string" ? data.reason.slice(0, 180) : undefined,
      };
    } catch (err) {
      if (this.fallbackToLocal) {
        const fb = await this.localFallback.choice(query, options, context);
        return {
          ...fb,
          provider: `${fb.provider} (fallback from ${this.name})`,
          reason: `${fb.reason ?? ""}; agent error: ${err instanceof Error ? err.message.slice(0, 100) : String(err)}`,
        };
      }
      throw err;
    }
  }

  async noul(query: string, criterion: string): Promise<NoulResult> {
    const started = performance.now();
    const prompt = [
      "You are a strict binary classifier. Do NOT run any tools or commands.",
      `Criterion: ${criterion}`,
      `Input text: ${JSON.stringify(query.slice(0, 800))}`,
      "",
      'Reply ONLY with valid JSON: {"decision": true_or_false, "confidence": 0.0_to_1.0, "reason": "<short reason>"}',
    ].join("\n");

    try {
      const data = await this.askJson(prompt);
      const decision = Boolean(data.decision);
      const confidence =
        typeof data.confidence === "number" && Number.isFinite(data.confidence)
          ? +Math.max(0, Math.min(1, data.confidence)).toFixed(4)
          : 0.75;
      return {
        decision,
        confidence,
        provider: this.name,
        latencyMs: +(performance.now() - started).toFixed(2),
        reason: typeof data.reason === "string" ? data.reason.slice(0, 180) : undefined,
      };
    } catch (err) {
      if (this.fallbackToLocal) {
        const fb = await this.localFallback.noul(query, criterion);
        return {
          ...fb,
          provider: `${fb.provider} (fallback from ${this.name})`,
          reason: `${fb.reason ?? ""}; agent error: ${err instanceof Error ? err.message.slice(0, 100) : String(err)}`,
        };
      }
      throw err;
    }
  }

  async score(query: string, rubric: string): Promise<ScoreResult> {
    const started = performance.now();
    const prompt = [
      "You are a strict rubric scorer. Do NOT run any tools or commands.",
      `Rubric: ${rubric}`,
      `Input text: ${JSON.stringify(query.slice(0, 800))}`,
      "",
      'Reply ONLY with valid JSON: {"score": 0.0_to_1.0, "reason": "<short reason>"}',
    ].join("\n");

    try {
      const data = await this.askJson(prompt);
      const val =
        typeof data.score === "number" && Number.isFinite(data.score)
          ? +Math.max(0, Math.min(1, data.score)).toFixed(4)
          : 0.5;
      return {
        score: val,
        provider: this.name,
        latencyMs: +(performance.now() - started).toFixed(2),
        reason: typeof data.reason === "string" ? data.reason.slice(0, 180) : undefined,
      };
    } catch (err) {
      if (this.fallbackToLocal) {
        const fb = await this.localFallback.score(query, rubric);
        return {
          ...fb,
          provider: `${fb.provider} (fallback from ${this.name})`,
          reason: `${fb.reason ?? ""}; agent error: ${err instanceof Error ? err.message.slice(0, 100) : String(err)}`,
        };
      }
      throw err;
    }
  }
}
