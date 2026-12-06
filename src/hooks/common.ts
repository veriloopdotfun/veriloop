import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { discoverSkillsInDir, type DiscoveredSkill } from "../skills/frontmatter.js";

export type HookOutputFormat = "claude" | "cursor" | "generic";

export interface HookStdinPayload {
  cwd?: string;
  workspace_roots?: string[];
  prompt?: string;
  user_message?: string;
  session_id?: string;
  stop_hook_active?: boolean;
  hook_event_name?: string;
  [key: string]: unknown;
}

export function parseHookFormat(raw?: string): HookOutputFormat {
  if (!raw || raw === "claude") return "claude";
  if (raw === "cursor" || raw === "generic") return raw;
  throw new Error(`Invalid hook format "${raw}". Expected claude | cursor | generic.`);
}

export function resolveHookCwd(explicitCwd: string | undefined, stdin: HookStdinPayload): string {
  if (explicitCwd) return explicitCwd;
  if (typeof stdin.cwd === "string" && stdin.cwd.trim()) return stdin.cwd;
  if (Array.isArray(stdin.workspace_roots) && typeof stdin.workspace_roots[0] === "string") {
    return stdin.workspace_roots[0];
  }
  return process.cwd();
}

export function resolveHookPrompt(explicitPrompt: string | undefined, stdin: HookStdinPayload): string {
  if (explicitPrompt) return explicitPrompt;
  if (typeof stdin.prompt === "string") return stdin.prompt;
  if (typeof stdin.user_message === "string") return stdin.user_message;
  return "";
}

/**
 * Safely read JSON from stdin for Claude Code / Cursor / Codex hooks.
 * Never blocks when stdin is a TTY or empty.
 */
export async function readHookStdin(timeoutMs = 300): Promise<HookStdinPayload> {
  if (process.stdin.isTTY) return {};

  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = [];
    let settled = false;

    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolvePromise({});
        return;
      }
      try {
        resolvePromise(JSON.parse(raw) as HookStdinPayload);
      } catch {
        resolvePromise({ prompt: raw });
      }
    };

    const timer = setTimeout(done, timeoutMs);
    process.stdin.on("data", (d: Buffer) => chunks.push(d));
    process.stdin.on("end", done);
    process.stdin.on("error", done);
    process.stdin.resume();
  });
}

/**
 * Scan standard skill directories across coding agents in priority order
 * (project-local wins over user-global).
 */
export async function scanInstalledSkills(options: {
  cwd?: string;
  extraDirs?: string[];
  includeUserDirs?: boolean;
}): Promise<DiscoveredSkill[]> {
  const dirs: string[] = [];
  if (options.cwd) {
    const absCwd = resolve(options.cwd);
    dirs.push(join(absCwd, ".agents", "skills"));
    dirs.push(join(absCwd, ".claude", "skills"));
    dirs.push(join(absCwd, ".cursor", "skills"));
    dirs.push(join(absCwd, ".codex", "skills"));
  }
  for (const d of options.extraDirs ?? []) {
    dirs.push(resolve(d));
  }
  if (options.includeUserDirs !== false) {
    const home = homedir();
    dirs.push(join(home, ".agents", "skills"));
    dirs.push(join(home, ".claude", "skills"));
    dirs.push(join(home, ".cursor", "skills"));
    dirs.push(join(home, ".codex", "skills"));
  }

  const bySlug = new Map<string, DiscoveredSkill>();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    const found = await discoverSkillsInDir(dir);
    for (const skill of found) {
      if (!bySlug.has(skill.slug)) {
        bySlug.set(skill.slug, skill);
      }
    }
  }
  return [...bySlug.values()];
}
