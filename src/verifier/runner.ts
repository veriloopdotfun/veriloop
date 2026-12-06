import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { appendDecisionRow } from "./decisions-log.js";
import { computeWorktreeFingerprint, type WorktreeFingerprint } from "./fingerprint.js";
import { buildIsolatedEnv, type WorktreePortAllocation } from "./ports.js";
import type { CheckItem, CheckTier, CommandStep, DoctorItem, VerifierConfig } from "./schema.js";
import { resolveStateDir } from "./state.js";

export type VerificationVerdict = "PASS" | "FAIL" | "BLOCKED_DOCTOR";

export interface DoctorCheckResult {
  id: string;
  name: string;
  ok: boolean;
  durationMs: number;
  detail: string;
  fixHint?: string;
}

export interface DoctorResult {
  ok: boolean;
  items: DoctorCheckResult[];
  durationMs: number;
}

export interface CheckExecutionResult {
  id: string;
  name: string;
  tier: CheckTier;
  command: string;
  required: boolean;
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdoutPath: string;
  stderrPath: string;
  summary: string;
}

export interface VerificationReceipt {
  version: "1";
  runId: string;
  projectName: string;
  worktree: string;
  branch: string;
  commit: string;
  fingerprint: string;
  tier: CheckTier | "all";
  verdict: VerificationVerdict;
  port: number;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  artifactDir: string;
  decisionsLogPath: string;
  doctor: DoctorResult;
  checks: CheckExecutionResult[];
  cleanup: Array<{ id: string; ok: boolean; durationMs: number; detail: string }>;
  passedCount: number;
  failedCount: number;
}

export interface RunCommandOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export interface RunCommandResult {
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
}

/**
 * Run a shell command with timeout and clean process-group teardown on timeout.
 */
export function runShellCommand(
  command: string,
  options: RunCommandOptions,
): Promise<RunCommandResult> {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    const isPosix = process.platform !== "win32";
    const child = spawn(
      isPosix ? "sh" : "cmd",
      isPosix ? ["-c", command] : ["/d", "/s", "/c", command],
      {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: isPosix,
      },
    );

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;

    child.stdout?.on("data", (d: Buffer) => outChunks.push(d));
    child.stderr?.on("data", (d: Buffer) => errChunks.push(d));

    const killTree = (signal: NodeJS.Signals) => {
      try {
        if (isPosix && child.pid) {
          process.kill(-child.pid, signal);
        } else {
          child.kill(signal);
        }
      } catch {
        // Process already exited
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree("SIGTERM");
      setTimeout(() => killTree("SIGKILL"), 1500).unref();
    }, options.timeoutMs);

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        exitCode,
        timedOut,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        durationMs: Date.now() - started,
      });
    };

    child.on("error", (err) => {
      errChunks.push(Buffer.from(err.message, "utf8"));
      finish(1);
    });
    child.on("close", (code) => {
      finish(code);
    });
  });
}

export async function runDoctor(
  repoPath: string,
  config: VerifierConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DoctorResult> {
  const started = Date.now();
  const absRepo = resolve(repoPath);
  const items: DoctorCheckResult[] = [];

  for (const item of config.doctor) {
    items.push(await runSingleDoctorItem(absRepo, item, env));
  }

  return {
    ok: items.every((i) => i.ok),
    items,
    durationMs: Date.now() - started,
  };
}

async function runSingleDoctorItem(
  absRepo: string,
  item: DoctorItem,
  env: NodeJS.ProcessEnv,
): Promise<DoctorCheckResult> {
  const started = Date.now();
  const name = item.name ?? item.id;

  if (item.exists) {
    const target = resolve(absRepo, item.exists);
    try {
      await access(target);
      return {
        id: item.id,
        name,
        ok: true,
        durationMs: Date.now() - started,
        detail: `exists: ${item.exists}`,
      };
    } catch {
      return {
        id: item.id,
        name,
        ok: false,
        durationMs: Date.now() - started,
        detail: `missing: ${item.exists}`,
        fixHint: item.fixHint,
      };
    }
  }

  const res = await runShellCommand(item.command!, {
    cwd: absRepo,
    env,
    timeoutMs: item.timeoutMs,
  });
  const ok = !res.timedOut && res.exitCode === 0;
  return {
    id: item.id,
    name,
    ok,
    durationMs: res.durationMs,
    detail: ok
      ? firstLine(res.stdout) || "ok"
      : res.timedOut
        ? `timed out after ${item.timeoutMs}ms`
        : firstLine(res.stderr) || firstLine(res.stdout) || `exited ${res.exitCode}`,
    fixHint: ok ? undefined : item.fixHint,
  };
}

export interface RunVerificationOptions {
  repoPath: string;
  config: VerifierConfig;
  isExternalConfig?: boolean;
  readOnlyRepo?: boolean;
  stateDir?: string;
  tier?: CheckTier | "all";
  concurrency?: number;
  runSetup?: boolean;
  checkIds?: string[];
  action?: "verify" | "fleet";
}

/**
 * Bounded-concurrency async mapper preserving input order.
 */
export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx]!, idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

