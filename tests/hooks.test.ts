import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runPromptRouteHook } from "../src/hooks/prompt-route.js";
import { runSessionStartHook } from "../src/hooks/session-start.js";
import { runStopGateHook } from "../src/hooks/stop-gate.js";
import { runVerification } from "../src/verifier/runner.js";
import { verifierConfigSchema } from "../src/verifier/schema.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Claude Code Hooks", () => {
  it("session-start checks doctor and syncs skills from a canonical directory", async () => {
    const repo = await makeTempDir("veriloop-hook-ss-");
    const sourceSkills = await makeTempDir("veriloop-sync-src-");
    const targetSkills = await makeTempDir("veriloop-sync-dst-");

    await mkdir(join(sourceSkills, "demo-skill"), { recursive: true });
    await writeFile(
      join(sourceSkills, "demo-skill", "SKILL.md"),
      "---\nname: demo-skill\ndescription: Use when testing sync.\n---\n# Demo\n",
      "utf8",
    );

    await writeFile(
      join(repo, "veriloop.json"),
      JSON.stringify({
        version: "1",
        name: "hook-app",
        doctor: [{ id: "pkg", exists: "missing-file.txt", fixHint: "Create missing-file.txt" }],
      }),
      "utf8",
    );

    const out = await runSessionStartHook({
      cwd: repo,
      syncFrom: sourceSkills,
      syncTarget: targetSkills,
    });

    expect(out.syncedSkills).toEqual(["demo-skill"]);
    expect(existsSync(join(targetSkills, "demo-skill", "SKILL.md"))).toBe(true);
    expect(out.doctorOk).toBe(false);
    expect(out.hookSpecificOutput?.additionalContext).toContain("BLOCKED");
    expect(out.hookSpecificOutput?.additionalContext).toContain("Linked 1 skill(s)");
  });

  it("prompt-route emits compact card above threshold and stays silent below threshold", async () => {
    const skillsDir = await makeTempDir("veriloop-hook-route-");
    await mkdir(join(skillsDir, "fix-layout-shift"), { recursive: true });
    await writeFile(
      join(skillsDir, "fix-layout-shift", "SKILL.md"),
      "---\nname: fix-layout-shift\ndescription: Find and fix Cumulative Layout Shift (CLS) when fonts, images, or buttons jump on load.\n---\n# Fix CLS\n",
      "utf8",
    );

    const hit = await runPromptRouteHook({
      prompt: "Buttons jump on page load, help me fix layout shift CLS",
      skillsDirs: [skillsDir],
      includeUserDirs: false,
      threshold: 0.5,
    });
    expect(hit.matched).toBe(true);
    expect(hit.skillSlug).toBe("fix-layout-shift");
    expect(hit.hookSpecificOutput?.additionalContext).toContain("[veriloop route]");

    const miss = await runPromptRouteHook({
      prompt: "Say hello",
      skillsDirs: [skillsDir],
      includeUserDirs: false,
      threshold: 0.55,
    });
    expect(miss.matched).toBe(false);
    expect(miss.hookSpecificOutput).toBeUndefined();
  });

  it("stop-gate approves clean tree, blocks unverified diffs up to maxBlocks, and approves once verified", async () => {
    const repo = await makeTempDir("veriloop-hook-stop-");
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "stop@veriloop.local"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Stop Gate"], { cwd: repo });

    const configObj = verifierConfigSchema.parse({
      name: "stop-app",
      checks: [{ id: "pass-check", tier: "static", command: "echo verified-ok" }],
      stopGate: { enabled: true, tiers: ["static"], maxBlocks: 2 },
    });
    await writeFile(join(repo, "veriloop.json"), JSON.stringify(configObj, null, 2), "utf8");
    await writeFile(join(repo, "app.ts"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

    // 1. Clean working tree -> approve
    const clean = await runStopGateHook({ cwd: repo });
    expect(clean.action).toBe("approve");
    expect(clean.code).toBe("clean_tree");

    // 2. Edit code without running verify -> blocks 1/2, then 2/2, then cap_reached approves!
    await writeFile(join(repo, "app.ts"), "export const v = 2;\n", "utf8");

    const block1 = await runStopGateHook({ cwd: repo });
    expect(block1.action).toBe("block");
    expect(block1.code).toBe("unverified_no_receipt");
    expect(block1.blockCount).toBe(1);
    expect(block1.hookJson.decision).toBe("block");

    const block2 = await runStopGateHook({ cwd: repo });
    expect(block2.action).toBe("block");
    expect(block2.blockCount).toBe(2);

    const cap = await runStopGateHook({ cwd: repo });
    expect(cap.action).toBe("approve");
    expect(cap.code).toBe("cap_reached");

    // 3. Edit code again (new fingerprint resets retry counter) -> verify -> approve!
    await writeFile(join(repo, "app.ts"), "export const v = 3;\n", "utf8");
    const blockNew = await runStopGateHook({ cwd: repo });
    expect(blockNew.action).toBe("block");
    expect(blockNew.blockCount).toBe(1);

    const receipt = await runVerification({ repoPath: repo, config: configObj, tier: "static" });
    expect(receipt.verdict).toBe("PASS");

    const verified = await runStopGateHook({ cwd: repo });
    expect(verified.action).toBe("approve");
    expect(verified.code).toBe("verified");
  });
});
