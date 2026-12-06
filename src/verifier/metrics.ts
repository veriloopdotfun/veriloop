/**
 * Verification metrics aggregation (`veriloop metrics`) and zero-server
 * self-contained HTML report generator (`veriloop report`) backed by
 * append-only `decisions.tsv` audit logs.
 */

import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { readDecisionRows, type DecisionLogRow } from "./decisions-log.js";
import { resolveStateDir } from "./state.js";

export interface WorktreeMetricRow {
  worktree: string;
  label: string;
  branch: string;
  verifyRuns: number;
  passed: number;
  failed: number;
  passRate: number;
  stopBlocks: number;
  lastVerdict: string;
  lastRunAt: string;
}

export interface RecurringFailureRow {
  pattern: string;
  count: number;
  lastSeen: string;
}

export interface TrendPoint {
  index: number;
  timestamp: string;
  verdict: string;
  passed: boolean;
  rollingPassRate: number;
  durationMs: number;
  worktree: string;
}

export interface VeriloopMetricsSummary {
  sources: string[];
  totalRows: number;
  verifyRuns: number;
  passedRuns: number;
  failedRuns: number;
  blockedDoctorRuns: number;
  overallPassRate: number;
  firstPassAttempts: number;
  firstPassPasses: number;
  firstPassRate: number;
  stopGateBlocks: number;
  stopGateCapReached: number;
  loopAgentInvocations: number;
  escalations: number;
  setupRuns: number;
  avgVerifyDurationMs: number;
  byWorktree: WorktreeMetricRow[];
  topFailures: RecurringFailureRow[];
  trend: TrendPoint[];
  recentRows: DecisionLogRow[];
}

export async function discoverDecisionFiles(options: {
  repoPath?: string;
  filePath?: string;
  stateDir?: string;
  allWorkspaces?: boolean;
}): Promise<string[]> {
  if (options.filePath) {
    const abs = resolve(options.filePath);
    return existsSync(abs) ? [abs] : [];
  }

  const found = new Set<string>();

  if (options.allWorkspaces) {
    const wsRoot = join(homedir(), ".veriloop", "workspaces");
    if (existsSync(wsRoot)) {
      const entries = await readdir(wsRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const tsv = join(wsRoot, entry.name, "decisions.tsv");
        if (existsSync(tsv)) found.add(tsv);
      }
    }
    for (const dirName of ["fleet", "fleets"]) {
      const fleetRoot = join(homedir(), ".veriloop", dirName);
      if (!existsSync(fleetRoot)) continue;
      const entries = await readdir(fleetRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const tsv = join(fleetRoot, entry.name, "decisions.tsv");
        if (existsSync(tsv)) found.add(tsv);
      }
    }
  }

  if (options.repoPath || !options.allWorkspaces) {
    const absRepo = resolve(options.repoPath ?? process.cwd());
    const localTsv = join(resolveStateDir(absRepo, { stateDir: options.stateDir }), "decisions.tsv");
    if (existsSync(localTsv)) found.add(localTsv);
    const extTsv = join(resolveStateDir(absRepo, { readOnlyRepo: true }), "decisions.tsv");
    if (existsSync(extTsv)) found.add(extTsv);
  }

  return [...found];
}

