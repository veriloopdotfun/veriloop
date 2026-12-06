import { AgentDecisionProvider } from "./agent.js";
import { JevDecisionProvider } from "./jev.js";
import { LocalDecisionProvider } from "./local.js";
import { OllamaDecisionProvider } from "./ollama.js";
import type {
  DecisionProvider,
  DecisionProviderConfig,
  DecisionProviderKind,
} from "./types.js";

export * from "./types.js";
export { LocalDecisionProvider, tokenize } from "./local.js";
export { AgentDecisionProvider } from "./agent.js";
export { OllamaDecisionProvider } from "./ollama.js";
export { JevDecisionProvider } from "./jev.js";

/**
 * Resolve a DecisionProvider from explicit config or environment variables.
 * Defaults to `local` (zero-config BM25); supports `agent` (BYOA CLI), `ollama`, and `jev`.
 */
export function createDecisionProvider(
  config: DecisionProviderConfig = {},
  env: Record<string, string | undefined> = process.env,
): DecisionProvider {
  const envProvider = env.VERILOOP_DECISION_PROVIDER?.toLowerCase() as DecisionProviderKind | undefined;
  const kind: DecisionProviderKind = config.provider ?? envProvider ?? "local";

  switch (kind) {
    case "agent":
      return new AgentDecisionProvider(config, env);
    case "ollama":
      return new OllamaDecisionProvider(config);
    case "jev":
      return new JevDecisionProvider(config);
    case "local":
    default:
      return new LocalDecisionProvider();
  }
}
