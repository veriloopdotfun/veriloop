import { describe, expect, it } from "vitest";
import { parseSkillMarkdown, type DiscoveredSkill } from "../src/skills/frontmatter.js";
import { lintSkills } from "../src/skills/lint.js";
import { entropy, isEmptySignature, signature, similarity } from "../src/skills/minhash.js";
import { normalizeSkillFiles, runPairedProof, skillActivated } from "../src/skills/proof-runner.js";
import type { ProofArmResult, ProofTask, ProofTaskResult } from "../src/skills/proof-types.js";
import {
  aggregateSamples,
  computeConfidence,
  computeDeltas,
  computeVerdict,
  runCheckers,
  signFlipPValue,
  summarizeArm,
} from "../src/skills/proof-verdict.js";
import {
  buildSbcExtractionPrompt,
  parseSbcExtractionResponse,
  selectNewConstraints,
  verifySourceSpans,
} from "../src/skills/sbc.js";
import { analyzeTraces } from "../src/skills/trace-analyze.js";
import {
  parseClaudeCodeSessionJsonl,
  parseCodexSessionJsonl,
} from "../src/skills/trace-parser.js";

function makeSkill(slug: string, name: string, description: string, body: string): DiscoveredSkill {
  return {
    slug,
    name,
    description,
    dirPath: `/skills/${slug}`,
    filePath: `/skills/${slug}/SKILL.md`,
    hasFrontmatter: true,
    frontmatter: { name, description },
    body,
    raw: `---\nname: ${name}\ndescription: "${description}"\n---\n\n${body}`,
  };
}

