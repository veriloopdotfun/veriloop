import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const DECISIONS_TSV_HEADER = [
  "timestamp",
  "run_id",
  "worktree",
  "branch",
  "commit",
  "action",
  "tier",
  "verdict",
  "passed",
  "failed",
  "duration_ms",
  "evidence_path",
  "note",
].join("\t");

export interface DecisionLogRow {
  timestamp: string;
  runId: string;
  worktree: string;
  branch: string;
  commit: string;
  action: "verify" | "doctor" | "fleet" | "stop-gate" | "prove" | "setup" | "loop" | "escalate" | "visual";
  tier: string;
  verdict: string;
  passed: number;
  failed: number;
  durationMs: number;
  evidencePath: string;
  note: string;
}

function sanitizeCell(value: string | number): string {
  return String(value).replace(/[\t\r\n]+/g, " ").trim();
}

export async function appendDecisionRow(
  tsvPath: string,
  row: DecisionLogRow,
): Promise<void> {
  await mkdir(dirname(tsvPath), { recursive: true });
  if (!existsSync(tsvPath)) {
    await writeFile(tsvPath, `${DECISIONS_TSV_HEADER}\n`, "utf8");
  }
  const line = [
    row.timestamp,
    row.runId,
    row.worktree,
    row.branch,
    row.commit.slice(0, 12),
    row.action,
    row.tier,
    row.verdict,
    row.passed,
    row.failed,
    Math.round(row.durationMs),
    row.evidencePath,
    row.note,
  ]
    .map(sanitizeCell)
    .join("\t");

  await appendFile(tsvPath, `${line}\n`, "utf8");
}

export async function readDecisionRows(
  tsvPath: string,
  limit = 50,
): Promise<DecisionLogRow[]> {
  if (!existsSync(tsvPath)) return [];
  const raw = await readFile(tsvPath, "utf8");
  const lines = raw
    .split("\n")
    .map((l) => l.trimEnd())
    .filter(Boolean);
  if (lines.length <= 1) return [];
  const dataLines = lines.slice(1).slice(-limit);
  return dataLines.map((line) => {
    const cols = line.split("\t");
    return {
      timestamp: cols[0] ?? "",
      runId: cols[1] ?? "",
      worktree: cols[2] ?? "",
      branch: cols[3] ?? "",
      commit: cols[4] ?? "",
      action: (cols[5] as DecisionLogRow["action"]) || "verify",
      tier: cols[6] ?? "",
      verdict: cols[7] ?? "",
      passed: Number(cols[8] ?? 0),
      failed: Number(cols[9] ?? 0),
      durationMs: Number(cols[10] ?? 0),
      evidencePath: cols[11] ?? "",
      note: cols[12] ?? "",
    };
  });
}
