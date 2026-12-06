/**
 * Bring-Your-Own-Agent (BYOA) extraction from parsed session traces.
 *
 * By default (`allUserTurns = true`), feeds ALL cleaned human user turns (within
 * a safe character budget, zero regex blind spots) plus failing tool spans into
 * the user's own coding agent CLI (`claude`, `codex`, `opencode`, `gemini`, or
 * `--agent-cmd`) to synthesize:
 *   1. Executable `veriloop.json` doctor/setup/check entries (highest trust)
 *   2. Targeted `SKILL.md` frontmatter/workflow upgrades
 *   3. Minimal `AGENTS.md` rules only for non-mechanical judgment calls
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentPrompt, type AgentDriverName, type ResolvedAgentDriver } from "../agents/drivers.js";
import type { TraceAnalysisReport } from "./trace-analyze.js";

export interface TraceExtractionPromptOptions {
  /** Include all cleaned human user turns (default true, eliminates regex blind spots). */
  allUserTurns?: boolean;
  maxUserTurnsChars?: number;
  maxCorrections?: number;
  maxMissedTriggers?: number;
  maxErrorSpans?: number;
}

export interface TraceExtractionOptions extends TraceExtractionPromptOptions {
  driver?: AgentDriverName;
  agentCmd?: string;
  cwd?: string;
  timeoutMs?: number;
}

export interface TraceExtractionResult {
  ok: boolean;
  driver: ResolvedAgentDriver;
  prompt: string;
  markdown: string;
  stderr: string;
  durationMs: number;
}

function collectCompactErrorSpans(report: TraceAnalysisReport, limit: number): string[] {
  const counts = new Map<string, { count: number; sample: string }>();
  for (const trace of report.traces) {
    for (const span of trace.spans) {
      if (span.status !== "error") continue;
      const tool = span.name || span.spanType;
      const dataDetail =
        typeof span.spanData?.command === "string"
          ? span.spanData.command
          : typeof span.spanData?.file_path === "string"
            ? span.spanData.file_path
            : "";
      const snippet = (span.errorMessage ?? dataDetail)
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 180);
      const key = `${tool}::${snippet.slice(0, 70)}`;
      const prev = counts.get(key);
      if (prev) {
        prev.count += 1;
      } else {
        counts.set(key, {
          count: 1,
          sample: `[${tool}] ${snippet || "(no error detail)"}`,
        });
      }
    }
  }
  return [...counts.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, limit)
    .map((entry) => `- (x${entry.count}) ${entry.sample}`);
}

function collectAllHumanTurns(report: TraceAnalysisReport, maxChars: number): string[] {
  const lines: string[] = [];
  let totalChars = 0;

  for (const trace of report.traces) {
    if (trace.userMessages.length === 0) continue;
    const header = `### Session ${trace.metadata.sourceFile} (skills used: ${trace.skillsUsed.join(", ") || "none"})`;
    if (totalChars + header.length > maxChars) break;
    lines.push(header);
    totalChars += header.length;

    for (let i = 0; i < trace.userMessages.length; i++) {
      const msg = trace.userMessages[i]!.replace(/\s+/g, " ").trim().slice(0, 320);
      if (!msg) continue;
      const line = `- turn#${i}: "${msg}"`;
      if (totalChars + line.length > maxChars) {
        lines.push("- ...(truncated to fit prompt budget)");
        return lines;
      }
      lines.push(line);
      totalChars += line.length;
    }
  }

  return lines;
}

