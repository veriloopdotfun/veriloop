/**
 * Orca-inspired Polling + Inquiry (`轮询 + 问询`) supervisor (`veriloop watch`).
 *
 * Continuously polls one repo or an entire multi-worktree fleet, tracks git diff
 * progress across cycles, uses a fast System-1 DecisionProvider (TypeSafe Jev,
 * agent, Ollama, or local BM25) to triage failures between:
 *   - `wait_in_progress` (another agent just edited files; do not interrupt)
 *   - `auto_repair`      (mechanical failure; invoke Codex/Claude bounded repair)
 *   - `ask_human`        (ambiguous product UX, missing creds, or stalled worktree)
 *
 * When `ask_human` triggers:
 *   - Interactive TTY: prompts the human with choices + optional free-text guidance,
 *     then feeds human guidance straight into `--driver codex` (or configured driver).
 *   - Headless / CI / Orca: writes `pending-inquiry.json`, logs to `decisions.tsv`,
 *     optionally triggers `--on-escalate <cmd>`, and exits with code 2 (`NEEDS_HUMAN_INPUT`).
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { basename, join, resolve } from "node:path";
import { runAgentPrompt, type AgentDriverName } from "../agents/drivers.js";
import {
  createDecisionProvider,
  type DecisionProvider,
  type DecisionProviderConfig,
} from "../decision/index.js";
import { runFleet } from "../fleet/runner.js";
import { appendDecisionRow } from "./decisions-log.js";
import { buildRepairPrompt } from "./loop.js";
import { runShellCommand, runVerification, type VerificationReceipt } from "./runner.js";
import type { CheckTier, VerifierConfig } from "./schema.js";
import { resolveStateDir } from "./state.js";

export type WatchTriageAction = "auto_repair" | "ask_human" | "wait_in_progress";

export interface WatchInquiry {
  id: string;
  timestamp: string;
  cycle: number;
  worktree: string;
  branch: string;
  verdict: VerificationReceipt["verdict"];
  triageAction: WatchTriageAction;
  triageProvider: string;
  triageConfidence: number;
  triageReason: string;
  failingSummary: string;
  evidencePath: string;
  question: string;
  options: string[];
}

export interface HumanInquiryResponse {
  action: "auto_repair" | "guide_agent" | "snooze" | "quit";
  guidance?: string;
}

export type HumanPromptFn = (inquiry: WatchInquiry) => Promise<HumanInquiryResponse>;

export interface WatchCycleRecord {
  cycle: number;
  timestamp: string;
  passedWorktrees: number;
  failedWorktrees: number;
  blockedWorktrees: number;
  repairsTriggered: number;
  inquiriesRaised: number;
}

export interface WatchOptions {
  repoPath: string;
  config: VerifierConfig;
  isExternalConfig?: boolean;
  readOnlyRepo?: boolean;
  stateDir?: string;
  fleet?: boolean;
  paths?: string[];
  tier?: CheckTier | "all";
  concurrency?: number;
  checkConcurrency?: number;
  /** Seconds between polling cycles (default 30). */
  intervalSec?: number;
  /** Maximum polling cycles (0 = run until all pass or Ctrl+C; default 5). */
  maxCycles?: number;
  /** Consecutive failing cycles with unchanged diff before forcing human escalation (default 2). */
  stallCycles?: number;
  /** Allow automatic Codex/Claude repair when triage decides `auto_repair`. */
  autoRepair?: boolean;
  /** Max automatic repair attempts per worktree before escalating to human (default 2). */
  maxRepairs?: number;
  /** Coding agent driver for repairs / guided fixes (default `codex` if specified, else `auto`). */
  driver?: AgentDriverName;
  agentCmd?: string;
  /** Decision provider config for fast System-1 triage (e.g. `jev`, `agent`, `ollama`, `local`). */
  providerConfig?: DecisionProviderConfig;
  provider?: DecisionProvider;
  /** When true, never prompt stdin; write pending-inquiry.json and return NEEDS_HUMAN_INPUT. */
  nonInteractive?: boolean;
  /** Optional shell command receiving inquiry JSON on stdin when escalating. */
  onEscalateCmd?: string;
  /** Injectable human prompt handler for tests or UI wrappers. */
  promptHuman?: HumanPromptFn;
  /** Injectable sleep function for deterministic tests. */
  sleepFn?: (ms: number) => Promise<void>;
  /** Injectable agent repair runner for deterministic tests. */
  repairRunner?: (opts: { repoPath: string; prompt: string }) => Promise<{ ok: boolean; summary: string; durationMs: number }>;
}

