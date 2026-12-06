import { mkdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { appendDecisionRow } from "../verifier/decisions-log.js";
import { allocateWorktreePort } from "../verifier/ports.js";
import {
  generateRunId,
  mapWithConcurrency,
  runVerification,
  type VerificationReceipt,
  type VerificationVerdict,
} from "../verifier/runner.js";
import type { CheckTier, VerifierConfig } from "../verifier/schema.js";
import { resolveFleetStateDir } from "../verifier/state.js";
import { discoverWorktrees, type DiscoveredWorktree } from "./worktrees.js";

export interface FleetRunOptions {
  repoPath?: string;
  paths?: string[];
  config: VerifierConfig;
  isExternalConfig?: boolean;
  tier?: CheckTier | "all";
  concurrency?: number;
  checkConcurrency?: number;
  stateDir?: string;
  /** Write state inside each worktree's `.veriloop/` instead of fleet external state dir (default false = zero repo pollution) */
  inRepoState?: boolean;
  onWorktreeComplete?: (receipt: VerificationReceipt, index: number, total: number) => void;
}

export interface FleetReport {
  version: "1";
  fleetRunId: string;
  projectName: string;
  tier: CheckTier | "all";
  concurrency: number;
  startedAt: string;
  completedAt: string;
  wallDurationMs: number;
  sumWorktreeDurationMs: number;
  overallVerdict: "PASS" | "FAIL";
  summary: {
    total: number;
    passed: number;
    failed: number;
    blockedDoctor: number;
  };
  reportPath: string;
  decisionsLogPath: string;
  worktrees: VerificationReceipt[];
}

export async function runFleet(options: FleetRunOptions): Promise<FleetReport> {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const tier = options.tier ?? "static";
  const concurrency = Math.max(1, options.concurrency ?? 3);
  const checkConcurrency = Math.max(1, options.checkConcurrency ?? 4);
  const fleetRunId = `fleet-${generateRunId()}`;

  const discovered: DiscoveredWorktree[] = await discoverWorktrees({
    repoPath: options.repoPath,
    paths: options.paths,
  });

  if (discovered.length === 0) {
    throw new Error("No worktrees discovered. Provide --repo <git-repo> or --paths <dir1,dir2>.");
  }

  const anchorPath = resolve(options.repoPath ?? discovered[0]!.path);
  const fleetStateDir = resolveFleetStateDir(anchorPath, options.stateDir);
  const fleetRunDir = join(fleetStateDir, "runs", fleetRunId);
  const fleetDecisionsLogPath = join(fleetStateDir, "decisions.tsv");
  await mkdir(fleetRunDir, { recursive: true });

  const receipts = await mapWithConcurrency(
    discovered,
    concurrency,
    async (wt, idx) => {
      const alloc = allocateWorktreePort(wt.path, options.config.portBase, options.config.portSpan);
      const wtStateDir = options.inRepoState
        ? undefined
        : join(fleetStateDir, "worktrees", `${alloc.slug}-${alloc.worktreeId}`);

      const receipt = await runVerification({
        repoPath: wt.path,
        config: options.config,
        isExternalConfig: options.isExternalConfig ?? true,
        readOnlyRepo: !options.inRepoState,
        stateDir: wtStateDir,
        tier,
        concurrency: checkConcurrency,
        action: "fleet",
      });

      options.onWorktreeComplete?.(receipt, idx, discovered.length);
      return receipt;
    },
  );

  for (const r of receipts) {
    const failedIds = r.checks.filter((c) => !c.passed).map((c) => c.id);
    const failedDoctorIds = r.doctor.items.filter((d) => !d.ok).map((d) => d.id);
    const note =
      r.verdict === "PASS"
        ? `port=${r.port} all ${r.passedCount} checks passed`
        : r.verdict === "BLOCKED_DOCTOR"
          ? `port=${r.port} doctor blocked: ${failedDoctorIds.join(", ")}`
          : `port=${r.port} failed: ${failedIds.join(", ")}`;

    await appendDecisionRow(fleetDecisionsLogPath, {
      timestamp: r.completedAt,
      runId: fleetRunId,
      worktree: r.worktree,
      branch: r.branch,
      commit: r.commit,
      action: "fleet",
      tier,
      verdict: r.verdict,
      passed: r.passedCount,
      failed: r.failedCount,
      durationMs: r.durationMs,
      evidencePath: r.artifactDir,
      note,
    });
  }

  const passed = receipts.filter((r) => r.verdict === "PASS").length;
  const failed = receipts.filter((r) => r.verdict === "FAIL").length;
  const blockedDoctor = receipts.filter((r) => r.verdict === "BLOCKED_DOCTOR").length;
  const overallVerdict: "PASS" | "FAIL" = failed === 0 && blockedDoctor === 0 ? "PASS" : "FAIL";
  const reportPath = join(fleetRunDir, "report.json");

  const report: FleetReport = {
    version: "1",
    fleetRunId,
    projectName: options.config.name,
    tier,
    concurrency,
    startedAt,
    completedAt: new Date().toISOString(),
    wallDurationMs: Date.now() - startedMs,
    sumWorktreeDurationMs: receipts.reduce((s, r) => s + r.durationMs, 0),
    overallVerdict,
    summary: {
      total: receipts.length,
      passed,
      failed,
      blockedDoctor,
    },
    reportPath,
    decisionsLogPath: fleetDecisionsLogPath,
    worktrees: receipts,
  };

  await writeFile(reportPath, JSON.stringify(report, null, 2), "utf8");
  return report;
}

export function formatFleetTable(report: FleetReport): string {
  const headers = ["WORKTREE", "BRANCH", "PORT", "DOCTOR", "VERDICT", "CHECKS", "TIME", "NOTES"];
  const rows = report.worktrees.map((r) => {
    const failedChecks = r.checks.filter((c) => !c.passed).map((c) => c.id);
    const failedDoc = r.doctor.items.filter((d) => !d.ok).map((d) => d.id);
    const note =
      r.verdict === "PASS"
        ? "ok"
        : r.verdict === "BLOCKED_DOCTOR"
          ? `doctor: ${failedDoc.join(",")}`
          : `fail: ${failedChecks.join(",")}`;
    return [
      truncateCell(basename(r.worktree), 24),
      truncateCell(r.branch, 28),
      String(r.port),
      r.doctor.ok ? "OK" : "FAIL",
      formatVerdict(r.verdict),
      r.verdict === "BLOCKED_DOCTOR" ? "-" : `${r.passedCount}/${r.checks.length}`,
      `${(r.durationMs / 1000).toFixed(2)}s`,
      truncateCell(note, 34),
    ];
  });

  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((row) => (row[i] ?? "").length)),
  );

  const fmtRow = (cols: string[]) =>
    cols.map((c, i) => c.padEnd(widths[i] ?? c.length)).join("  ");

  const sep = widths.map((w) => "-".repeat(w)).join("  ");
  const lines = [
    `Fleet ${report.fleetRunId} | project=${report.projectName} | tier=${report.tier} | concurrency=${report.concurrency}`,
    "",
    fmtRow(headers),
    sep,
    ...rows.map(fmtRow),
    "",
    `Summary: ${report.summary.passed} PASS, ${report.summary.failed} FAIL, ${report.summary.blockedDoctor} BLOCKED_DOCTOR (total ${report.summary.total}) | wall ${(report.wallDurationMs / 1000).toFixed(2)}s (sum ${(report.sumWorktreeDurationMs / 1000).toFixed(2)}s)`,
    `Report:    ${report.reportPath}`,
    `Decisions: ${report.decisionsLogPath}`,
  ];
  return lines.join("\n");
}

function formatVerdict(v: VerificationVerdict): string {
  return v;
}

function truncateCell(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
