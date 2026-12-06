import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runAgentPrompt, type AgentDriverName } from "../agents/drivers.js";
import { appendDecisionRow } from "./decisions-log.js";
import { computeWorktreeFingerprint } from "./fingerprint.js";
import { buildIsolatedEnv } from "./ports.js";
import {
  generateRunId,
  runDoctor,
  runShellCommand,
  runVerification,
  type DoctorResult,
  type VerificationReceipt,
} from "./runner.js";
import type { CheckTier, VerifierConfig } from "./schema.js";
import { resolveStateDir } from "./state.js";

export interface SetupStepResult {
  id: string;
  name: string;
  command: string;
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  detail: string;
}

export interface SetupResult {
  ok: boolean;
  worktree: string;
  port: number;
  steps: SetupStepResult[];
  doctor: DoctorResult;
  durationMs: number;
  decisionsLogPath: string;
}

export async function runSetup(options: {
  repoPath: string;
  config: VerifierConfig;
  isExternalConfig?: boolean;
  readOnlyRepo?: boolean;
  stateDir?: string;
}): Promise<SetupResult> {
  const started = Date.now();
  const absRepo = resolve(options.repoPath);
  const stateDir = resolveStateDir(absRepo, {
    stateDir: options.stateDir,
    isExternalConfig: options.isExternalConfig,
    readOnlyRepo: options.readOnlyRepo,
  });
  const decisionsLogPath = join(stateDir, "decisions.tsv");
  const runId = generateRunId();

  const { env, allocation } = buildIsolatedEnv({
    worktreePath: absRepo,
    artifactDir: stateDir,
    portBase: options.config.portBase,
    portSpan: options.config.portSpan,
  });

  const steps: SetupStepResult[] = [];
  let allStepsOk = true;

  for (const step of options.config.setup) {
    const cwd = step.cwd ? resolve(absRepo, step.cwd) : absRepo;
    const res = await runShellCommand(step.command, {
      cwd,
      env,
      timeoutMs: step.timeoutMs,
    });
    const ok = !res.timedOut && res.exitCode === 0;
    const first =
      (ok ? res.stdout : res.stderr || res.stdout)
        .split("\n")
        .map((l) => l.trim())
        .find(Boolean) ?? (ok ? "ok" : `exited ${res.exitCode}`);
    steps.push({
      id: step.id,
      name: step.name ?? step.id,
      command: step.command,
      ok,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      durationMs: res.durationMs,
      detail: res.timedOut ? `timed out after ${step.timeoutMs}ms` : first.slice(0, 200),
    });
    if (!ok) {
      allStepsOk = false;
      break;
    }
  }

  const doctor = await runDoctor(absRepo, options.config, env);
  const ok = allStepsOk && doctor.ok;
  const fp = await computeWorktreeFingerprint(absRepo);
  const durationMs = Date.now() - started;

  await appendDecisionRow(decisionsLogPath, {
    timestamp: new Date().toISOString(),
    runId,
    worktree: absRepo,
    branch: fp.branch,
    commit: fp.head,
    action: "setup",
    tier: "setup",
    verdict: ok ? "PASS" : "FAIL",
    passed: steps.filter((s) => s.ok).length + doctor.items.filter((d) => d.ok).length,
    failed: steps.filter((s) => !s.ok).length + doctor.items.filter((d) => !d.ok).length,
    durationMs,
    evidencePath: stateDir,
    note: ok
      ? `setup(${steps.length}) + doctor(${doctor.items.length}) passed`
      : `setup failed or doctor blocked`,
  });

  return {
    ok,
    worktree: absRepo,
    port: allocation.port,
    steps,
    doctor,
    durationMs,
    decisionsLogPath,
  };
}

export interface LoopAgentContext {
  iteration: number;
  maxIterations: number;
  repoPath: string;
  prompt: string;
  receipt: VerificationReceipt;
}

export interface LoopAgentOutput {
  ok: boolean;
  summary: string;
  durationMs: number;
}

export type LoopAgentRunner = (ctx: LoopAgentContext) => Promise<LoopAgentOutput>;

export interface LoopIterationRecord {
  iteration: number;
  verdict: VerificationReceipt["verdict"];
  passedCount: number;
  failedCount: number;
  receiptRunId: string;
  artifactDir: string;
  agentInvoked: boolean;
  agentSummary?: string;
  agentDurationMs?: number;
}