export interface WatchResult {
  status: "ALL_PASSED" | "NEEDS_HUMAN_INPUT" | "MAX_CYCLES_REACHED" | "STOPPED_BY_USER";
  cycles: WatchCycleRecord[];
  inquiries: WatchInquiry[];
  pendingInquiryPath?: string;
  durationMs: number;
}

interface WorktreeTracker {
  lastFingerprint: string | null;
  consecutiveFails: number;
  repairAttempts: number;
  snoozed: boolean;
}

async function readTail(filePath: string, maxChars = 1200): Promise<string> {
  try {
    const text = (await readFile(filePath, "utf8")).trim();
    return text.length > maxChars ? `...\n${text.slice(-maxChars)}` : text;
  } catch {
    return "";
  }
}

async function summarizeFailure(receipt: VerificationReceipt): Promise<string> {
  if (receipt.verdict === "BLOCKED_DOCTOR") {
    const failed = receipt.doctor.items.filter((i) => !i.ok);
    return `BLOCKED_DOCTOR: ${failed.map((f) => `${f.id} (${f.detail}${f.fixHint ? ` - ${f.fixHint}` : ""})`).join("; ")}`;
  }
  const failed = receipt.checks.filter((c) => !c.passed);
  const parts: string[] = [];
  for (const c of failed.slice(0, 4)) {
    const err = await readTail(c.stderrPath, 600);
    const out = err ? "" : await readTail(c.stdoutPath, 400);
    parts.push(`[${c.id}] ${c.summary}${err || out ? ` :: ${(err || out).replace(/\s+/g, " ").slice(0, 260)}` : ""}`);
  }
  return parts.join(" | ") || receipt.verdict;
}

async function triageFailure(options: {
  provider: DecisionProvider;
  receipt: VerificationReceipt;
  failingSummary: string;
  tracker: WorktreeTracker;
  diffChangedThisCycle: boolean;
  stallCycles: number;
  maxRepairs: number;
  autoRepairEnabled: boolean;
}): Promise<{ action: WatchTriageAction; confidence: number; provider: string; reason: string }> {
  const { receipt, tracker } = options;

  // Hard guardrails before asking the Decision Model
  if (receipt.verdict === "BLOCKED_DOCTOR") {
    return {
      action: "ask_human",
      confidence: 0.99,
      provider: "guardrail",
      reason: "Environment preflight (doctor) failed; needs setup or credentials.",
    };
  }
  if (tracker.repairAttempts >= options.maxRepairs) {
    return {
      action: "ask_human",
      confidence: 0.99,
      provider: "guardrail",
      reason: `Reached maxRepairs=${options.maxRepairs} without passing; escalating to human.`,
    };
  }
  if (tracker.consecutiveFails >= options.stallCycles && !options.diffChangedThisCycle) {
    return {
      action: "ask_human",
      confidence: 0.95,
      provider: "guardrail",
      reason: `Stalled for ${tracker.consecutiveFails} consecutive cycle(s) with no diff change.`,
    };
  }

  const stateText = [
    `Worktree: ${basename(receipt.worktree)} (branch=${receipt.branch})`,
    `Verdict: ${receipt.verdict}, consecutiveFails=${tracker.consecutiveFails}, diffChanged=${options.diffChangedThisCycle}, priorRepairs=${tracker.repairAttempts}`,
    `Failure detail: ${options.failingSummary.slice(0, 1200)}`,
  ].join("\n");

  const decision = await options.provider.choice(
    stateText,
    [
      {
        id: "auto_repair",
        label: "auto_repair",
        description:
          "Clear mechanical lint, typecheck, unit-test, or UI component rule violation that a coding agent can fix automatically from stderr.",
      },
      {
        id: "ask_human",
        label: "ask_human",
        description:
          "Ambiguous product/UX decision, missing secret or credential, unclear icon/copy requirement, or stuck failure requiring human direction.",
      },
      {
        id: "wait_in_progress",
        label: "wait_in_progress",
        description:
          "Another agent is actively modifying this worktree right now (diff just changed) and should finish before interrupting.",
      },
    ],
    {
      threshold: 0.45,
      systemHint:
        "Triage a failing coding-agent worktree check: pick auto_repair for mechanical fixable errors, ask_human for ambiguous/blocked/stalled issues, or wait_in_progress if actively changing.",
    },
  );

  let action: WatchTriageAction =
    decision.chosenId === "auto_repair" ||
    decision.chosenId === "ask_human" ||
    decision.chosenId === "wait_in_progress"
      ? decision.chosenId
      : "ask_human";

  let reason = decision.reason ?? `triaged as ${action}`;
  if (action === "auto_repair" && !options.autoRepairEnabled) {
    action = "ask_human";
    reason = `${reason}; paused for human approval (--auto-repair not enabled)`;
  }

  return {
    action,
    confidence: decision.confidence,
    provider: decision.provider,
    reason,
  };
}

