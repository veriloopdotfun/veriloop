import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readDecisionRows } from "../src/verifier/decisions-log.js";
import { runBoundedLoop, runSetup } from "../src/verifier/loop.js";
import { verifierConfigSchema } from "../src/verifier/schema.js";

describe("runSetup & runBoundedLoop", () => {
  it("runs deterministic setup[] steps and passes doctor afterward", async () => {
    const dir = await mkdtemp(join(tmpdir(), "veriloop-setup-"));
    try {
      const config = verifierConfigSchema.parse({
        version: "1",
        name: "demo-setup",
        doctor: [{ id: "env-ready", exists: ".ready" }],
        setup: [{ id: "create-ready", command: "touch .ready" }],
        checks: [],
      });

      const res = await runSetup({ repoPath: dir, config });
      expect(res.ok).toBe(true);
      expect(res.steps).toHaveLength(1);
      expect(res.steps[0]?.ok).toBe(true);
      expect(res.doctor.ok).toBe(true);

      const rows = await readDecisionRows(res.decisionsLogPath);
      expect(rows.some((r) => r.action === "setup" && r.verdict === "PASS")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("feeds real failing evidence into agent and stops on PASS", async () => {
    const dir = await mkdtemp(join(tmpdir(), "veriloop-loop-"));
    try {
      const targetFile = join(dir, "value.txt");
      await writeFile(targetFile, "broken\n", "utf8");

      const config = verifierConfigSchema.parse({
        version: "1",
        name: "demo-loop",
        doctor: [{ id: "target-exists", exists: "value.txt" }],
        checks: [
          {
            id: "must-be-fixed",
            tier: "static",
            command: "grep -q '^fixed$' value.txt || (echo 'Expected fixed in value.txt' >&2; exit 1)",
          },
        ],
      });

      const seenPrompts: string[] = [];
      const result = await runBoundedLoop({
        repoPath: dir,
        config,
        task: "Make value.txt contain 'fixed'",
        tier: "static",
        maxIterations: 3,
        agentRunner: async (ctx) => {
          seenPrompts.push(ctx.prompt);
          await writeFile(targetFile, "fixed\n", "utf8");
          return { ok: true, summary: "updated value.txt to fixed", durationMs: 12 };
        },
      });

      expect(result.status).toBe("PASSED");
      expect(result.finalReceipt.verdict).toBe("PASS");
      expect(seenPrompts).toHaveLength(1);
      expect(seenPrompts[0]).toContain("Expected fixed in value.txt");
      expect(seenPrompts[0]).toContain("must-be-fixed");

      const content = await readFile(targetFile, "utf8");
      expect(content.trim()).toBe("fixed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("respects maxIterations cap when agent cannot fix the check", async () => {
    const dir = await mkdtemp(join(tmpdir(), "veriloop-cap-"));
    try {
      const config = verifierConfigSchema.parse({
        version: "1",
        name: "demo-cap",
        checks: [
          {
            id: "always-fails",
            tier: "static",
            command: "echo 'still broken' >&2; exit 1",
          },
        ],
      });

      let calls = 0;
      const result = await runBoundedLoop({
        repoPath: dir,
        config,
        task: "Fix impossible check",
        maxIterations: 2,
        agentRunner: async () => {
          calls++;
          return { ok: true, summary: "no-op attempt", durationMs: 5 };
        },
      });

      expect(result.status).toBe("MAX_ITERATIONS_REACHED");
      expect(result.finalReceipt.verdict).toBe("FAIL");
      expect(calls).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