export function generateRunId(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "").replace("T", "-").slice(0, 15);
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

export async function runVerification(
  options: RunVerificationOptions,
): Promise<VerificationReceipt> {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const absRepo = resolve(options.repoPath);
  const tier = options.tier ?? "static";
  const concurrency = options.concurrency ?? 4;
  const runId = generateRunId();

  const stateDir = resolveStateDir(absRepo, {
    stateDir: options.stateDir,
    isExternalConfig: options.isExternalConfig,
    readOnlyRepo: options.readOnlyRepo,
  });
  const artifactDir = join(stateDir, "runs", runId);
  const decisionsLogPath = join(stateDir, "decisions.tsv");
  const receiptPath = join(stateDir, "last-receipt.json");
  await mkdir(artifactDir, { recursive: true });

  const { env, allocation }: { env: NodeJS.ProcessEnv; allocation: WorktreePortAllocation } =
    buildIsolatedEnv({
      worktreePath: absRepo,
      artifactDir,
      portBase: options.config.portBase,
      portSpan: options.config.portSpan,
    });

  const fp: WorktreeFingerprint = await computeWorktreeFingerprint(
    absRepo,
    options.config.stopGate.ignorePatterns,
  );

  // Step 1: Doctor
  const doctor = await runDoctor(absRepo, options.config, env);
  await writeFile(join(artifactDir, "doctor.json"), JSON.stringify(doctor, null, 2), "utf8");

  if (!doctor.ok) {
    const failedDoctor = doctor.items.filter((i) => !i.ok);
    const receipt: VerificationReceipt = {
      version: "1",
      runId,
      projectName: options.config.name,
      worktree: absRepo,
      branch: fp.branch,
      commit: fp.head,
      fingerprint: fp.fingerprint,
      tier,
      verdict: "BLOCKED_DOCTOR",
      port: allocation.port,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
      artifactDir,
      decisionsLogPath,
      doctor,
      checks: [],
      cleanup: [],
      passedCount: 0,
      failedCount: failedDoctor.length,
    };

    await writeFile(join(artifactDir, "summary.json"), JSON.stringify(receipt, null, 2), "utf8");
    await writeFile(receiptPath, JSON.stringify(receipt, null, 2), "utf8");
    await appendDecisionRow(decisionsLogPath, {
      timestamp: receipt.completedAt,
      runId,
      worktree: absRepo,
      branch: fp.branch,
      commit: fp.head,
      action: options.action ?? "verify",
      tier,
      verdict: "BLOCKED_DOCTOR",
      passed: 0,
      failed: failedDoctor.length,
      durationMs: receipt.durationMs,
      evidencePath: artifactDir,
      note: failedDoctor.map((d) => `${d.id}: ${d.detail}`).join("; "),
    });
    return receipt;
  }

  // Step 2: Select checks for tier
  let selectedChecks = options.config.checks.filter((c) => {
    if (options.checkIds && options.checkIds.length > 0) {
      return options.checkIds.includes(c.id);
    }
    if (tier === "all") return true;
    return c.tier === tier;
  });

  const shouldRunSetup =
    Boolean(options.runSetup) ||
    ((tier === "runtime" || tier === "all") && options.config.setup.length > 0);
  let ranSetupOrRuntime = false;

  const checkResults: CheckExecutionResult[] = [];
  const cleanupResults: Array<{ id: string; ok: boolean; durationMs: number; detail: string }> = [];

  try {
    if (shouldRunSetup) {
      ranSetupOrRuntime = true;
      for (const step of options.config.setup) {
        const res = await runStep(absRepo, step, env, artifactDir, "setup");
        if (!res.ok) {
          throw new Error(`Setup step '${step.id}' failed: ${res.detail}`);
        }
      }
    }

    if (selectedChecks.some((c) => c.tier === "runtime")) {
      ranSetupOrRuntime = true;
    }

    const parallelChecks = selectedChecks.filter((c) => c.parallel !== false);
    const sequentialChecks = selectedChecks.filter((c) => c.parallel === false);

    if (parallelChecks.length > 0) {
      const parallelOut = await mapWithConcurrency(
        parallelChecks,
        concurrency,
        (check) => runSingleCheck(absRepo, check, env, artifactDir),
      );
      checkResults.push(...parallelOut);
    }

    for (const check of sequentialChecks) {
      checkResults.push(await runSingleCheck(absRepo, check, env, artifactDir));
    }
  } finally {
    // Cleanup tears down instances/scratch state but NEVER removes evidence artifacts.
    if (ranSetupOrRuntime && options.config.cleanup.length > 0) {
      for (const step of options.config.cleanup) {
        const res = await runStep(absRepo, step, env, artifactDir, "cleanup");
        cleanupResults.push({
          id: step.id,
          ok: res.ok,
          durationMs: res.durationMs,
          detail: res.detail,
        });
      }
    }
  }

  const requiredFailures = checkResults.filter((c) => c.required && !c.passed);
  const verdict: VerificationVerdict = requiredFailures.length === 0 ? "PASS" : "FAIL";
  const passedCount = checkResults.filter((c) => c.passed).length;
  const failedCount = checkResults.filter((c) => !c.passed).length;

  const receipt: VerificationReceipt = {
    version: "1",
    runId,
    projectName: options.config.name,
    worktree: absRepo,
    branch: fp.branch,
    commit: fp.head,
    fingerprint: fp.fingerprint,
    tier,
    verdict,
    port: allocation.port,
    startedAt,
    completedAt: new Date().toISOString(),
    durationMs: Date.now() - startedMs,
    artifactDir,
    decisionsLogPath,
    doctor,
    checks: checkResults,
    cleanup: cleanupResults,
    passedCount,
    failedCount,
  };

  await writeFile(join(artifactDir, "summary.json"), JSON.stringify(receipt, null, 2), "utf8");
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2), "utf8");

  await appendDecisionRow(decisionsLogPath, {
    timestamp: receipt.completedAt,
    runId,
    worktree: absRepo,
    branch: fp.branch,
    commit: fp.head,
    action: options.action ?? "verify",
    tier,
    verdict,
    passed: passedCount,
    failed: failedCount,
    durationMs: receipt.durationMs,
    evidencePath: artifactDir,
    note:
      verdict === "PASS"
        ? `all ${passedCount} checks passed`
        : `failed: ${requiredFailures.map((f) => f.id).join(", ")}`,
  });

  return receipt;
}

