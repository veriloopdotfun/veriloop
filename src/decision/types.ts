/**
 * BYODM (Bring Your Own Decision Model) provider contract.
 *
 * Three System-1 primitives inspired by calibrated decision APIs:
 * - choice: pick the best option (or null) from a closed candidate set
 * - noul:   binary yes/no judgment against a criterion
 * - score:  continuous [0, 1] score against a rubric
 */

export type DecisionProviderKind = "local" | "ollama" | "jev";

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
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  /** When true, remote providers fall back to `local` on network/HTTP error */
  fallbackToLocal?: boolean;
  /** Custom fetch implementation for testing */
  fetchFn?: typeof fetch;
}
