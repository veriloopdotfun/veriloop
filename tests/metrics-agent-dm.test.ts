import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentDecisionProvider, createDecisionProvider } from "../src/decision/index.js";
import { buildTraceExtractionPrompt } from "../src/skills/trace-extract.js";
import type { TraceAnalysisReport } from "../src/skills/trace-analyze.js";
import { appendDecisionRow } from "../src/verifier/decisions-log.js";
import {
  computeMetrics,
  formatMetricsTerminal,
  loadVeriloopMetrics,
  renderMetricsHtmlReport,
} from "../src/verifier/metrics.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("BYOA DecisionProvider (--provider agent)", () => {
  it("executes choice, noul, and score via custom agentCmd returning JSON and falls back cleanly on error", async () => {
    const okProvider = createDecisionProvider({
      provider: "agent",
      driver: "custom",
      agentCmd: `node -e 'const s=require("fs").readFileSync(0,"utf8"); if(s.includes("Candidate options")) console.log(JSON.stringify({chosenId:"animate-expo",confidence:0.91,reason:"Expo mobile app"})); else if(s.includes("binary classifier")) console.log(JSON.stringify({decision:true,confidence:0.88,reason:"user pushed back"})); else console.log(JSON.stringify({score:0.84,reason:"solid"}));'`,
      fallbackToLocal: false,
    });
    expect(okProvider).toBeInstanceOf(AgentDecisionProvider);

    const ch = await okProvider.choice(
      "fix Expo mobile screen",
      [
        { id: "mobile-native", label: "mobile-native", description: "Web CSS mobile polish" },
        { id: "animate-expo", label: "animate-expo", description: "React Native Expo motion" },
      ],
      { threshold: 0.55 },
    );
    expect(ch.chosenId).toBe("animate-expo");
    expect(ch.confidence).toBe(0.91);
    expect(ch.provider).toBe("agent:custom");

    const noul = await okProvider.noul("Put translation above the post", "Is the user correcting the agent?");
    expect(noul.decision).toBe(true);
    expect(noul.confidence).toBe(0.88);

    const sc = await okProvider.score("Added unit test", "Did the response include verification?");
    expect(sc.score).toBe(0.84);

    // Verify graceful fallback to local when agent fails
    const fallbackProvider = createDecisionProvider({
      provider: "agent",
      driver: "custom",
      agentCmd: "exit 1",
      fallbackToLocal: true,
    });
    const fb = await fallbackProvider.choice("run animate-expo", [
      { id: "animate-expo", label: "animate-expo", description: "Expo animation" },
    ]);
    expect(fb.chosenId).toBe("animate-expo");
    expect(fb.provider).toContain("fallback");
  });
});

describe("Full-turn BYOA trace extraction and metrics/report", () => {
  it("includes all cleaned human turns by default (eliminating regex blind spots)", () => {
    const report: TraceAnalysisReport = {
      provider: "local-bm25",
      sessionsAnalyzed: 1,
      totalSpans: 5,
      errorSpans: 1,
      skillsUsedCounts: {},
      missedTriggers: [],
      corrections: [],
      trustPyramidSuggestions: [],
      traces: [
        {
          traceId: "t-full",
          name: "session",
          runtime: "claude-code",
          status: "error",
          userMessages: [
            "Build the feed card",
            "Actually putting the translate button at the top would feel much better",
          ],
          skillsUsed: [],
          spans: [
            {
              spanId: "s1",
              name: "Bash",
              spanType: "tool_call",
              status: "error",
              startedAt: "2026-12-06T00:00:00Z",
              errorMessage: "check-ui failed on AgentPanel.tsx",
            },
          ],
          metadata: {
            sourceFile: "sess-1.jsonl",
            cwd: "/repo",
            originalSpanCount: 1,
            truncatedSpanCount: 0,
          },
        },
      ],
    };

    const fullPrompt = buildTraceExtractionPrompt(report);
    expect(fullPrompt).toContain("All Cleaned Human User Turns");
    expect(fullPrompt).toContain("putting the translate button at the top");
    expect(fullPrompt).toContain("check-ui failed on AgentPanel.tsx");

    const filteredPrompt = buildTraceExtractionPrompt(report, { allUserTurns: false });
    expect(filteredPrompt).not.toContain("All Cleaned Human User Turns");
  });

  it("aggregates decisions.tsv into metrics summary, terminal report, and self-contained HTML", async () => {
    const dir = await makeTempDir("veriloop-metrics-");
    const tsv = join(dir, "decisions.tsv");

    await appendDecisionRow(tsv, {
      timestamp: "2026-12-06T01:00:00.000Z",
      runId: "r1",
      worktree: "/tmp/app-main",
      branch: "main",
      commit: "aaa111",
      action: "verify",
      tier: "static",
      verdict: "FAIL",
      passed: 3,
      failed: 1,
      durationMs: 2000,
      evidencePath: "/tmp/ev1",
      note: "check-ui failed",
    });
    await appendDecisionRow(tsv, {
      timestamp: "2026-12-06T01:01:00.000Z",
      runId: "sg1",
      worktree: "/tmp/app-main",
      branch: "main",
      commit: "aaa111",
      action: "stop-gate",
      tier: "static",
      verdict: "BLOCKED",
      passed: 0,
      failed: 1,
      durationMs: 0,
      evidencePath: "/tmp/ev1",
      note: "unverified_failed_receipt (1/3)",
    });
    await appendDecisionRow(tsv, {
      timestamp: "2026-12-06T01:02:00.000Z",
      runId: "r2",
      worktree: "/tmp/app-main",
      branch: "main",
      commit: "aaa111",
      action: "verify",
      tier: "static",
      verdict: "PASS",
      passed: 4,
      failed: 0,
      durationMs: 1800,
      evidencePath: "/tmp/ev2",
      note: "all passed",
    });
    await appendDecisionRow(tsv, {
      timestamp: "2026-12-06T01:05:00.000Z",
      runId: "r3",
      worktree: "/tmp/app-feat",
      branch: "feat/mobile",
      commit: "bbb222",
      action: "fleet",
      tier: "static",
      verdict: "PASS",
      passed: 4,
      failed: 0,
      durationMs: 1500,
      evidencePath: "/tmp/ev3",
      note: "all passed",
    });

    const summary = await loadVeriloopMetrics({ filePath: tsv });
    expect(summary.verifyRuns).toBe(3);
    expect(summary.passedRuns).toBe(2);
    expect(summary.failedRuns).toBe(1);
    expect(summary.firstPassAttempts).toBe(2);
    expect(summary.firstPassPasses).toBe(1);
    expect(summary.firstPassRate).toBe(0.5);
    expect(summary.stopGateBlocks).toBe(1);
    expect(summary.topFailures[0]?.pattern).toBe("check-ui failed");

    const term = formatMetricsTerminal(summary);
    expect(term).toContain("First-pass rate: 50.0%");
    expect(term).toContain("Stop-gate catches: 1 blocked");
    expect(term).toContain("[FPP]");

    const html = renderMetricsHtmlReport(summary);
    const outHtml = join(dir, "report.html");
    await writeFile(outHtml, html, "utf8");
    const saved = await readFile(outHtml, "utf8");
    expect(saved).toContain("<!DOCTYPE html>");
    expect(saved).toContain("veriloop metrics report");
    expect(saved).toContain("<svg");
    expect(saved).toContain("check-ui failed");
    expect(computeMetrics([]).verifyRuns).toBe(0);
  });
});
