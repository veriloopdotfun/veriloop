import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { DecisionProvider } from "../src/decision/types.js";
import { readDecisionRows } from "../src/verifier/decisions-log.js";
import { loadVeriloopMetrics } from "../src/verifier/metrics.js";
import { verifierConfigSchema } from "../src/verifier/schema.js";
import {
  evaluateSpatialRelation,
  parseSpatialSpec,
  runVisualCheck,
} from "../src/verifier/visual.js";
import { runWatch } from "../src/verifier/watch.js";

// Valid 1x1 PNG bytes (67 bytes) so image format / macOS sips inspection works cleanly
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64",
);

function makeStaticProvider(chosenId: string, confidence = 0.92, reason = "mocked triage"): DecisionProvider {
  return {
    kind: "jev",
    name: "jev:mock",
    async choice(_query, options) {
      return {
        chosenId,
        confidence,
        margin: 0.7,
        scores: options.map((o) => ({
          id: o.id,
          score: o.id === chosenId ? confidence : 0.05,
          probability: o.id === chosenId ? confidence : 0.05,
        })),
        provider: "jev:mock",
        latencyMs: 12,
        reason,
      };
    },
    async noul() {
      return { decision: true, confidence: 0.9, provider: "jev:mock", latencyMs: 10 };
    },
    async score() {
      return { score: 0.9, provider: "jev:mock", latencyMs: 10 };
    },
  };
}

