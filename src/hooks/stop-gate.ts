import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { appendDecisionRow } from "../verifier/decisions-log.js";
import { computeWorktreeFingerprint } from "../verifier/fingerprint.js";
import { readLastReceipt } from "../verifier/runner.js";
import { findLocalConfigPath, loadVerifierConfig } from "../verifier/schema.js";
import { resolveStateDir } from "../verifier/state.js";

export interface StopGateOptions {
  cwd: string;
  configPath?: string;
  stateDir?: string;
  readOnlyRepo?: boolean;
  maxBlocksOverride?: number;
}

interface StopGateState {
  fingerprint: string;
  blockCount: number;
  lastBlockedAt: string;
}

export interface StopGateResult {
  action: "approve" | "block";
  code:
    | "no_config"
    | "disabled"
    | "clean_tree"
    | "verified"
    | "cap_reached"
    | "unverified_no_receipt"
    | "unverified_stale_receipt"
    | "unverified_failed_receipt";
  blockCount: number;
  maxBlocks: number;
  /** Exact JSON object to print to stdout for Claude Code Stop hooks */
  hookJson: Record<string, unknown>;
}

/**
 * Lauren Tan's "Evidence Before Confidence" Stop Gate.
 *
 * Blocks an agent from declaring completion when the git working tree has
 * unverified code changes, UNTIL `.veriloop/last-receipt.json` holds a PASS
 * receipt matching the current diff fingerprint — capped at `maxBlocks`
 * (default 3) so agents can never infinite-loop.
 */
export async function runStopGateHook(
  options: StopGateOptions,
): Promise<StopGateResult> {
  const absCwd = resolve(options.cwd);
  const cfgPath = options.configPath ?? findLocalConfigPath(absCwd);
  if (!cfgPath) {
    return {
      action: "approve",
      code: "no_config",
      blockCount: 0,
      maxBlocks: options.maxBlocksOverride ?? 3,
      hookJson: {},
    };
  }

  const { config, isExternalConfig } = await loadVerifierConfig(absCwd, cfgPath);
  const maxBlocks = options.maxBlocksOverride ?? config.stopGate.maxBlocks;

  if (!config.stopGate.enabled) {
    return {
      action: "approve",
      code: "disabled",
      blockCount: 0,
      maxBlocks,
      hookJson: {},
    };
  }

  const fp = await computeWorktreeFingerprint(absCwd, config.stopGate.ignorePatterns);
  if (!fp.isGitRepo || !fp.hasCodeChanges) {
    return {
      action: "approve",
      code: "clean_tree",
      blockCount: 0,
      maxBlocks,
      hookJson: {},
    };
  }

  const stateDir = resolveStateDir(absCwd, {
    stateDir: options.stateDir,
    isExternalConfig,
    readOnlyRepo: options.readOnlyRepo,
  });
  const statePath = join(stateDir, "stop-gate-state.json");
  const decisionsPath = join(stateDir, "decisions.tsv");

  const receipt = await readLastReceipt(stateDir);
  if (receipt && receipt.verdict === "PASS" && receipt.fingerprint === fp.fingerprint) {
    await saveState(statePath, {
      fingerprint: fp.fingerprint,
      blockCount: 0,
      lastBlockedAt: "",
    });
    return {
      action: "approve",
      code: "verified",
      blockCount: 0,
      maxBlocks,
      hookJson: {},
    };
  }

  const prev = await loadState(statePath);
  const currentBlocks = prev && prev.fingerprint === fp.fingerprint ? prev.blockCount : 0;

  if (currentBlocks >= maxBlocks) {
    await appendDecisionRow(decisionsPath, {
      timestamp: new Date().toISOString(),
      runId: `stop-gate-${fp.fingerprint.slice(0, 8)}`,
      worktree: absCwd,
      branch: fp.branch,
      commit: fp.head,
      action: "stop-gate",
      tier: config.stopGate.tiers.join(","),
      verdict: "STOP_GATE_CAP_REACHED",
      passed: 0,
      failed: fp.codeDirtyFiles.length,
      durationMs: 0,
      evidencePath: receipt?.artifactDir ?? stateDir,
      note: `Reached maxBlocks=${maxBlocks}; allowing stop to prevent infinite loop`,
    });
    return {
      action: "approve",
      code: "cap_reached",
      blockCount: currentBlocks,
      maxBlocks,
      hookJson: {},
    };
  }

  const nextBlockCount = currentBlocks + 1;
  await saveState(statePath, {
    fingerprint: fp.fingerprint,
    blockCount: nextBlockCount,
    lastBlockedAt: new Date().toISOString(),
  });

  const suggestedTier = config.stopGate.tiers[0] ?? "static";
  const verifyCmd = options.configPath
    ? `veriloop verify --config ${options.configPath} --tier ${suggestedTier}`
    : `veriloop verify --tier ${suggestedTier}`;

  let code: StopGateResult["code"];
  let detail: string;

  if (!receipt) {
    code = "unverified_no_receipt";
    detail = `No verification receipt found for ${fp.codeDirtyFiles.length} modified file(s) (${fp.codeDirtyFiles.slice(0, 5).join(", ")}).`;
  } else if (receipt.fingerprint !== fp.fingerprint) {
    code = "unverified_stale_receipt";
    detail = `Last receipt (${receipt.runId}, verdict=${receipt.verdict}) does not match current working-tree diff (${fp.codeDirtyFiles.length} dirty file(s)).`;
  } else {
    code = "unverified_failed_receipt";
    const failing = receipt.checks
      .filter((c) => !c.passed)
      .map((c) => `${c.id} (${c.summary})`)
      .join("; ");
    const docFailing = receipt.doctor.items
      .filter((d) => !d.ok)
      .map((d) => `${d.id}: ${d.detail}${d.fixHint ? ` [${d.fixHint}]` : ""}`)
      .join("; ");
    detail =
      receipt.verdict === "BLOCKED_DOCTOR"
        ? `Last verification was BLOCKED_DOCTOR: ${docFailing}. Evidence: ${receipt.artifactDir}`
        : `Last verification FAILED (${failing || "check failure"}). Evidence: ${receipt.artifactDir}`;
  }

  const reason = [
    `[veriloop stop-gate ${nextBlockCount}/${maxBlocks}] Evidence Before Confidence: ${detail}`,
    `Run \`${verifyCmd}\` to capture a passing receipt for the current diff before stopping.`,
  ].join(" ");

  await appendDecisionRow(decisionsPath, {
    timestamp: new Date().toISOString(),
    runId: `stop-gate-${fp.fingerprint.slice(0, 8)}`,
    worktree: absCwd,
    branch: fp.branch,
    commit: fp.head,
    action: "stop-gate",
    tier: suggestedTier,
    verdict: "BLOCKED",
    passed: 0,
    failed: 1,
    durationMs: 0,
    evidencePath: receipt?.artifactDir ?? stateDir,
    note: `${code} (${nextBlockCount}/${maxBlocks})`,
  });

  return {
    action: "block",
    code,
    blockCount: nextBlockCount,
    maxBlocks,
    hookJson: {
      decision: "block",
      reason,
    },
  };
}

async function loadState(statePath: string): Promise<StopGateState | null> {
  if (!existsSync(statePath)) return null;
  try {
    return JSON.parse(await readFile(statePath, "utf8")) as StopGateState;
  } catch {
    return null;
  }
}

async function saveState(statePath: string, state: StopGateState): Promise<void> {
  await mkdir(resolve(statePath, ".."), { recursive: true });
  await writeFile(statePath, JSON.stringify(state, null, 2), "utf8");
}
