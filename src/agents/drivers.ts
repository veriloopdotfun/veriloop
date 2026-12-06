/**
 * Universal multi-agent driver layer for `veriloop loop` and `veriloop prove`.
 *
 * Supports Claude Code (`claude`), OpenAI Codex (`codex`), OpenCode (`opencode`),
 * Gemini CLI (`gemini`), auto-detection across PATH, and any custom CLI command
 * receiving the prompt on stdin (`--agent-cmd`).
 */

import { spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { runHeadlessClaude, runIsolatedClaude, type IsolatedRun } from "../skills/headless-claude.js";

export type AgentDriverName = "auto" | "claude" | "codex" | "opencode" | "gemini" | "custom";
export type ResolvedAgentDriver = Exclude<AgentDriverName, "auto">;

export const SUPPORTED_AGENT_DRIVERS: readonly ResolvedAgentDriver[] = [
  "claude",
  "codex",
  "opencode",
  "gemini",
  "custom",
] as const;

export interface AgentRunOptions {
  driver?: AgentDriverName;
  agentCmd?: string;
  cwd?: string;
  timeoutMs?: number;
  /** Prefer faster reasoning/output mode for text synthesis tasks (e.g. trace extraction). */
  fast?: boolean;
  /** Allow workspace file edits (used by `veriloop loop`, `watch`, and `prove`; default false = read-only). */
  write?: boolean;
  env?: Record<string, string | undefined>;
}

export interface AgentRunResult {
  ok: boolean;
  driver: ResolvedAgentDriver;
  output: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
}

const DEFAULT_TIMEOUT_MS = 300_000;

export function parseAgentDriver(raw?: string): AgentDriverName {
  if (!raw || raw === "auto") return "auto";
  if (
    raw === "claude" ||
    raw === "codex" ||
    raw === "opencode" ||
    raw === "gemini" ||
    raw === "custom"
  ) {
    return raw;
  }
  throw new Error(
    `Invalid driver "${raw}". Expected auto | claude | codex | opencode | gemini | custom.`,
  );
}

/**
 * Check whether an executable binary exists on PATH without spawning a subprocess.
 */
export function isBinaryOnPath(binName: string, envPath = process.env.PATH ?? ""): boolean {
  const dirs = envPath.split(delimiter).filter(Boolean);
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean)
      : [""];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${binName}${ext}`);
      try {
        accessSync(candidate, constants.X_OK);
        return true;
      } catch {
        // continue
      }
    }
  }
  return false;
}

export function detectInstalledDrivers(envPath = process.env.PATH ?? ""): ResolvedAgentDriver[] {
  const candidates: Array<{ driver: ResolvedAgentDriver; bin: string }> = [
    { driver: "claude", bin: "claude" },
    { driver: "codex", bin: "codex" },
    { driver: "opencode", bin: "opencode" },
    { driver: "gemini", bin: "gemini" },
  ];
  return candidates.filter((c) => isBinaryOnPath(c.bin, envPath)).map((c) => c.driver);
}

export function resolveAgentDriver(options: {
  driver?: AgentDriverName;
  agentCmd?: string;
  envPath?: string;
}): ResolvedAgentDriver {
  if (options.agentCmd) return "custom";
  const requested = options.driver ?? "auto";
  if (requested !== "auto") return requested;
  const installed = detectInstalledDrivers(options.envPath);
  return installed[0] ?? "claude";
}

function spawnWithPrompt(options: {
  command: string;
  args: string[];
  stdinPrompt?: string;
  shell?: boolean;
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs: number;
}): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; spawnError?: string }> {
  return new Promise((resolvePromise) => {
    let settled = false;
    let timedOut = false;

    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      shell: options.shell ?? false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 1500).unref();
    }, options.timeoutMs);
    timer.unref();

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => outChunks.push(d));
    child.stderr.on("data", (d: Buffer) => errChunks.push(d));

    const finish = (exitCode: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        stdout: Buffer.concat(outChunks).toString("utf8").trim(),
        stderr: Buffer.concat(errChunks).toString("utf8").trim(),
        exitCode,
        timedOut,
        spawnError,
      });
    };

    child.on("error", (err) => finish(null, err.message));
    child.stdin.on("error", () => {
      // ignore EPIPE when child closes stdin early
    });

    if (options.stdinPrompt !== undefined) {
      child.stdin.write(options.stdinPrompt);
    }
    child.stdin.end();

    child.on("close", (code) => finish(code));
  });
}

/**
 * Execute a headless repair or task prompt using any supported coding agent CLI.
 */
export async function runAgentPrompt(
  prompt: string,
  options: AgentRunOptions = {},
): Promise<AgentRunResult> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const driver = resolveAgentDriver({ driver: options.driver, agentCmd: options.agentCmd });

  if (driver === "custom") {
    if (!options.agentCmd) {
      return {
        ok: false,
        driver,
        output: "",
        stderr: "driver=custom requires --agent-cmd",
        exitCode: null,
        timedOut: false,
        durationMs: Date.now() - started,
      };
    }
    const res = await spawnWithPrompt({
      command: options.agentCmd,
      args: [],
      shell: true,
      stdinPrompt: prompt,
      cwd: options.cwd,
      env: options.env,
      timeoutMs,
    });
    const ok = !res.spawnError && !res.timedOut && res.exitCode === 0;
    return {
      ok,
      driver,
      output: res.stdout,
      stderr: res.spawnError ?? res.stderr,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      durationMs: Date.now() - started,
    };
  }

  if (driver === "claude") {
    try {
      const stdout = await runHeadlessClaude(prompt, {
        cwd: options.cwd,
        timeoutMs,
        args: ["--output-format", "text"],
        env: options.env,
      });
      return {
        ok: true,
        driver,
        output: stdout,
        stderr: "",
        exitCode: 0,
        timedOut: false,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      return {
        ok: false,
        driver,
        output: "",
        stderr: err instanceof Error ? err.message : String(err),
        exitCode: 1,
        timedOut: false,
        durationMs: Date.now() - started,
      };
    }
  }

  if (driver === "codex") {
    const outDir = await mkdtemp(join(tmpdir(), "veriloop-codex-"));
    const outFile = join(outDir, "last-message.txt");
    try {
      const args = [
        "exec",
        "--skip-git-repo-check",
        "--ephemeral",
        "-s",
        options.write ? "workspace-write" : "read-only",
        ...(options.cwd ? ["-C", options.cwd] : []),
        "-o",
        outFile,
        ...(options.fast ? ["-c", 'model_reasoning_effort="low"'] : []),
        "-",
      ];
      const res = await spawnWithPrompt({
        command: "codex",
        args,
        stdinPrompt: prompt,
        cwd: options.cwd,
        env: options.env,
        timeoutMs,
      });
      const ok = !res.spawnError && !res.timedOut && res.exitCode === 0;
      const lastMsg = existsSync(outFile) ? (await readFile(outFile, "utf8")).trim() : "";
      return {
        ok,
        driver,
        output: lastMsg || res.stdout,
        stderr: res.spawnError
          ? `Failed to spawn codex CLI. Is Codex installed? ${res.spawnError}`
          : res.stderr,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        durationMs: Date.now() - started,
      };
    } finally {
      await rm(outDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  if (driver === "opencode") {
    const res = await spawnWithPrompt({
      command: "opencode",
      args: ["run", prompt],
      cwd: options.cwd,
      env: options.env,
      timeoutMs,
    });
    const ok = !res.spawnError && !res.timedOut && res.exitCode === 0;
    return {
      ok,
      driver,
      output: res.stdout,
      stderr: res.spawnError
        ? `Failed to spawn opencode CLI. Is OpenCode installed? ${res.spawnError}`
        : res.stderr,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      durationMs: Date.now() - started,
    };
  }

  // gemini
  const res = await spawnWithPrompt({
    command: "gemini",
    args: ["-p", prompt],
    cwd: options.cwd,
    env: options.env,
    timeoutMs,
  });
  const ok = !res.spawnError && !res.timedOut && res.exitCode === 0;
  return {
    ok,
    driver: "gemini",
    output: res.stdout,
    stderr: res.spawnError
      ? `Failed to spawn gemini CLI. Is Gemini CLI installed? ${res.spawnError}`
      : res.stderr,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    durationMs: Date.now() - started,
  };
}

/**
 * Isolated headless run adapter for `veriloop prove`, supporting all agent drivers.
 */
export async function runIsolatedAgent(
  prompt: string,
  options: {
    cwd: string;
    driver?: AgentDriverName;
    agentCmd?: string;
    timeoutMs?: number;
    maxBudgetUsd?: number;
  },
): Promise<IsolatedRun> {
  const driver = resolveAgentDriver({ driver: options.driver, agentCmd: options.agentCmd });
  if (driver === "claude") {
    return runIsolatedClaude(prompt, {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      maxBudgetUsd: options.maxBudgetUsd,
    });
  }

  const res = await runAgentPrompt(prompt, {
    driver,
    agentCmd: options.agentCmd,
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    write: true,
    env: { VERILOOP_PROOF_RUN: "1" },
  });

  if (!res.ok) {
    throw new Error(
      `${driver} driver failed (exit=${res.exitCode ?? "null"}${res.timedOut ? ", timed out" : ""}): ${res.stderr.slice(0, 300)}`,
    );
  }

  return {
    output: res.output,
    costUsd: 0,
    skillsInvoked: [],
    skillFilesRead: [],
    model: driver,
    agentVersion: null,
    isolation: "setting-sources",
    numTurns: null,
  };
}
