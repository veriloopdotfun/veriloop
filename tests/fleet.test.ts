import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatFleetTable, runFleet } from "../src/fleet/runner.js";
import { parseWorktreeListPorcelain } from "../src/fleet/worktrees.js";
import { verifierConfigSchema } from "../src/verifier/schema.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Fleet multi-worktree execution", () => {
  it("parses git worktree list --porcelain accurately", () => {
    const raw = [
      "worktree /repo/main",
      "HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "branch refs/heads/main",
      "",
      "worktree /repo/wt-feature",
      "HEAD bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "detached",
      "",
      "worktree /repo/wt-stale",
      "HEAD cccccccccccccccccccccccccccccccccccccccc",
      "branch refs/heads/old",
      "prunable gitdir file points to non-existent location",
    ].join("\n");

    const parsed = parseWorktreeListPorcelain(raw);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]?.branch).toBe("main");
    expect(parsed[1]?.detached).toBe(true);
    expect(parsed[1]?.branch).toBe("detached@bbbbbbbb");
    expect(parsed[2]?.prunable).toBe(true);
  });

  it("discovers real git worktrees and verifies them in parallel without polluting worktrees", async () => {
    const root = await mkdtemp(join(tmpdir(), "veriloop-fleet-main-"));
    const wt2 = join(tmpdir(), `veriloop-fleet-wt2-${Date.now()}`);
    const fleetState = await mkdtemp(join(tmpdir(), "veriloop-fleet-state-"));
    tempDirs.push(root, wt2, fleetState);

    execFileSync("git", ["init", "-b", "main"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "fleet@veriloop.local"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Fleet Test"], { cwd: root });
    await writeFile(join(root, "ok.txt"), "ready\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: root, stdio: "ignore" });

    execFileSync("git", ["worktree", "add", "-b", "feat/second", wt2], {
      cwd: root,
      stdio: "ignore",
    });

    // Make wt2 fail doctor by deleting ok.txt? Better: add a marker file only in root!
    await writeFile(join(root, "ready.flag"), "1", "utf8");

    const config = verifierConfigSchema.parse({
      name: "fleet-demo",
      doctor: [{ id: "ready-flag", exists: "ready.flag", fixHint: "Create ready.flag" }],
      checks: [{ id: "echo-check", tier: "static", command: "echo ok-$VERILOOP_PORT" }],
    });

    const report = await runFleet({
      repoPath: root,
      config,
      tier: "static",
      concurrency: 2,
      stateDir: fleetState,
    });

    expect(report.summary.total).toBe(2);
    expect(report.summary.passed).toBe(1);
    expect(report.summary.blockedDoctor).toBe(1);
    expect(report.overallVerdict).toBe("FAIL");
    expect(existsSync(report.reportPath)).toBe(true);
    expect(existsSync(report.decisionsLogPath)).toBe(true);

    // Zero repo pollution in either worktree!
    expect(existsSync(join(root, ".veriloop"))).toBe(false);
    expect(existsSync(join(wt2, ".veriloop"))).toBe(false);

    // Distinct isolated ports
    expect(report.worktrees[0]?.port).not.toBe(report.worktrees[1]?.port);

    const table = formatFleetTable(report);
    expect(table).toContain("PASS");
    expect(table).toContain("BLOCKED_DOCTOR");
  });
});
