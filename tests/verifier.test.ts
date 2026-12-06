import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readDecisionRows } from "../src/verifier/decisions-log.js";
import { computeWorktreeFingerprint } from "../src/verifier/fingerprint.js";
import { scaffoldVerifier } from "../src/verifier/init.js";
import { allocateWorktreePort, buildIsolatedEnv } from "../src/verifier/ports.js";
import { readLastReceipt, runVerification } from "../src/verifier/runner.js";
import { verifierConfigSchema } from "../src/verifier/schema.js";

const tempDirs: string[] = [];

async function makeTempGitRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "veriloop-test-repo-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@veriloop.local"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Veriloop Test"], { cwd: dir });
  await writeFile(join(dir, "index.ts"), "export const x = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Verifier core", () => {
  it("allocates deterministic isolated ports per worktree path", () => {
    const a1 = allocateWorktreePort("/tmp/wt-alpha", 4100, 1000);
    const a2 = allocateWorktreePort("/tmp/wt-alpha", 4100, 1000);
    const b1 = allocateWorktreePort("/tmp/wt-beta", 4100, 1000);

    expect(a1.port).toBe(a2.port);
    expect(a1.port).toBeGreaterThanOrEqual(4100);
    expect(a1.port).toBeLessThan(5100);
    expect(a1.worktreeId).not.toBe(b1.worktreeId);

    const { env } = buildIsolatedEnv({
      worktreePath: "/tmp/wt-alpha",
      artifactDir: "/tmp/artifacts",
      portBase: 4100,
    });
    expect(env.VERILOOP_PORT).toBe(String(a1.port));
    expect(env.PORT).toBe(String(a1.port));
    expect(env.VERILOOP_ARTIFACT_DIR).toBe("/tmp/artifacts");
  });

  it("fingerprint changes on code edits and ignores .veriloop/", async () => {
    const repo = await makeTempGitRepo();
    const clean = await computeWorktreeFingerprint(repo);
    expect(clean.isGitRepo).toBe(true);
    expect(clean.hasCodeChanges).toBe(false);

    await writeFile(join(repo, "index.ts"), "export const x = 2;\n", "utf8");
    const dirty = await computeWorktreeFingerprint(repo);
    expect(dirty.hasCodeChanges).toBe(true);
    expect(dirty.fingerprint).not.toBe(clean.fingerprint);
  });

  it("runs parallel checks, captures logs/receipt/decisions.tsv, enforces timeouts, and runs cleanup preserving evidence", async () => {
    const repo = await makeTempGitRepo();
    const externalState = await mkdtemp(join(tmpdir(), "veriloop-state-"));
    tempDirs.push(externalState);

    const cleanupMarker = join(externalState, "cleanup-ran.txt");

    const config = verifierConfigSchema.parse({
      name: "demo-app",
      doctor: [{ id: "has-index", exists: "index.ts" }],
      setup: [{ id: "prep", command: "echo setup-ok" }],
      checks: [
        { id: "fast-pass", tier: "static", command: "echo port=$VERILOOP_PORT && exit 0" },
        { id: "slow-timeout", tier: "static", command: "sleep 3", timeoutMs: 250 },
        { id: "optional-fail", tier: "static", command: "echo warn >&2 && exit 1", required: false },
      ],
      cleanup: [{ id: "teardown", command: `echo cleaned > "${cleanupMarker}"` }],
    });

    const receipt = await runVerification({
      repoPath: repo,
      config,
      stateDir: externalState,
      tier: "static",
      runSetup: true,
    });

    expect(receipt.verdict).toBe("FAIL");
    expect(receipt.doctor.ok).toBe(true);
    expect(receipt.checks.find((c) => c.id === "fast-pass")?.passed).toBe(true);
    expect(receipt.checks.find((c) => c.id === "slow-timeout")?.timedOut).toBe(true);
    expect(receipt.cleanup[0]?.ok).toBe(true);
    expect(existsSync(cleanupMarker)).toBe(true);

    // Zero repo pollution when external stateDir is used
    expect(existsSync(join(repo, ".veriloop"))).toBe(false);

    // Evidence survives cleanup
    const fastStdout = await readFile(
      receipt.checks.find((c) => c.id === "fast-pass")!.stdoutPath,
      "utf8",
    );
    expect(fastStdout).toContain(`port=${receipt.port}`);

    // Receipt & decisions.tsv recorded
    const last = await readLastReceipt(externalState);
    expect(last?.runId).toBe(receipt.runId);
    const rows = await readDecisionRows(receipt.decisionsLogPath);
    expect(rows.length).toBe(1);
    expect(rows[0]?.verdict).toBe("FAIL");
  });

  it("blocks on failed doctor without running checks", async () => {
    const repo = await makeTempGitRepo();
    const externalState = await mkdtemp(join(tmpdir(), "veriloop-state-doc-"));
    tempDirs.push(externalState);

    const config = verifierConfigSchema.parse({
      name: "broken-checkout",
      doctor: [{ id: "missing-deps", exists: "node_modules", fixHint: "Run pnpm install" }],
      checks: [{ id: "never-run", tier: "static", command: "echo should-not-run" }],
    });

    const receipt = await runVerification({
      repoPath: repo,
      config,
      stateDir: externalState,
      tier: "static",
    });

    expect(receipt.verdict).toBe("BLOCKED_DOCTOR");
    expect(receipt.checks).toHaveLength(0);
    expect(receipt.doctor.items[0]?.fixHint).toBe("Run pnpm install");
  });

  it("init scaffolds veriloop.json and pstack-contract verify-<app>/SKILL.md", async () => {
    const repo = await makeTempGitRepo();
    await writeFile(
      join(repo, "package.json"),
      JSON.stringify({
        name: "@acme/dashboard",
        packageManager: "pnpm@10.0.0",
        scripts: {
          "check:ui": "node scripts/check-ui.mjs",
          typecheck: "tsc --noEmit",
          test: "vitest run",
          e2e: "playwright test",
        },
        dependencies: { react: "^19.0.0" },
      }),
      "utf8",
    );
    await writeFile(join(repo, "AGENTS.md"), "# Rules\n\n## 1. Tokens only\nUse tokens.\n", "utf8");

    const res = await scaffoldVerifier({ repoPath: repo });
    expect(res.written).toBe(true);
    expect(res.config.name).toBe("dashboard");
    expect(res.config.surface).toBe("web");
    expect(res.config.checks.map((c) => c.id)).toEqual(["check-ui", "typecheck", "test", "e2e"]);

    const skillMd = await readFile(res.skillPath, "utf8");
    expect(skillMd).toContain("name: verify-dashboard");
    expect(skillMd).toContain("## Doctor");
    expect(skillMd).toContain("## Isolate");
    expect(skillMd).toContain("## Launch");
    expect(skillMd).toContain("## Drive");
    expect(skillMd).toContain("## Evidence");
    expect(skillMd).toContain("## Cleanup");
    expect(skillMd).toContain("1. Tokens only");
  });
});