export function computeMetrics(
  rows: DecisionLogRow[],
  sources: string[] = [],
): VeriloopMetricsSummary {
  const sorted = [...rows].sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  let verifyRuns = 0;
  let passedRuns = 0;
  let failedRuns = 0;
  let blockedDoctorRuns = 0;
  let stopGateBlocks = 0;
  let stopGateCapReached = 0;
  let loopAgentInvocations = 0;
  let escalations = 0;
  let setupRuns = 0;
  let verifyDurationTotal = 0;

  const worktreeMap = new Map<string, WorktreeMetricRow>();
  const failureMap = new Map<string, RecurringFailureRow>();
  const firstPassSeen = new Set<string>();
  let firstPassAttempts = 0;
  let firstPassPasses = 0;
  const trend: TrendPoint[] = [];

  for (const r of sorted) {
    const wtKey = r.worktree || "(unknown)";
    let wt = worktreeMap.get(wtKey);
    if (!wt) {
      wt = {
        worktree: wtKey,
        label: basename(wtKey) || wtKey,
        branch: r.branch || "unknown",
        verifyRuns: 0,
        passed: 0,
        failed: 0,
        passRate: 0,
        stopBlocks: 0,
        lastVerdict: r.verdict,
        lastRunAt: r.timestamp,
      };
      worktreeMap.set(wtKey, wt);
    }
    wt.branch = r.branch || wt.branch;
    wt.lastVerdict = r.verdict;
    wt.lastRunAt = r.timestamp;

    if (r.action === "stop-gate") {
      if (r.verdict === "BLOCKED") {
        stopGateBlocks += 1;
        wt.stopBlocks += 1;
      } else if (r.verdict === "STOP_GATE_CAP_REACHED") {
        stopGateCapReached += 1;
      }
      continue;
    }

    if (r.action === "loop") {
      loopAgentInvocations += 1;
      continue;
    }

    if (r.action === "escalate") {
      escalations += 1;
      continue;
    }

    if (r.action === "setup") {
      setupRuns += 1;
      continue;
    }

    if (r.action === "verify" || r.action === "fleet") {
      verifyRuns += 1;
      verifyDurationTotal += r.durationMs;
      wt.verifyRuns += 1;

      const isPass = r.verdict === "PASS";
      if (isPass) {
        passedRuns += 1;
        wt.passed += 1;
      } else {
        failedRuns += 1;
        wt.failed += 1;
        if (r.verdict === "BLOCKED_DOCTOR") blockedDoctorRuns += 1;
        const key = (r.note || r.verdict).trim().slice(0, 120);
        const prev = failureMap.get(key);
        if (prev) {
          prev.count += 1;
          prev.lastSeen = r.timestamp;
        } else {
          failureMap.set(key, { pattern: key, count: 1, lastSeen: r.timestamp });
        }
      }

      // First-pass rate grouped by worktree + commit + tier
      const fpKey = `${wtKey}::${r.commit}::${r.tier}`;
      if (!firstPassSeen.has(fpKey)) {
        firstPassSeen.add(fpKey);
        firstPassAttempts += 1;
        if (isPass) firstPassPasses += 1;
      }

      const windowStart = Math.max(0, trend.length - 9);
      const recentWindow = [...trend.slice(windowStart).map((p) => p.passed), isPass];
      const rolling = recentWindow.filter(Boolean).length / recentWindow.length;

      trend.push({
        index: trend.length + 1,
        timestamp: r.timestamp,
        verdict: r.verdict,
        passed: isPass,
        rollingPassRate: +rolling.toFixed(4),
        durationMs: r.durationMs,
        worktree: wt.label,
      });
    }
  }

  for (const wt of worktreeMap.values()) {
    wt.passRate = wt.verifyRuns > 0 ? +(wt.passed / wt.verifyRuns).toFixed(4) : 0;
  }

  return {
    sources,
    totalRows: sorted.length,
    verifyRuns,
    passedRuns,
    failedRuns,
    blockedDoctorRuns,
    overallPassRate: verifyRuns > 0 ? +(passedRuns / verifyRuns).toFixed(4) : 0,
    firstPassAttempts,
    firstPassPasses,
    firstPassRate: firstPassAttempts > 0 ? +(firstPassPasses / firstPassAttempts).toFixed(4) : 0,
    stopGateBlocks,
    stopGateCapReached,
    loopAgentInvocations,
    escalations,
    setupRuns,
    avgVerifyDurationMs: verifyRuns > 0 ? Math.round(verifyDurationTotal / verifyRuns) : 0,
    byWorktree: [...worktreeMap.values()].sort((a, b) => b.verifyRuns - a.verifyRuns),
    topFailures: [...failureMap.values()].sort((a, b) => b.count - a.count).slice(0, 10),
    trend,
    recentRows: sorted.slice(-25).reverse(),
  };
}

