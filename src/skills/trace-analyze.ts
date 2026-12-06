import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  createDecisionProvider,
  type ChoiceOption,
  type DecisionProvider,
  type DecisionProviderConfig,
} from "../decision/index.js";
import type { DiscoveredSkill } from "./frontmatter.js";
import {
  parseLocalAgentTraceFile,
  type LocalRuntime,
  type ParsedTrace,
} from "./trace-parser.js";

export interface MissedTriggerFinding {
  traceId: string;
  sourceFile: string;
  turnIndex: number;
  promptPreview: string;
  suggestedSkill: string;
  confidence: number;
  provider: string;
}

export interface CorrectionFinding {
  traceId: string;
  sourceFile: string;
  turnIndex: number;
  textPreview: string;
  confidence: number;
  reason?: string;
}

export interface TraceAnalysisReport {
  provider: string;
  sessionsAnalyzed: number;
  totalSpans: number;
  errorSpans: number;
  skillsUsedCounts: Record<string, number>;
  missedTriggers: MissedTriggerFinding[];
  corrections: CorrectionFinding[];
  trustPyramidSuggestions: string[];
  traces: ParsedTrace[];
}

export interface AnalyzeTracesOptions {
  traces: ParsedTrace[];
  installedSkills?: DiscoveredSkill[];
  triggerThreshold?: number;
  provider?: DecisionProvider;
  providerConfig?: DecisionProviderConfig;
}

export async function collectTraceFiles(
  targetPath: string,
  limit = 20,
): Promise<string[]> {
  const abs = resolve(targetPath);
  const st = await stat(abs);
  if (st.isFile()) return [abs];

  const found: Array<{ path: string; mtimeMs: number }> = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".") && entry.name !== ".claude" && entry.name !== ".codex") {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const info = await stat(full);
        found.push({ path: full, mtimeMs: info.mtimeMs });
      }
    }
  }
  await walk(abs);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, limit).map((f) => f.path);
}

export async function parseTracePath(
  targetPath: string,
  runtime: LocalRuntime | "auto" = "auto",
  limit = 20,
): Promise<ParsedTrace[]> {
  const files = await collectTraceFiles(targetPath, limit);
  const traces: ParsedTrace[] = [];
  for (const file of files) {
    traces.push(await parseLocalAgentTraceFile(file, runtime));
  }
  return traces;
}

/**
 * Analyze parsed Claude Code / Codex traces for:
 * 1. Missed skill triggers (DecisionProvider.choice matches an installed skill that was never used)
 * 2. Repeated user corrections (DecisionProvider.noul flags follow-up corrections → Trust Pyramid upgrades)
 */
export async function analyzeTraces(
  options: AnalyzeTracesOptions,
): Promise<TraceAnalysisReport> {
  const provider = options.provider ?? createDecisionProvider(options.providerConfig);
  const threshold = options.triggerThreshold ?? 0.55;
  const skills = options.installedSkills ?? [];
  const skillOptions: ChoiceOption[] = skills.map((s) => ({
    id: s.slug,
    label: s.name || s.slug,
    description: s.description,
    keywords: [s.slug, s.name].filter(Boolean) as string[],
  }));

  let totalSpans = 0;
  let errorSpans = 0;
  const skillsUsedCounts: Record<string, number> = {};
  const missedTriggers: MissedTriggerFinding[] = [];
  const corrections: CorrectionFinding[] = [];

  for (const trace of options.traces) {
    totalSpans += trace.spans.length;
    errorSpans += trace.spans.filter((s) => s.status === "error").length;

    const usedSet = new Set(trace.skillsUsed.map((s) => s.toLowerCase()));
    for (const s of usedSet) {
      skillsUsedCounts[s] = (skillsUsedCounts[s] ?? 0) + 1;
    }

    for (let i = 0; i < trace.userMessages.length; i++) {
      const msg = trace.userMessages[i]!;

      // Missed-trigger detection on user messages when installed skills exist
      if (skillOptions.length > 0) {
        const res = await provider.choice(msg, skillOptions, {
          threshold,
          systemHint:
            "Did the user's message clearly warrant invoking one of these installed skills?",
        });
        if (res.chosenId && res.confidence >= threshold && !usedSet.has(res.chosenId.toLowerCase())) {
          missedTriggers.push({
            traceId: trace.traceId,
            sourceFile: trace.metadata.sourceFile,
            turnIndex: i,
            promptPreview: msg.slice(0, 160),
            suggestedSkill: res.chosenId,
            confidence: res.confidence,
            provider: res.provider,
          });
        }
      }

      // Repeated-correction detection on follow-up user turns (turn >= 1)
      if (i > 0) {
        const corr = await provider.noul(
          msg,
          "Is the user correcting a mistake, pushing back, or repeating a rule the agent violated?",
        );
        if (corr.decision) {
          corrections.push({
            traceId: trace.traceId,
            sourceFile: trace.metadata.sourceFile,
            turnIndex: i,
            textPreview: msg.slice(0, 180),
            confidence: corr.confidence,
            reason: corr.reason,
          });
        }
      }
    }
  }

  const trustPyramidSuggestions: string[] = [];
  if (corrections.length >= 2) {
    trustPyramidSuggestions.push(
      `Detected ${corrections.length} user correction turns across ${options.traces.length} session(s). Climb the Trust Pyramid: promote recurring rules from chat prompts → SKILL.md → executable checks in veriloop.json.`,
    );
  }
  const missedBySkill = new Map<string, number>();
  for (const m of missedTriggers) {
    missedBySkill.set(m.suggestedSkill, (missedBySkill.get(m.suggestedSkill) ?? 0) + 1);
  }
  for (const [slug, count] of missedBySkill.entries()) {
    trustPyramidSuggestions.push(
      `Skill \`${slug}\` had ${count} missed trigger(s). Tighten its YAML frontmatter description or enable \`veriloop hook prompt-route\`.`,
    );
  }
  if (errorSpans > 0 && options.traces.length > 0) {
    const rate = Math.round((errorSpans / Math.max(totalSpans, 1)) * 100);
    if (rate >= 20) {
      trustPyramidSuggestions.push(
        `High tool error rate (${errorSpans}/${totalSpans} spans, ${rate}%). Add a \`doctor\` check in veriloop.json to catch broken environments before agent runs.`,
      );
    }
  }

  return {
    provider: provider.name,
    sessionsAnalyzed: options.traces.length,
    totalSpans,
    errorSpans,
    skillsUsedCounts,
    missedTriggers,
    corrections,
    trustPyramidSuggestions,
    traces: options.traces,
  };
}