async function runStep(
  absRepo: string,
  step: CommandStep,
  env: NodeJS.ProcessEnv,
  artifactDir: string,
  prefix: "setup" | "cleanup",
): Promise<{ ok: boolean; durationMs: number; detail: string }> {
  const cwd = step.cwd ? resolve(absRepo, step.cwd) : absRepo;
  const res = await runShellCommand(step.command, { cwd, env, timeoutMs: step.timeoutMs });
  await writeFile(join(artifactDir, `${prefix}-${safeFileId(step.id)}.stdout.log`), res.stdout, "utf8");
  await writeFile(join(artifactDir, `${prefix}-${safeFileId(step.id)}.stderr.log`), res.stderr, "utf8");
  const ok = !res.timedOut && res.exitCode === 0;
  return {
    ok,
    durationMs: res.durationMs,
    detail: ok
      ? firstLine(res.stdout) || "ok"
      : res.timedOut
        ? `timed out after ${step.timeoutMs}ms`
        : firstLine(res.stderr) || firstLine(res.stdout) || `exited ${res.exitCode}`,
  };
}

async function runSingleCheck(
  absRepo: string,
  check: CheckItem,
  env: NodeJS.ProcessEnv,
  artifactDir: string,
): Promise<CheckExecutionResult> {
  const cwd = check.cwd ? resolve(absRepo, check.cwd) : absRepo;
  const res = await runShellCommand(check.command, {
    cwd,
    env,
    timeoutMs: check.timeoutMs,
  });

  const fileId = safeFileId(check.id);
  const stdoutPath = join(artifactDir, `check-${fileId}.stdout.log`);
  const stderrPath = join(artifactDir, `check-${fileId}.stderr.log`);
  await writeFile(stdoutPath, res.stdout, "utf8");
  await writeFile(stderrPath, res.stderr, "utf8");

  const passed = !res.timedOut && res.exitCode === 0;
  const summary = passed
    ? firstLine(res.stdout) || "passed"
    : res.timedOut
      ? `timed out after ${check.timeoutMs}ms`
      : firstLine(res.stderr) || firstLine(res.stdout) || `exited ${res.exitCode}`;

  return {
    id: check.id,
    name: check.name ?? check.id,
    tier: check.tier,
    command: check.command,
    required: check.required,
    passed,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    durationMs: res.durationMs,
    stdoutPath,
    stderrPath,
    summary: summary.slice(0, 220),
  };
}

export async function readLastReceipt(stateDir: string): Promise<VerificationReceipt | null> {
  const receiptPath = join(stateDir, "last-receipt.json");
  if (!existsSync(receiptPath)) return null;
  try {
    const raw = await readFile(receiptPath, "utf8");
    return JSON.parse(raw) as VerificationReceipt;
  } catch {
    return null;
  }
}

function firstLine(text: string): string {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return lines[0] ?? "";
}

function safeFileId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]+/g, "_");
}