export interface BoundedLoopOptions {
  repoPath: string;
  config: VerifierConfig;
  task: string;
  tier?: CheckTier | "all";
  maxIterations?: number;
  concurrency?: number;
  isExternalConfig?: boolean;
  readOnlyRepo?: boolean;
  stateDir?: string;
  checkIds?: string[];
  /** Coding agent driver (`auto | claude | codex | opencode | gemini | custom`). */
  driver?: AgentDriverName;
  /** Custom shell command receiving prompt on stdin (sets driver=custom). */
  agentCmd?: string;
  agentTimeoutMs?: number;
  dryRun?: boolean;
  /** Optional custom runner for tests or custom agent integrations. */
  agentRunner?: LoopAgentRunner;
}

export interface BoundedLoopResult {
  status: "PASSED" | "MAX_ITERATIONS_REACHED" | "BLOCKED_DOCTOR" | "DRY_RUN";
  worktree: string;
  task: string;
  tier: CheckTier | "all";
  iterations: LoopIterationRecord[];
  finalReceipt: VerificationReceipt;
  decisionsLogPath: string;
  durationMs: number;
}

async function readTail(filePath: string, maxChars = 2500): Promise<string> {
  try {
    const content = await readFile(filePath, "utf8");
    const trimmed = content.trim();
    if (!trimmed) return "";
    return trimmed.length > maxChars ? `...\n${trimmed.slice(-maxChars)}` : trimmed;
  } catch {
    return "";
  }
}

export async function buildRepairPrompt(options: {
  task: string;
  iteration: number;
  maxIterations: number;
  receipt: VerificationReceipt;
}): Promise<string> {
  const failedChecks = options.receipt.checks.filter((c) => !c.passed);
  const evidenceSections: string[] = [];

  for (const check of failedChecks) {
    const stderr = await readTail(check.stderrPath, 2500);
    const stdout = stderr ? "" : await readTail(check.stdoutPath, 2000);
    const body = stderr || stdout || check.summary;
    evidenceSections.push(
      [
        `### Failed check: ${check.id} (${check.tier})`,
        `Command: \`${check.command}\``,
        `Exit code: ${check.exitCode ?? "null"}${check.timedOut ? " (TIMED OUT)" : ""}`,
        "```",
        body,
        "```",
      ].join("\n"),
    );
  }

  return [
    `You are inside a bounded verification loop (iteration ${options.iteration}/${options.maxIterations}).`,
    "",
    "## Task Goal",
    options.task,
    "",
    "## Rules (Evidence Before Confidence)",
    "1. Fix the root cause of the failing checks below with the smallest justified change.",
    "2. Do NOT silence, bypass, or weaken verifier checks.",
    "3. Do NOT declare victory from intuition — the harness will immediately re-run the verifier after you finish.",
    "",
    "## Failing Verifier Evidence",
    evidenceSections.join("\n\n") || "(No check evidence available)",
  ].join("\n");
}

function defaultAgentRunner(options: {
  driver?: AgentDriverName;
  agentCmd?: string;
  timeoutMs: number;
}): LoopAgentRunner {
  return async (ctx) => {
    const res = await runAgentPrompt(ctx.prompt, {
      driver: options.driver,
      agentCmd: options.agentCmd,
      cwd: ctx.repoPath,
      timeoutMs: options.timeoutMs,
      write: true,
    });
    const firstLine = (res.ok ? res.output : res.stderr || res.output)
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean);
    return {
      ok: res.ok,
      summary: (firstLine ?? `${res.driver} ${res.ok ? "completed" : "failed"}`).slice(0, 240),
      durationMs: res.durationMs,
    };
  };
}

/**
 * Bounded hillclimb verification loop:
 * verify -> if FAIL, feed exact failing check evidence into agent -> re-verify -> repeat up to maxIterations.
 */