export function buildTraceExtractionPrompt(
  report: TraceAnalysisReport,
  options: TraceExtractionPromptOptions = {},
): string {
  const includeAllTurns = options.allUserTurns !== false;
  const maxTurnsChars = options.maxUserTurnsChars ?? 14_000;
  const maxCorrections = options.maxCorrections ?? 25;
  const maxMissed = options.maxMissedTriggers ?? 20;
  const maxErrors = options.maxErrorSpans ?? 20;

  const allTurnLines = includeAllTurns ? collectAllHumanTurns(report, maxTurnsChars) : [];

  const correctionsLines = report.corrections
    .slice()
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, maxCorrections)
    .map(
      (c, i) =>
        `${i + 1}. (${Math.round(c.confidence * 100)}%, ${c.sourceFile}#turn${c.turnIndex}) "${c.textPreview.replace(/\s+/g, " ").trim()}"`,
    );

  const missedLines = report.missedTriggers
    .slice()
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, maxMissed)
    .map(
      (m, i) =>
        `${i + 1}. Skill \`${m.suggestedSkill}\` (${Math.round(m.confidence * 100)}%, ${m.sourceFile}#turn${m.turnIndex}) prompt: "${m.promptPreview.replace(/\s+/g, " ").trim()}"`,
    );

  const errorLines = collectCompactErrorSpans(report, maxErrors);

  const usedSkills = Object.entries(report.skillsUsedCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([slug, n]) => `${slug}(${n})`)
    .join(", ");

  const sections = [
    "You are a staff developer-experience engineer auditing real coding-agent session traces.",
    "Apply the Corrections-as-Code Trust Pyramid: prefer deterministic executable checks in `veriloop.json` over prose rules whenever a failure can be checked mechanically.",
    "",
    "## Trace Summary",
    `- Sessions analyzed: ${report.sessionsAnalyzed}`,
    `- Tool/agent spans: ${report.totalSpans} (errors: ${report.errorSpans})`,
    `- Skills invoked: ${usedSkills || "none"}`,
    `- Mode: ${includeAllTurns && allTurnLines.length > 0 ? "all cleaned human user turns (no regex blind spots)" : "heuristic pre-filtered excerpts"}`,
    "",
  ];

  if (allTurnLines.length > 0) {
    sections.push(
      "## All Cleaned Human User Turns (Redacted)",
      "Identify EVERY genuine user correction, repeated reminder, workflow friction, or missed skill opportunity directly from these real turns (including subtle or polite corrections that lack explicit 'no/don't' keywords).",
      allTurnLines.join("\n"),
      "",
    );
  } else {
    sections.push(
      "## Detected User Corrections (Redacted Excerpts)",
      correctionsLines.length > 0 ? correctionsLines.join("\n") : "(none detected)",
      "",
      "## Detected Missed Skill Triggers",
      missedLines.length > 0 ? missedLines.join("\n") : "(none detected)",
      "",
    );
  }

  sections.push(
    "## Repeated Tool Error Spans",
    errorLines.length > 0 ? errorLines.join("\n") : "(none detected)",
    "",
    "## Required Output (Concise, Concrete, Copy-Paste Ready)",
    "Produce a focused Markdown report with exactly these 4 sections:",
    "1. **Top Root-Cause Failure Patterns**: Group the real recurring mistakes (max 5 bullets, cite concrete session/turn evidence; ignore one-off noise).",
    "2. **Executable Checks to Add to `veriloop.json`**: Valid JSON snippet containing concrete `doctor[]`, `setup[]`, and/or `checks[]` entries that mechanically catch those mistakes.",
    "3. **`SKILL.md` Trigger & Workflow Upgrades**: Specific skills to create or edit (YAML frontmatter description <= 200 chars + concrete steps).",
    "4. **Minimal `AGENTS.md` Rules**: At most 5 short imperative rules covering ONLY judgment calls that cannot be verified by a script.",
    "",
    "Rules: Synthesize directly from the trace excerpts above in a single response. Do NOT run shell commands, inspect files, or search the disk. Do NOT invent issues not grounded in the trace excerpts above. Keep total output concise and directly actionable.",
  );

  return sections.join("\n");
}

export async function extractFromTracesWithAgent(
  report: TraceAnalysisReport,
  options: TraceExtractionOptions = {},
): Promise<TraceExtractionResult> {
  const prompt = buildTraceExtractionPrompt(report, options);
  const scratchCwd = options.cwd ? null : await mkdtemp(join(tmpdir(), "veriloop-extract-"));
  try {
    const res = await runAgentPrompt(prompt, {
      driver: options.driver ?? "auto",
      agentCmd: options.agentCmd,
      cwd: options.cwd ?? scratchCwd ?? undefined,
      timeoutMs: options.timeoutMs ?? 180_000,
      fast: true,
    });

    return {
      ok: res.ok,
      driver: res.driver,
      prompt,
      markdown: res.output,
      stderr: res.stderr,
      durationMs: res.durationMs,
    };
  } finally {
    if (scratchCwd) await rm(scratchCwd, { recursive: true, force: true }).catch(() => {});
  }
}