async function defaultTerminalPrompt(inquiry: WatchInquiry): Promise<HumanInquiryResponse> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("");
    console.log(`=== [veriloop inquiry] ${basename(inquiry.worktree)} (${inquiry.branch}) ===`);
    console.log(`  Status:   ${inquiry.verdict} (${inquiry.triageReason})`);
    console.log(`  Detail:   ${inquiry.failingSummary.slice(0, 260)}`);
    console.log(`  Evidence: ${inquiry.evidencePath}`);
    console.log(`  Question: ${inquiry.question}`);
    inquiry.options.forEach((opt, i) => console.log(`    [${i + 1}] ${opt}`));
    const pick = (await rl.question("Choose [1-4] (default 1): ")).trim();
    if (pick === "2") {
      const guidance = (await rl.question("Enter guidance for the coding agent: ")).trim();
      return { action: "guide_agent", guidance };
    }
    if (pick === "3") return { action: "snooze" };
    if (pick === "4") return { action: "quit" };
    return { action: "auto_repair" };
  } finally {
    rl.close();
  }
}

export async function runWatch(options: WatchOptions): Promise<WatchResult> {
  const started = Date.now();
  const absRepo = resolve(options.repoPath);
  const tier = options.tier ?? "static";
  const intervalMs = Math.max(0, (options.intervalSec ?? 30) * 1000);
  const maxCycles = options.maxCycles ?? 5;
  const stallCycles = Math.max(1, options.stallCycles ?? 2);
  const maxRepairs = Math.max(0, options.maxRepairs ?? 2);
  const driver = options.driver ?? "auto";
  const provider =
    options.provider ??
    createDecisionProvider({
      fallbackToLocal: true,
      ...(options.providerConfig ?? {}),
    });

  const sleep =
    options.sleepFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const stateRoot = resolveStateDir(absRepo, {
    stateDir: options.stateDir,
    isExternalConfig: options.isExternalConfig,
    readOnlyRepo: options.readOnlyRepo || Boolean(options.fleet),
  });
  const pendingInquiryPath = join(stateRoot, "pending-inquiry.json");
  const decisionsPath = join(stateRoot, "decisions.tsv");

  const invokeRepair =
    options.repairRunner ??
    (async ({ repoPath, prompt }) => {
      const res = await runAgentPrompt(prompt, {
        driver,
        agentCmd: options.agentCmd,
        cwd: repoPath,
        timeoutMs: 300_000,
        write: true,
      });
      const line = (res.ok ? res.output : res.stderr || res.output)
        .split("\n")
        .map((l) => l.trim())
        .find(Boolean);
      return {
        ok: res.ok,
        summary: (line ?? `${res.driver} ${res.ok ? "ok" : "failed"}`).slice(0, 240),
        durationMs: res.durationMs,
      };
    });

  const trackers = new Map<string, WorktreeTracker>();
  const cycles: WatchCycleRecord[] = [];
  const inquiries: WatchInquiry[] = [];

  let cycle = 0;
  while (maxCycles === 0 || cycle < maxCycles) {
    cycle += 1;
    const cycleTs = new Date().toISOString();

    let receipts: VerificationReceipt[];
    if (options.fleet) {
      const fleetReport = await runFleet({
        repoPath: options.paths ? undefined : absRepo,
        paths: options.paths,
        config: options.config,
        isExternalConfig: options.isExternalConfig,
        tier,
        concurrency: options.concurrency ?? 3,
        checkConcurrency: options.checkConcurrency ?? 4,
        stateDir: options.stateDir,
      });
      receipts = fleetReport.worktrees;
    } else {
      const receipt = await runVerification({
        repoPath: absRepo,
        config: options.config,
        isExternalConfig: options.isExternalConfig,
        readOnlyRepo: options.readOnlyRepo,
        stateDir: options.stateDir,
        tier,
        concurrency: options.checkConcurrency ?? 4,
      });
      receipts = [receipt];
    }

    let passedCount = 0;
    let failedCount = 0;
    let blockedCount = 0;
    let repairsTriggered = 0;
    let inquiriesRaised = 0;
    let needStopStatus: WatchResult["status"] | null = null;

    for (const receipt of receipts) {
      let tracker = trackers.get(receipt.worktree);
      if (!tracker) {
        tracker = { lastFingerprint: null, consecutiveFails: 0, repairAttempts: 0, snoozed: false };
        trackers.set(receipt.worktree, tracker);
      }

      const diffChanged =
        tracker.lastFingerprint !== null && tracker.lastFingerprint !== receipt.fingerprint;
      tracker.lastFingerprint = receipt.fingerprint;

      if (receipt.verdict === "PASS") {
        passedCount += 1;
        tracker.consecutiveFails = 0;
        tracker.repairAttempts = 0;
        continue;
      }

      if (receipt.verdict === "BLOCKED_DOCTOR") blockedCount += 1;
      else failedCount += 1;

      if (tracker.snoozed) continue;

      tracker.consecutiveFails = diffChanged ? 1 : tracker.consecutiveFails + 1;

      const failingSummary = await summarizeFailure(receipt);
      const triage = await triageFailure({
        provider,
        receipt,
        failingSummary,
        tracker,
        diffChangedThisCycle: diffChanged,
        stallCycles,
        maxRepairs,
        autoRepairEnabled: Boolean(options.autoRepair),
      });

      if (triage.action === "wait_in_progress") {
        continue;
      }

      if (triage.action === "auto_repair") {
        tracker.repairAttempts += 1;
        repairsTriggered += 1;
        const repairPrompt = await buildRepairPrompt({
          task: `Resolve failing ${tier} verification checks in ${basename(receipt.worktree)} without weakening any verifier check.`,
          iteration: tracker.repairAttempts,
          maxIterations: Math.max(1, maxRepairs),
          receipt,
        });
        const out = await invokeRepair({ repoPath: receipt.worktree, prompt: repairPrompt });
        await appendDecisionRow(decisionsPath, {
          timestamp: new Date().toISOString(),
          runId: `watch-c${cycle}-${receipt.runId}`,
          worktree: receipt.worktree,
          branch: receipt.branch,
          commit: receipt.commit,
          action: "loop",
          tier,
          verdict: out.ok ? "WATCH_AUTO_REPAIR" : "WATCH_REPAIR_ERROR",
          passed: receipt.passedCount,
          failed: receipt.failedCount,
          durationMs: out.durationMs,
          evidencePath: receipt.artifactDir,
          note: `triage=${triage.provider}(${Math.round(triage.confidence * 100)}%) ${out.summary.slice(0, 100)}`,
        });
        continue;
      }

      // Escalate / Inquiry (`问询`)
      inquiriesRaised += 1;
      const inquiry: WatchInquiry = {
        id: `inq-${cycle}-${basename(receipt.worktree)}`,
        timestamp: new Date().toISOString(),
        cycle,
        worktree: receipt.worktree,
        branch: receipt.branch,
        verdict: receipt.verdict,
        triageAction: triage.action,
        triageProvider: triage.provider,
        triageConfidence: triage.confidence,
        triageReason: triage.reason,
        failingSummary,
        evidencePath: receipt.artifactDir,
        question: `Worktree "${basename(receipt.worktree)}" (${receipt.branch}) is ${receipt.verdict}. Should veriloop repair with ${driver}, apply your guidance, or snooze?`,
        options: [
          `Auto-repair with ${driver}`,
          `Provide guidance to ${driver} and retry`,
          "Snooze this worktree",
          "Stop watching",
        ],
      };
      inquiries.push(inquiry);

      await mkdir(stateRoot, { recursive: true });
      await writeFile(
        pendingInquiryPath,
        JSON.stringify(
          {
            ...inquiry,
            pendingCount: inquiries.length,
            allInquiries: inquiries,
          },
          null,
          2,
        ),
        "utf8",
      );
      await appendDecisionRow(decisionsPath, {
        timestamp: inquiry.timestamp,
        runId: inquiry.id,
        worktree: receipt.worktree,
        branch: receipt.branch,
        commit: receipt.commit,
        action: "escalate",
        tier,
        verdict: "NEEDS_HUMAN_INPUT",
        passed: receipt.passedCount,
        failed: receipt.failedCount,
        durationMs: 0,
        evidencePath: receipt.artifactDir,
        note: `${triage.provider}(${Math.round(triage.confidence * 100)}%) ${triage.reason.slice(0, 120)}`,
      });

      if (options.onEscalateCmd) {
        const escaped = JSON.stringify(inquiry).replace(/'/g, "'\\''");
        await runShellCommand(`printf '%s' '${escaped}' | ${options.onEscalateCmd}`, {
          cwd: receipt.worktree,
          env: process.env,
          timeoutMs: 15_000,
        });
      }

      const canAskInteractive =
        !options.nonInteractive && (Boolean(options.promptHuman) || Boolean(process.stdin.isTTY));

      if (!canAskInteractive) {
        needStopStatus = "NEEDS_HUMAN_INPUT";
        continue;
      }

      const answer = await (options.promptHuman ?? defaultTerminalPrompt)(inquiry);
      if (answer.action === "quit") {
        needStopStatus = "STOPPED_BY_USER";
        break;
      }
      if (answer.action === "snooze") {
        tracker.snoozed = true;
        continue;
      }

      // Apply human-authorized repair (with or without explicit guidance)
      tracker.repairAttempts += 1;
      repairsTriggered += 1;
      const basePrompt = await buildRepairPrompt({
        task: answer.guidance
          ? `Apply this human guidance and make all ${tier} checks pass: ${answer.guidance}`
          : `Resolve all failing ${tier} checks without weakening any check.`,
        iteration: tracker.repairAttempts,
        maxIterations: Math.max(1, maxRepairs + 1),
        receipt,
      });
      const out = await invokeRepair({ repoPath: receipt.worktree, prompt: basePrompt });
      await appendDecisionRow(decisionsPath, {
        timestamp: new Date().toISOString(),
        runId: `watch-guided-${cycle}`,
        worktree: receipt.worktree,
        branch: receipt.branch,
        commit: receipt.commit,
        action: "loop",
        tier,
        verdict: out.ok ? "WATCH_GUIDED_REPAIR" : "WATCH_REPAIR_ERROR",
        passed: receipt.passedCount,
        failed: receipt.failedCount,
        durationMs: out.durationMs,
        evidencePath: receipt.artifactDir,
        note: `human-guided: ${(answer.guidance ?? "auto-repair").slice(0, 100)}`,
      });
    }

    cycles.push({
      cycle,
      timestamp: cycleTs,
      passedWorktrees: passedCount,
      failedWorktrees: failedCount,
      blockedWorktrees: blockedCount,
      repairsTriggered,
      inquiriesRaised,
    });

    if (needStopStatus) {
      return {
        status: needStopStatus,
        cycles,
        inquiries,
        pendingInquiryPath: inquiries.length > 0 ? pendingInquiryPath : undefined,
        durationMs: Date.now() - started,
      };
    }

    const activeUnpassed = receipts.filter((r) => r.verdict !== "PASS" && !trackers.get(r.worktree)?.snoozed);
    if (activeUnpassed.length === 0) {
      return {
        status: "ALL_PASSED",
        cycles,
        inquiries,
        pendingInquiryPath: inquiries.length > 0 ? pendingInquiryPath : undefined,
        durationMs: Date.now() - started,
      };
    }

    if (maxCycles === 0 || cycle < maxCycles) {
      if (intervalMs > 0) await sleep(intervalMs);
    }
  }

  return {
    status: "MAX_CYCLES_REACHED",
    cycles,
    inquiries,
    pendingInquiryPath: inquiries.length > 0 ? pendingInquiryPath : undefined,
    durationMs: Date.now() - started,
  };
}