export async function loadVeriloopMetrics(options: {
  repoPath?: string;
  filePath?: string;
  stateDir?: string;
  allWorkspaces?: boolean;
}): Promise<VeriloopMetricsSummary> {
  const files = await discoverDecisionFiles(options);
  const allRows: DecisionLogRow[] = [];
  for (const f of files) {
    const rows = await readDecisionRows(f, 5000);
    allRows.push(...rows);
  }
  return computeMetrics(allRows, files);
}

export function formatMetricsTerminal(summary: VeriloopMetricsSummary): string {
  const lines: string[] = [];
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

  lines.push(`veriloop metrics (${summary.sources.length} log file(s), ${summary.totalRows} row(s))`);
  if (summary.verifyRuns === 0 && summary.totalRows === 0) {
    lines.push("  No decisions.tsv rows found yet. Run `veriloop verify` or `veriloop fleet` first.");
    return lines.join("\n");
  }

  lines.push(
    `  Verify runs:     ${summary.verifyRuns} (${summary.passedRuns} PASS / ${summary.failedRuns} FAIL${summary.blockedDoctorRuns ? `, ${summary.blockedDoctorRuns} DOCTOR` : ""}) | pass rate=${pct(summary.overallPassRate)}`,
  );
  lines.push(
    `  First-pass rate: ${pct(summary.firstPassRate)} (${summary.firstPassPasses}/${summary.firstPassAttempts} commit-tier checks passed on attempt 1)`,
  );
  lines.push(
    `  Stop-gate catches: ${summary.stopGateBlocks} blocked (cap reached: ${summary.stopGateCapReached}) | Loop turns: ${summary.loopAgentInvocations} | Escalations: ${summary.escalations} | Avg verify: ${(summary.avgVerifyDurationMs / 1000).toFixed(2)}s`,
  );

  if (summary.trend.length > 0) {
    const spark = summary.trend
      .slice(-30)
      .map((p) => (p.passed ? "P" : "F"))
      .join("");
    lines.push(`  Recent trend:    [${spark}] (P=PASS, F=FAIL, oldest -> newest)`);
  }

  if (summary.byWorktree.length > 0) {
    lines.push("");
    lines.push("  Worktrees:");
    for (const w of summary.byWorktree.slice(0, 12)) {
      lines.push(
        `    ${w.label.padEnd(22)} ${w.branch.slice(0, 24).padEnd(25)} ${pct(w.passRate).padStart(6)} (${w.passed}P/${w.failed}F, blocks=${w.stopBlocks}) last=${w.lastVerdict}`,
      );
    }
  }

  if (summary.topFailures.length > 0) {
    lines.push("");
    lines.push("  Top recurring failures:");
    for (const f of summary.topFailures.slice(0, 6)) {
      lines.push(`    (x${f.count}) ${f.pattern}`);
    }
  }

  return lines.join("\n");
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderTrendSvg(points: TrendPoint[]): string {
  const width = 680;
  const height = 160;
  const pad = 26;
  if (points.length === 0) {
    return `<div class="empty">Run <code>veriloop verify</code> or <code>veriloop fleet</code> to populate trend data.</div>`;
  }

  const slice = points.slice(-40);
  const stepX = slice.length > 1 ? (width - pad * 2) / (slice.length - 1) : 0;
  const coords = slice.map((p, i) => {
    const x = +(pad + i * stepX).toFixed(1);
    const y = +(height - pad - p.rollingPassRate * (height - pad * 2)).toFixed(1);
    return { x, y, p };
  });

  const polyline = coords.map((c) => `${c.x},${c.y}`).join(" ");
  const dots = coords
    .map(
      (c) =>
        `<circle cx="${c.x}" cy="${c.y}" r="4" fill="${c.p.passed ? "#10b981" : "#ef4444"}"><title>#${c.p.index} ${escapeHtml(c.p.worktree)} ${escapeHtml(c.p.verdict)} (rolling ${(c.p.rollingPassRate * 100).toFixed(0)}%)</title></circle>`,
    )
    .join("");

  return `<svg viewBox="0 0 ${width} ${height}" class="chart" role="img" aria-label="Rolling pass rate trend">
    <line x1="${pad}" y1="${pad}" x2="${width - pad}" y2="${pad}" stroke="currentColor" stroke-opacity="0.12" stroke-dasharray="4 4"/>
    <line x1="${pad}" y1="${height / 2}" x2="${width - pad}" y2="${height / 2}" stroke="currentColor" stroke-opacity="0.12" stroke-dasharray="4 4"/>
    <line x1="${pad}" y1="${height - pad}" x2="${width - pad}" y2="${height - pad}" stroke="currentColor" stroke-opacity="0.2"/>
    <text x="4" y="${pad + 4}" font-size="10" fill="currentColor" opacity="0.55">100%</text>
    <text x="8" y="${height / 2 + 4}" font-size="10" fill="currentColor" opacity="0.55">50%</text>
    <text x="12" y="${height - pad + 4}" font-size="10" fill="currentColor" opacity="0.55">0%</text>
    <polyline fill="none" stroke="#2563eb" stroke-width="2.2" points="${polyline}" />
    ${dots}
  </svg>`;
}

export function renderMetricsHtmlReport(summary: VeriloopMetricsSummary): string {
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const generatedAt = new Date().toISOString();

  const wtRows = summary.byWorktree
    .map(
      (w) => `<tr>
        <td><code>${escapeHtml(w.label)}</code></td>
        <td>${escapeHtml(w.branch)}</td>
        <td>${w.verifyRuns}</td>
        <td><span class="pill ${w.passRate >= 0.8 ? "ok" : "warn"}">${pct(w.passRate)}</span></td>
        <td>${w.passed} / ${w.failed}</td>
        <td>${w.stopBlocks}</td>
        <td><span class="pill ${w.lastVerdict === "PASS" ? "ok" : "bad"}">${escapeHtml(w.lastVerdict)}</span></td>
      </tr>`,
    )
    .join("");

  const failRows = summary.topFailures
    .map(
      (f) => `<tr>
        <td><strong>x${f.count}</strong></td>
        <td><code>${escapeHtml(f.pattern)}</code></td>
        <td>${escapeHtml(f.lastSeen.slice(0, 19).replace("T", " "))}</td>
      </tr>`,
    )
    .join("");

  const recentRows = summary.recentRows
    .map(
      (r) => `<tr>
        <td>${escapeHtml(r.timestamp.slice(0, 19).replace("T", " "))}</td>
        <td><code>${escapeHtml(r.action)}</code></td>
        <td><span class="pill ${r.verdict === "PASS" ? "ok" : r.verdict === "BLOCKED" || r.verdict === "NEEDS_HUMAN_INPUT" ? "warn" : "bad"}">${escapeHtml(r.verdict)}</span></td>
        <td>${escapeHtml(basename(r.worktree || ""))} (${escapeHtml(r.branch)})</td>
        <td>${r.passed}P / ${r.failed}F</td>
        <td>${(r.durationMs / 1000).toFixed(2)}s</td>
        <td>${escapeHtml(r.note.slice(0, 100))}</td>
      </tr>`,
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>veriloop report</title>
<style>
  :root { color-scheme: light dark; --bg: #ffffff; --fg: #111827; --muted: #6b7280; --card: #f8fafc; --border: #e5e7eb; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #0b0f17; --fg: #f3f4f6; --muted: #9ca3af; --card: #111827; --border: #1f2937; }
  }
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: var(--bg); color: var(--fg); margin: 0; padding: 28px; line-height: 1.5; }
  .wrap { max-width: 1040px; margin: 0 auto; }
  header { display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 8px; margin-bottom: 20px; border-bottom: 1px solid var(--border); padding-bottom: 12px; }
  h1 { font-size: 20px; margin: 0; }
  .meta { font-size: 12px; color: var(--muted); }
  .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 20px; }
  @media (max-width: 720px) { .kpis { grid-template-columns: repeat(2, 1fr); } }
  .kpi { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
  .kpi-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
  .kpi-val { font-size: 24px; font-weight: 700; margin-top: 4px; }
  .kpi-sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 16px; margin-bottom: 18px; }
  .card h2 { font-size: 14px; margin: 0 0 12px 0; }
  .chart { width: 100%; height: auto; display: block; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
  th { font-size: 11px; text-transform: uppercase; color: var(--muted); }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }
  .pill.ok { background: rgba(16,185,129,0.16); color: #10b981; }
  .pill.warn { background: rgba(245,158,11,0.16); color: #d97706; }
  .pill.bad { background: rgba(239,68,68,0.16); color: #ef4444; }
  .empty { color: var(--muted); font-size: 13px; padding: 12px 0; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>veriloop metrics report</h1>
    <div class="meta">Generated ${escapeHtml(generatedAt)} | Sources: ${summary.sources.length} decisions.tsv file(s)</div>
  </header>

  <section class="kpis">
    <div class="kpi">
      <div class="kpi-label">First-Pass Rate</div>
      <div class="kpi-val">${pct(summary.firstPassRate)}</div>
      <div class="kpi-sub">${summary.firstPassPasses} / ${summary.firstPassAttempts} commit-tiers on try 1</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">Overall Pass Rate</div>
      <div class="kpi-val">${pct(summary.overallPassRate)}</div>
      <div class="kpi-sub">${summary.passedRuns} PASS / ${summary.failedRuns} FAIL (${summary.verifyRuns} runs)</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">Stop-Gate Catches</div>
      <div class="kpi-val">${summary.stopGateBlocks}</div>
      <div class="kpi-sub">Cap: ${summary.stopGateCapReached} | Loop: ${summary.loopAgentInvocations} | Escalations: ${summary.escalations}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">Avg Verify Time</div>
      <div class="kpi-val">${(summary.avgVerifyDurationMs / 1000).toFixed(2)}s</div>
      <div class="kpi-sub">Total audit rows: ${summary.totalRows}</div>
    </div>
  </section>

  <section class="card">
    <h2>Rolling Pass-Rate Trend (Last 40 Verify/Fleet Runs)</h2>
    ${renderTrendSvg(summary.trend)}
  </section>

  <section class="card">
    <h2>Worktree Fleet Breakdown</h2>
    ${
      wtRows
        ? `<table><thead><tr><th>Worktree</th><th>Branch</th><th>Runs</th><th>Pass Rate</th><th>P / F</th><th>Stop Blocks</th><th>Latest</th></tr></thead><tbody>${wtRows}</tbody></table>`
        : `<div class="empty">No worktree verification runs recorded yet.</div>`
    }
  </section>

  <section class="card">
    <h2>Top Recurring Failures</h2>
    ${
      failRows
        ? `<table><thead><tr><th>Hits</th><th>Failure Note</th><th>Last Seen (UTC)</th></tr></thead><tbody>${failRows}</tbody></table>`
        : `<div class="empty">No recurring failures recorded.</div>`
    }
  </section>

  <section class="card">
    <h2>Recent Decisions Log</h2>
    ${
      recentRows
        ? `<table><thead><tr><th>Timestamp (UTC)</th><th>Action</th><th>Verdict</th><th>Worktree</th><th>Checks</th><th>Duration</th><th>Note</th></tr></thead><tbody>${recentRows}</tbody></table>`
        : `<div class="empty">No decision rows recorded yet.</div>`
    }
  </section>
</div>
</body>
</html>
`;
}
