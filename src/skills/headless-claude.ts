/**
 * Headless Claude Code invocation (`claude -p - --output-format stream-json`)
 * with stdin piping and operator-setup isolation for paired A/B skill proofs.
 */

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface HeadlessClaudeOptions {
  cwd?: string;
  timeoutMs?: number;
  args?: string[];
  env?: Record<string, string | undefined>;
}

const DEFAULT_TIMEOUT_MS = 600_000;

export function runHeadlessClaude(
  prompt: string,
  options: HeadlessClaudeOptions = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    const child = spawn(
      "claude",
      ["-p", "-", ...(options.args ?? ["--output-format", "json"])],
      {
        cwd: options.cwd,
        env: options.env ? { ...process.env, ...options.env } : process.env,
        stdio: ["pipe", "pipe", "pipe"],
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      },
    );

    child.stdin.on("error", (err) => {
      fail(new Error(`claude CLI stdin error: ${err.message}`));
    });
    child.on("error", (err) => {
      fail(new Error(`Failed to spawn claude CLI. Is Claude Code installed? ${err.message}`));
    });

    child.stdin.write(prompt);
    child.stdin.end();

    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => chunks.push(d));
    child.stderr.on("data", (d: Buffer) => errChunks.push(d));

    child.on("close", (code) => {
      if (settled) return;
      const stdout = Buffer.concat(chunks).toString("utf8").trim();
      if (code !== 0) {
        const stderr = Buffer.concat(errChunks).toString("utf8").trim();
        const detail = (stderr || stdout || "no error output").slice(0, 500);
        fail(new Error(`claude CLI exited ${code}: ${detail}`));
        return;
      }
      if (!stdout) {
        fail(new Error("claude CLI returned empty output"));
        return;
      }
      settled = true;
      resolve(stdout);
    });
  });
}

export function parseHeadlessClaudeJson(raw: string): {
  output: string;
  costUsd: number;
} {
  let wrapper: { result?: string; cost_usd?: number; total_cost_usd?: number; is_error?: boolean };
  try {
    wrapper = JSON.parse(raw);
  } catch {
    return { output: raw, costUsd: 0 };
  }
  if (wrapper.is_error) {
    throw new Error(`claude CLI error: ${(wrapper.result ?? "unknown").slice(0, 300)}`);
  }
  return {
    output: wrapper.result ?? raw,
    costUsd: wrapper.total_cost_usd ?? wrapper.cost_usd ?? 0,
  };
}

export type IsolationLevel = "config-dir" | "setting-sources";

export interface IsolatedRun {
  output: string;
  costUsd: number;
  skillsInvoked: string[];
  skillFilesRead: string[];
  model: string | null;
  agentVersion: string | null;
  isolation: IsolationLevel;
  numTurns: number | null;
}

export function isolationLevel(
  env: Record<string, string | undefined> = process.env,
): IsolationLevel {
  return env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY
    ? "config-dir"
    : "setting-sources";
}

export const ISOLATION_ARGS = [
  "--output-format",
  "stream-json",
  "--verbose",
  "--setting-sources",
  "project",
  "--strict-mcp-config",
  "--no-session-persistence",
];

export async function runIsolatedClaude(
  prompt: string,
  options: { cwd: string; timeoutMs?: number; maxBudgetUsd?: number },
): Promise<IsolatedRun> {
  const isolation = isolationLevel();
  const configDir =
    isolation === "config-dir" ? await mkdtemp(join(tmpdir(), "veriloop-claude-cfg-")) : null;
  try {
    const raw = await runHeadlessClaude(prompt, {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      args: [
        ...ISOLATION_ARGS,
        ...(options.maxBudgetUsd ? ["--max-budget-usd", String(options.maxBudgetUsd)] : []),
      ],
      env: {
        VERILOOP_PROOF_RUN: "1",
        ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}),
      },
    });
    return { ...parseStreamJson(raw), isolation };
  } finally {
    if (configDir) await rm(configDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function parseStreamJson(raw: string): Omit<IsolatedRun, "isolation"> {
  const skillsInvoked = new Set<string>();
  const skillFilesRead = new Set<string>();
  type ResultEvent = {
    result?: string;
    total_cost_usd?: number;
    is_error?: boolean;
    num_turns?: number;
  };
  let result: ResultEvent | null = null;
  let model: string | null = null;
  let agentVersion: string | null = null;

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === "system" && e.subtype === "init") {
      model = typeof e.model === "string" ? e.model : model;
      agentVersion =
        typeof e.claude_code_version === "string" ? e.claude_code_version : agentVersion;
    } else if (e.type === "assistant") {
      const content = (e.message as { content?: unknown[] } | undefined)?.content;
      for (const block of Array.isArray(content) ? content : []) {
        const b = block as { type?: string; name?: string; input?: Record<string, unknown> };
        if (b.type !== "tool_use") continue;
        if (b.name === "Skill" && typeof b.input?.skill === "string") {
          skillsInvoked.add(b.input.skill);
        }
        const path = typeof b.input?.file_path === "string" ? b.input.file_path : null;
        const m = path?.match(/\.claude\/skills\/(.+)$/);
        if (b.name === "Read" && m?.[1]) skillFilesRead.add(m[1]);
      }
    } else if (e.type === "result") {
      result = e as ResultEvent;
    }
  }

  if (!result) throw new Error("claude CLI stream ended without a result event");
  if (result.is_error) {
    throw new Error(`claude CLI error: ${(result.result ?? "unknown").slice(0, 300)}`);
  }
  return {
    output: result.result ?? "",
    costUsd: result.total_cost_usd ?? 0,
    skillsInvoked: [...skillsInvoked],
    skillFilesRead: [...skillFilesRead],
    model,
    agentVersion,
    numTurns: result.num_turns ?? null,
  };
}
