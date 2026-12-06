import { createDecisionProvider, type ChoiceOption, type DecisionProvider, type DecisionProviderConfig } from "../decision/index.js";
import { scanInstalledSkills } from "./common.js";

export interface PromptRouteOptions {
  prompt: string;
  cwd?: string;
  skillsDirs?: string[];
  includeUserDirs?: boolean;
  threshold?: number;
  provider?: DecisionProvider;
  providerConfig?: DecisionProviderConfig;
}

export interface PromptRouteOutput {
  matched: boolean;
  skillSlug: string | null;
  skillPath: string | null;
  confidence: number;
  provider: string;
  hookSpecificOutput?: {
    hookEventName: "UserPromptSubmit";
    additionalContext: string;
  };
}

export const DEFAULT_ROUTE_THRESHOLD = 0.55;

/**
 * Quiet-by-default skill router for `UserPromptSubmit`.
 * Emits a compact route card ONLY when confidence >= threshold (zero noise otherwise).
 */
export async function runPromptRouteHook(
  options: PromptRouteOptions,
): Promise<PromptRouteOutput> {
  const threshold = options.threshold ?? DEFAULT_ROUTE_THRESHOLD;
  const provider = options.provider ?? createDecisionProvider(options.providerConfig);
  const trimmed = options.prompt.trim();

  if (!trimmed) {
    return {
      matched: false,
      skillSlug: null,
      skillPath: null,
      confidence: 0,
      provider: provider.name,
    };
  }

  const skills = await scanInstalledSkills({
    cwd: options.cwd,
    extraDirs: options.skillsDirs,
    includeUserDirs: options.includeUserDirs,
  });

  if (skills.length === 0) {
    return {
      matched: false,
      skillSlug: null,
      skillPath: null,
      confidence: 0,
      provider: provider.name,
    };
  }

  const choiceOptions: ChoiceOption[] = skills.map((s) => ({
    id: s.slug,
    label: s.name || s.slug,
    description: s.description,
    keywords: [s.slug, s.name].filter(Boolean) as string[],
  }));

  const decision = await provider.choice(trimmed, choiceOptions, {
    threshold,
    systemHint:
      "Pick the single installed coding-agent skill that clearly matches the user's task, or null if no skill is clearly relevant.",
  });

  if (!decision.chosenId || decision.confidence < threshold) {
    return {
      matched: false,
      skillSlug: null,
      skillPath: null,
      confidence: decision.confidence,
      provider: decision.provider,
    };
  }

  const skill = skills.find((s) => s.slug === decision.chosenId);
  if (!skill) {
    return {
      matched: false,
      skillSlug: null,
      skillPath: null,
      confidence: decision.confidence,
      provider: decision.provider,
    };
  }

  const pct = Math.round(decision.confidence * 100);
  const descPreview = skill.description
    ? ` — ${skill.description.slice(0, 140)}${skill.description.length > 140 ? "…" : ""}`
    : "";

  const card = `[veriloop route] Skill \`${skill.slug}\` matched (${pct}% via ${decision.provider}). Read ${skill.filePath} before proceeding${descPreview}`;

  return {
    matched: true,
    skillSlug: skill.slug,
    skillPath: skill.filePath,
    confidence: decision.confidence,
    provider: decision.provider,
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: card,
    },
  };
}