export async function runBoundedLoop(options: BoundedLoopOptions): Promise<BoundedLoopResult> {
  const started = Date.now();
  const absRepo = resolve(options.repoPath);
  const tier = options.tier ?? "static";
  const maxIterations = Math.max(1, options.maxIterations ?? 3);
  const agentRunner =
    options.agentRunner ??
    defaultAgentRunner({
      driver: options.driver,
      agentCmd: options.agentCmd,
      timeoutMs: options.agentTimeoutMs ?? 300_000,
    });

  const iterations: LoopIterationRecord[] = [];
  let finalReceipt!: VerificationReceipt;
  let status: BoundedLoopResult["status"] = "MAX_ITERATIONS_REACHED";

  for (let i = 1; i <= maxIterations; i++) {
    const receipt = await runVerification({
      repoPath: absRepo,
      config: options.config,
      isExternalConfig: options.isExternalConfig,
      readOnlyRepo: options.readOnlyRepo,
      stateDir: options.stateDir,
      tier,
      concurrency: options.concurrency ?? 4,
      checkIds: options.checkIds,
    });
    finalReceipt = receipt;

    if (receipt.verdict === "BLOCKED_DOCTOR") {
      iterations.push({
        iteration: i,
        verdict: receipt.verdict,
        passedCount: receipt.passedCount,
        failedCount: receipt.failedCount,
        receiptRunId: receipt.runId,
        artifactDir: receipt.artifactDir,
        agentInvoked: false,
      });
      status = "BLOCKED_DOCTOR";
      break;
    }

    if (receipt.verdict === "PASS") {
      iterations.push({
        iteration: i,
        verdict: receipt.verdict,
        passedCount: receipt.passedCount,
        failedCount: receipt.failedCount,
        receiptRunId: receipt.runId,
        artifactDir: receipt.artifactDir,
        agentInvoked: false,
      });
      status = "PASSED";
      break;
    }

    if (options.dryRun) {
      iterations.push({
        iteration: i,
        verdict: receipt.verdict,
        passedCount: receipt.passedCount,
        failedCount: receipt.failedCount,
        receiptRunId: receipt.runId,
        artifactDir: receipt.artifactDir,
        agentInvoked: false,
        agentSummary: "dry-run: skipped agent invocation",
      });
      status = "DRY_RUN";
      break;
    }

    // Only invoke the agent if we still have a follow-up verification budget, OR on final iteration re-verify once after fix.
    const prompt = await buildRepairPrompt({
      task: options.task,
      iteration: i,
      maxIterations,
      receipt,
    });

    const agentOut = await agentRunner({
      iteration: i,
      maxIterations,
      repoPath: absRepo,
      prompt,
      receipt,
    });

    iterations.push({
      iteration: i,
      verdict: receipt.verdict,
      passedCount: receipt.passedCount,
      failedCount: receipt.failedCount,
      receiptRunId: receipt.runId,
      artifactDir: receipt.artifactDir,
      agentInvoked: true,
      agentSummary: agentOut.summary,
      agentDurationMs: agentOut.durationMs,
    });

    await appendDecisionRow(receipt.decisionsLogPath, {
      timestamp: new Date().toISOString(),
      runId: receipt.runId,
      worktree: absRepo,
      branch: receipt.branch,
      commit: receipt.commit,
      action: "loop",
      tier,
      verdict: agentOut.ok ? "AGENT_APPLIED" : "AGENT_ERROR",
      passed: receipt.passedCount,
      failed: receipt.failedCount,
      durationMs: agentOut.durationMs,
      evidencePath: receipt.artifactDir,
      note: `iter=${i}/${maxIterations} ${agentOut.summary.slice(0, 120)}`,
    });

    if (i === maxIterations) {
      // One final verification pass to check if the last agent edit solved it.
      const lastCheck = await runVerification({
        repoPath: absRepo,
        config: options.config,
        isExternalConfig: options.isExternalConfig,
        readOnlyRepo: options.readOnlyRepo,
        stateDir: options.stateDir,
        tier,
        concurrency: options.concurrency ?? 4,
        checkIds: options.checkIds,
      });
      finalReceipt = lastCheck;
      status = lastCheck.verdict === "PASS" ? "PASSED" : "MAX_ITERATIONS_REACHED";
    }
  }

  return {
    status,
    worktree: absRepo,
    task: options.task,
    tier,
    iterations,
    finalReceipt,
    decisionsLogPath: finalReceipt.decisionsLogPath,
    durationMs: Date.now() - started,
  };
}