describe("Skills suite: MinHash, SBC, Lint, Proof, Trace", () => {
  it("minhash computes high similarity for near-duplicates and preserves CJK", () => {
    const s1 = signature("Build smooth CSS animations and spring transitions for React components");
    const s2 = signature("Build smooth CSS animations and spring transitions for web components");
    const s3 = signature("Deploy PostgreSQL database backups to encrypted object storage");
    expect(similarity(s1, s2)).toBeGreaterThan(0.5);
    expect(similarity(s1, s3)).toBeLessThan(0.2);

    const empty = signature("!!!");
    expect(isEmptySignature(empty)).toBe(true);
    expect(similarity(empty, empty)).toBe(0);

    const cjk = signature("设计系统颜色规范与组件库开发");
    expect(isEmptySignature(cjk)).toBe(false);
    expect(entropy("design system tokens")).toBeGreaterThan(2.5);
  });

  it("SBC extractor builds anti-injection prompt, parses JSON, and strips forged sourceSpans", () => {
    const doc = "# My Skill\n\nAlways use design tokens instead of hex colors.\nNever import from apps/.";
    const prompt = buildSbcExtractionPrompt(doc);
    expect(prompt).toMatch(/<<<SKILLMD-[0-9a-f]{16}>>>/);

    const parsed = parseSbcExtractionResponse(
      '```json\n{"constraints":[{"condition":"when styling UI","expected_behavior":"use design tokens","source_span":"Always use design tokens instead of hex colors.","source_block_type":"agent_behavior_constraint"},{"condition":"when importing","expected_behavior":"avoid apps","source_span":"FORGED QUOTE NOT IN DOC","source_block_type":"common_mistake"}]}\n```',
    );
    expect(parsed).toHaveLength(2);

    const verified = verifySourceSpans(parsed, doc);
    expect(verified[0]?.sourceSpan).toBe("Always use design tokens instead of hex colors.");
    expect(verified[1]?.sourceSpan).toBeUndefined();

    const novel = selectNewConstraints(verified, [
      { condition: "when styling ui", expectedBehavior: "use design tokens" },
    ]);
    expect(novel).toHaveLength(1);
  });

  it("lint detects missing fields, truncation risks, trigger overlaps, and near-duplicate bodies", () => {
    const longDesc = "A".repeat(220);
    const body =
      "Always inspect the codebase, run doctor checks first, capture stdout and stderr artifacts, and verify receipts before stopping.";
    const skills: DiscoveredSkill[] = [
      makeSkill(
        "skill-a",
        "skill-a",
        "Use when building React animations and spring transitions for web interfaces.",
        body,
      ),
      makeSkill(
        "skill-b",
        "skill-b",
        "Use when building React animations and spring transitions for web apps.",
        body + " Never skip cleanup.",
      ),
      makeSkill("skill-long", "skill-long", longDesc, "Short body content for testing."),
    ];

    const report = lintSkills(skills);
    expect(report.passed).toBe(true); // only warnings
    expect(report.diagnostics.some((d) => d.code === "description_truncation_risk")).toBe(true);
    expect(report.diagnostics.some((d) => d.code === "missing_trigger_clarity")).toBe(true);
    expect(report.pairs.some((p) => p.kind === "trigger_overlap")).toBe(true);
    expect(report.pairs.some((p) => p.kind === "near_duplicate_body")).toBe(true);

    const fm = parseSkillMarkdown("---\nname: test\ndescription: >\n  Use when running\n  multiline tests.\n---\nBody text");
    expect(fm.name).toBe("test");
    expect(fm.description).toBe("Use when running multiline tests.");
  });

  it("proof verdict statistics distinguish effective, no_gain, and inconclusive", () => {
    expect(
      runCheckers("Uses bg-surface token", [
        { type: "contains", value: "bg-surface" },
        { type: "not_contains", value: "#ffffff" },
        { type: "regex", value: "bg-[a-z]+" },
      ]),
    ).toBe(true);

    const makeArm = (arm: "baseline" | "with_skill", rates: number[]): ProofArmResult =>
      summarizeArm(
        arm,
        rates.map((r, i) => ({
          taskId: `t${i + 1}`,
          passed: r >= 0.5,
          passRate: r,
          samples: 2,
          scoredSamples: 2,
          outputPreview: "ok",
          durationMs: 100,
          costUsd: 0.01,
        })),
      );

    // 6 tasks with consistent +0.5 lift -> signFlip p = 2/64 = 0.03125 < 0.05 -> effective
    const base6 = makeArm("baseline", [0, 0, 0, 0, 0, 0]);
    const skill6 = makeArm("with_skill", [1, 1, 1, 1, 1, 1]);
    const conf6 = computeConfidence(base6, skill6, 2);
    expect(signFlipPValue([1, 1, 1, 1, 1, 1])).toBeCloseTo(2 / 64, 5);
    expect(computeVerdict(6, base6, skill6, conf6)).toBe("effective");
    expect(computeDeltas(base6, skill6).passRate).toBe(1);

    // 6 tasks with 0 lift -> no_gain
    const same6 = makeArm("with_skill", [0, 0, 0, 0, 0, 0]);
    const confSame = computeConfidence(base6, same6, 2);
    expect(computeVerdict(6, base6, same6, confSame)).toBe("no_gain");

    // Too few tasks -> inconclusive
    const base3 = makeArm("baseline", [0, 0, 0]);
    const skill3 = makeArm("with_skill", [1, 1, 1]);
    expect(computeVerdict(3, base3, skill3, computeConfidence(base3, skill3, 2))).toBe("inconclusive");

    // Sample aggregation leaves errored runs out of passRate
    const agg: ProofTaskResult = aggregateSamples([
      { taskId: "t1", passed: true, outputPreview: "ok", durationMs: 50, costUsd: 0.01 },
      { taskId: "t1", passed: false, outputPreview: "", durationMs: 20, costUsd: 0, error: "timeout" },
    ]);
    expect(agg.passRate).toBe(1);
    expect(agg.errorSamples).toBe(1);
  });

  it("proof runner excludes answer keys, tracks activation, and runs paired mock proof", async () => {
    const normalized = normalizeSkillFiles([
      { path: "wrap/SKILL.md", content: "# Skill" },
      { path: "wrap/references/guide.md", content: "guide" },
      { path: "wrap/proofs.json", content: "SECRET" },
      { path: "wrap/evals/cases.json", content: "SECRET" },
    ]);
    expect(normalized.map((f) => f.path)).toEqual(["SKILL.md", "references/guide.md"]);
    expect(skillActivated({ skillsInvoked: ["ns:my-skill"], skillFilesRead: [] }, "my-skill")).toBe(true);

    const tasks: ProofTask[] = Array.from({ length: 6 }, (_, i) => ({
      id: `task-${i + 1}`,
      prompt: `Solve task ${i + 1}`,
      checkers: [{ type: "contains", value: "TOKEN_OK" }],
    }));

    const report = await runPairedProof({
      skill: { slug: "token-skill", files: [{ path: "SKILL.md", content: "# Use TOKEN_OK" }] },
      tasks,
      samples: 2,
      runClaude: async (_prompt, opts) => {
        const hasSkill = opts.cwd.includes("veriloop-proof");
        // Detect whether skill was written inside cwd
        const { existsSync } = await import("node:fs");
        const installed = existsSync(`${opts.cwd}/.claude/skills/token-skill/SKILL.md`);
        return {
          output: installed && hasSkill ? "Result: TOKEN_OK" : "Result: plain",
          costUsd: 0.005,
          skillsInvoked: installed ? ["token-skill"] : [],
          skillFilesRead: [],
          model: "mock-claude",
          agentVersion: "2.0.0",
          isolation: "setting-sources",
          numTurns: 1,
        };
      },
    });

    expect(report.verdict).toBe("effective");
    expect(report.withSkill.activationRate).toBe(1);
    expect(report.deltas.passRate).toBe(1);
  });

  it("trace parser & analyzer parse Claude Code and Codex JSONL and detect missed triggers + corrections", async () => {
    const claudeJsonl = [
      JSON.stringify({
        timestamp: "2026-12-01T10:00:00Z",
        sessionId: "sess-1",
        cwd: "/repo/app",
        message: { role: "user", content: "Help me fix layout shift CLS where images jump on load" },
      }),
      JSON.stringify({
        timestamp: "2026-12-01T10:00:05Z",
        sessionId: "sess-1",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "npm test" } }],
          usage: { input_tokens: 100, output_tokens: 40 },
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-01T10:00:06Z",
        sessionId: "sess-1",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tool-1", is_error: true, content: "failed" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-01T10:00:15Z",
        sessionId: "sess-1",
        message: {
          role: "user",
          content: "No, I already told you never use hardcoded hex colors, always use tokens instead!",
        },
      }),
    ].join("\n");

    const claudeTrace = parseClaudeCodeSessionJsonl(claudeJsonl, "sess-1.jsonl");
    expect(claudeTrace.runtime).toBe("claude-code");
    expect(claudeTrace.userMessages).toHaveLength(2);
    expect(claudeTrace.status).toBe("error");

    const codexJsonl = [
      JSON.stringify({ timestamp: "2026-12-01T11:00:00Z", type: "session_meta", payload: { id: "cx-1", cwd: "/repo" } }),
      JSON.stringify({ timestamp: "2026-12-01T11:00:01Z", type: "event", payload: { type: "user_message", message: "Audit CSS layout shift" } }),
      JSON.stringify({ timestamp: "2026-12-01T11:00:02Z", type: "event", payload: { type: "exec_command_end", call_id: "c1", command: "pnpm check", exit_code: 0 } }),
    ].join("\n");

    const codexTrace = parseCodexSessionJsonl(codexJsonl, "cx-1.jsonl");
    expect(codexTrace.runtime).toBe("codex");
    expect(codexTrace.spans).toHaveLength(1);
    expect(codexTrace.status).toBe("success");

    const installed = [
      makeSkill(
        "fix-layout-shift",
        "fix-layout-shift",
        "Find and fix Cumulative Layout Shift (CLS) when fonts, images, or buttons jump on load.",
        "Check CLS.",
      ),
    ];

    const report = await analyzeTraces({
      traces: [claudeTrace, codexTrace],
      installedSkills: installed,
      triggerThreshold: 0.45,
    });

    expect(report.sessionsAnalyzed).toBe(2);
    expect(report.missedTriggers.some((m) => m.suggestedSkill === "fix-layout-shift")).toBe(true);
    expect(report.corrections.length).toBeGreaterThanOrEqual(1);
    expect(report.trustPyramidSuggestions.length).toBeGreaterThan(0);
  });
});
