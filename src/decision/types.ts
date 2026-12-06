/**
 * BYODM (Bring Your Own Decision Model) provider contract.
 *
 * Three System-1 primitives inspired by calibrated decision APIs:
 * - choice: pick the best option (or null) from a closed candidate set
 * - noul:   binary yes/no judgment against a criterion
 * - score:  continuous [0, 1] score against a rubric
 */

import type { AgentDriverName } from "../agents/drivers.js";

export type DecisionProviderKind = "local" | "agent" | "ollama" | "jev";

export interface ChoiceOption {
  id: string;
  label: string;
  description?: string;
  keywords?: string[];
}

export interface ChoiceScore {
  id: string;
  score: number;
  probability: number;
}

export interface ChoiceResult {
  chosenId: string | null;
  confidence: number;
  margin: number;
  scores: ChoiceScore[];
  provider: string;
  latencyMs: number;
  reason?: string;
}

export interface NoulResult {
  decision: boolean;
  confidence: number;
  provider: string;
  latencyMs: number;
  reason?: string;
}

export interface ScoreResult {
  score: number;
  provider: string;
  latencyMs: number;
  reason?: string;
}

export interface ChoiceContext {
  systemHint?: string;
  threshold?: number;
}

export interface DecisionProvider {
  readonly name: string;
  readonly kind: DecisionProviderKind;
  choice(
    query: string,
    options: ChoiceOption[],
    context?: ChoiceContext,
  ): Promise<ChoiceResult>;
  noul(query: string, criterion: string): Promise<NoulResult>;
  score(query: string, rubric: string): Promise<ScoreResult>;
}

export interface DecisionProviderConfig {
  provider?: DecisionProviderKind;
  /** Agent CLI driver when provider="agent" (`auto | claude | codex | opencode | gemini | custom`) */
  driver?: AgentDriverName;
  /** Custom shell command receiving prompt on stdin when provider="agent" and driver="custom" */
  agentCmd?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  /** When true, remote providers fall back to `local` on network/HTTP error */
  fallbackToLocal?: boolean;
  /** Custom fetch implementation for testing */
  fetchFn?: typeof fetch;
}