describe("veriloop visual (TypeSafe Jev multimodal assertions)", () => {
  it("parses spatial specs and evaluates above/below/left-of/right-of relations", () => {
    expect(parseSpatialSpec("above", "Translate button::Post body")).toEqual({
      relation: "above",
      targetA: "Translate button",
      targetB: "Post body",
    });
    expect(() => parseSpatialSpec("left-of", "missing-separator")).toThrow(/Expected/);

    const topBox = { top: 0.1, bottom: 0.25, left: 0.1, right: 0.4 };
    const bottomBox = { top: 0.4, bottom: 0.8, left: 0.55, right: 0.95 };

    expect(evaluateSpatialRelation("above", topBox, bottomBox).passed).toBe(true);
    expect(evaluateSpatialRelation("below", bottomBox, topBox).passed).toBe(true);
    expect(evaluateSpatialRelation("left-of", topBox, bottomBox).passed).toBe(true);
    expect(evaluateSpatialRelation("right-of", bottomBox, topBox).passed).toBe(true);
    expect(evaluateSpatialRelation("above", bottomBox, topBox).passed).toBe(false);
    expect(evaluateSpatialRelation("left-of", bottomBox, topBox).passed).toBe(false);
  });

  it("posts assets with TypeSafe-Danger-Zone-Images header and evaluates noul, score, and spatial boxes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "veriloop-visual-"));
    try {
      const currentImg = join(dir, "current.png");
      const baselineImg = join(dir, "baseline.png");
      await writeFile(currentImg, TINY_PNG);
      await writeFile(baselineImg, TINY_PNG);

      let capturedUrl = "";
      let capturedHeaders: Record<string, string> = {};
      let capturedBody: Record<string, unknown> = {};

      const mockFetch: typeof fetch = async (input, init) => {
        capturedUrl = String(input);
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            model: "jev-1.14.0",
            answers: {
              noul_0: { type: "noul", noul: 0.91 },
              score_0: { type: "score", score: 2.6 },
              sp_0_a: {
                type: "box",
                box: { top: 0.12, bottom: 0.2, left: 0.1, right: 0.3 },
                confidence: 0.42,
              },
              sp_0_b: {
                type: "box",
                box: { top: 0.3, bottom: 0.75, left: 0.1, right: 0.9 },
                confidence: 0.38,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };

      const report = await runVisualCheck({
        imagePath: currentImg,
        baselineImagePath: baselineImg,
        noulCriteria: ["Does the header look aligned?"],
        scoreRubrics: ["Visual polish and spacing"],
        spatialAssertions: [
          { relation: "above", targetA: "Translate button", targetB: "Post content" },
        ],
        apiKey: "test-key",
        fetchFn: mockFetch,
      });

      expect(capturedUrl).toBe("https://api.typesafe.ai/v1/systemone");
      expect(capturedHeaders["TypeSafe-Danger-Zone-Images"]).toBe("true");
      expect(capturedHeaders.Authorization).toBe("Bearer test-key");
      expect(Object.keys((capturedBody.assets ?? {}) as Record<string, unknown>)).toEqual([
        "current_screen",
        "baseline_screen",
      ]);

      expect(report.ok).toBe(true);
      expect(report.needsHumanReview).toBe(false);
      expect(report.model).toBe("jev-1.14.0");
      expect(report.assertions).toHaveLength(3);
      expect(report.assertions.every((a) => a.passed)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("flags needsHumanReview when noul lands in the uncertain band and clear FAIL when very low", async () => {
    const dir = await mkdtemp(join(tmpdir(), "veriloop-visual-band-"));
    try {
      const img = join(dir, "shot.png");
      await writeFile(img, TINY_PNG);

      const uncertainRes = await runVisualCheck({
        imagePath: img,
        noulCriteria: ["Is the icon aligned?"],
        threshold: 0.7,
        uncertainLow: 0.35,
        apiKey: "test-key",
        fetchFn: async () =>
          new Response(
            JSON.stringify({ model: "jev-1.14.0", answers: { noul_0: { type: "noul", noul: 0.52 } } }),
            { status: 200 },
          ),
      });
      expect(uncertainRes.ok).toBe(false);
      expect(uncertainRes.needsHumanReview).toBe(true);

      const clearFailRes = await runVisualCheck({
        imagePath: img,
        noulCriteria: ["Is the icon aligned?"],
        threshold: 0.7,
        uncertainLow: 0.35,
        apiKey: "test-key",
        fetchFn: async () =>
          new Response(
            JSON.stringify({ model: "jev-1.14.0", answers: { noul_0: { type: "noul", noul: 0.08 } } }),
            { status: 200 },
          ),
      });
      expect(clearFailRes.ok).toBe(false);
      expect(clearFailRes.needsHumanReview).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("veriloop watch (Orca-inspired Polling + Inquiry supervisor)", () => {
  it("auto-repairs a mechanical failure and reaches ALL_PASSED on the next polling cycle", async () => {
    const dir = await mkdtemp(join(tmpdir(), "veriloop-watch-auto-"));
    try {
      const target = join(dir, "status.txt");
      await writeFile(target, "broken\n", "utf8");

      const config = verifierConfigSchema.parse({
        version: "1",
        name: "watch-auto-demo",
        doctor: [{ id: "file-present", exists: "status.txt" }],
        checks: [
          {
            id: "check-ok",
            tier: "static",
            command: "grep -q '^ok$' status.txt",
          },
        ],
      });

      const repairCalls: string[] = [];
      const res = await runWatch({
        repoPath: dir,
        config,
        tier: "static",
        intervalSec: 0,
        maxCycles: 4,
        autoRepair: true,
        maxRepairs: 2,
        driver: "codex",
        provider: makeStaticProvider("auto_repair", 0.94, "mechanical check failure"),
        sleepFn: async () => {},
        repairRunner: async ({ repoPath, prompt }) => {
          repairCalls.push(prompt);
          await writeFile(join(repoPath, "status.txt"), "ok\n", "utf8");
          return { ok: true, summary: "fixed status.txt", durationMs: 42 };
        },
      });

      expect(res.status).toBe("ALL_PASSED");
      expect(res.cycles).toHaveLength(2);
      expect(res.cycles[0]?.repairsTriggered).toBe(1);
      expect(res.cycles[1]?.passedWorktrees).toBe(1);
      expect(res.inquiries).toHaveLength(0);
      expect(repairCalls).toHaveLength(1);
      expect(repairCalls[0]).toContain("check-ok");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("escalates to human inquiry on ambiguous/stalled failure, applies human guidance via repair runner, and passes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "veriloop-watch-guide-"));
    try {
      await writeFile(join(dir, "copy.txt"), "wrong-copy\n", "utf8");
      const config = verifierConfigSchema.parse({
        version: "1",
        name: "watch-guide-demo",
        doctor: [{ id: "copy-exists", exists: "copy.txt" }],
        checks: [
          {
            id: "check-copy",
            tier: "static",
            command: "grep -q '^translate-above-post$' copy.txt",
          },
        ],
      });

      let receivedGuidancePrompt = "";
      const res = await runWatch({
        repoPath: dir,
        config,
        tier: "static",
        intervalSec: 0,
        maxCycles: 3,
        autoRepair: false,
        driver: "codex",
        provider: makeStaticProvider("ask_human", 0.89, "ambiguous UX requirement"),
        sleepFn: async () => {},
        promptHuman: async (inquiry) => {
          expect(inquiry.verdict).toBe("FAIL");
          expect(inquiry.triageProvider).toBe("jev:mock");
          return {
            action: "guide_agent",
            guidance: "Put translate-above-post into copy.txt",
          };
        },
        repairRunner: async ({ repoPath, prompt }) => {
          receivedGuidancePrompt = prompt;
          await writeFile(join(repoPath, "copy.txt"), "translate-above-post\n", "utf8");
          return { ok: true, summary: "applied human guidance", durationMs: 35 };
        },
      });

      expect(res.status).toBe("ALL_PASSED");
      expect(res.inquiries).toHaveLength(1);
      expect(res.pendingInquiryPath).toBeTruthy();
      expect(receivedGuidancePrompt).toContain("Put translate-above-post into copy.txt");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes pending-inquiry.json, logs escalate row to decisions.tsv, and returns NEEDS_HUMAN_INPUT in non-interactive mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "veriloop-watch-headless-"));
    const stateDir = join(dir, ".custom-state");
    try {
      const config = verifierConfigSchema.parse({
        version: "1",
        name: "watch-headless-demo",
        doctor: [],
        checks: [
          {
            id: "failing-ui",
            tier: "static",
            command: "echo 'icon name mismatch' >&2; exit 1",
          },
        ],
      });

      const res = await runWatch({
        repoPath: dir,
        stateDir,
        config,
        tier: "static",
        intervalSec: 0,
        maxCycles: 3,
        autoRepair: false,
        nonInteractive: true,
        driver: "codex",
        provider: makeStaticProvider("ask_human", 0.87, "ambiguous icon choice"),
        sleepFn: async () => {},
      });

      expect(res.status).toBe("NEEDS_HUMAN_INPUT");
      expect(res.inquiries).toHaveLength(1);
      expect(res.pendingInquiryPath).toBe(join(stateDir, "pending-inquiry.json"));

      const pendingRaw = JSON.parse(await readFile(res.pendingInquiryPath!, "utf8")) as {
        verdict: string;
        pendingCount: number;
        triageProvider: string;
      };
      expect(pendingRaw.verdict).toBe("FAIL");
      expect(pendingRaw.pendingCount).toBe(1);
      expect(pendingRaw.triageProvider).toBe("jev:mock");

      const rows = await readDecisionRows(join(stateDir, "decisions.tsv"));
      expect(rows.some((r) => r.action === "escalate" && r.verdict === "NEEDS_HUMAN_INPUT")).toBe(
        true,
      );

      const metrics = await loadVeriloopMetrics({ repoPath: dir, stateDir });
      expect(metrics.escalations).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("respects wait_in_progress without interrupting an active agent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "veriloop-watch-wait-"));
    try {
      const config = verifierConfigSchema.parse({
        version: "1",
        name: "watch-wait-demo",
        doctor: [],
        checks: [{ id: "wip-check", tier: "static", command: "exit 1" }],
      });

      let repairInvoked = false;
      const res = await runWatch({
        repoPath: dir,
        config,
        tier: "static",
        intervalSec: 0,
        maxCycles: 1,
        stallCycles: 3,
        autoRepair: true,
        nonInteractive: true,
        provider: makeStaticProvider("wait_in_progress", 0.91, "active edits in progress"),
        sleepFn: async () => {},
        repairRunner: async () => {
          repairInvoked = true;
          return { ok: true, summary: "should not run", durationMs: 1 };
        },
      });

      expect(res.status).toBe("MAX_CYCLES_REACHED");
      expect(repairInvoked).toBe(false);
      expect(res.inquiries).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
