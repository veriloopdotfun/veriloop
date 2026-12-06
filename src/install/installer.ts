/**
 * Universal multi-agent installer (`veriloop install`).
 *
 * Wires the bundled `veriloop` SKILL.md, MCP server config, native hooks
 * (Cursor / Claude), or a Git pre-push verification gate across coding agents.
 */

import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type InstallAgentTarget =
  | "all"
  | "agents"
  | "agents-md"
  | "claude"
  | "cursor"
  | "codex"
  | "opencode"
  | "gemini"
  | "windsurf"
  | "antigravity"
  | "git";

export const INSTALL_AGENT_TARGETS: readonly InstallAgentTarget[] = [
  "all",
  "agents",
  "agents-md",
  "claude",
  "cursor",
  "codex",
  "opencode",
  "gemini",
  "windsurf",
  "antigravity",
  "git",
] as const;

export interface InstallOptions {
  agent: InstallAgentTarget;
  scope?: "user" | "project";
  repoPath?: string;
  homeDir?: string;
  /** Opt-in MCP server registration (default false: CLI + SKILL.md + Hooks add zero MCP context bloat). */
  withMcp?: boolean;
  dryRun?: boolean;
}

export interface InstallAction {
  target: string;
  kind: "skill" | "agents-md" | "mcp" | "hooks" | "git-hook" | "note";
  path?: string;
  status: "written" | "unchanged" | "planned" | "instruction";
  detail: string;
}

export interface InstallReport {
  agent: InstallAgentTarget;
  scope: "user" | "project";
  dryRun: boolean;
  actions: InstallAction[];
}

export function parseInstallAgent(raw?: string): InstallAgentTarget {
  const value = (raw ?? "agents").toLowerCase();
  if ((INSTALL_AGENT_TARGETS as readonly string[]).includes(value)) {
    return value as InstallAgentTarget;
  }
  throw new Error(
    `Invalid agent "${raw}". Expected ${INSTALL_AGENT_TARGETS.join(" | ")}.`,
  );
}

const FALLBACK_SKILL_MD = `---
name: veriloop
description: >
  Use when setting up a repo/worktree verifier, verifying changes before declaring done,
  running parallel multi-worktree checks, or turning recurring agent mistakes into hard
  executable checks in veriloop.json.
---

# veriloop - Evidence Before Confidence

Never declare a coding task done from intuition or a typecheck alone.

## Workflow
1. Run \`veriloop doctor\` (or \`veriloop setup\` if dependencies or build artifacts are missing in a fresh worktree).
2. Run \`veriloop verify --tier static\` (or \`unit\` / \`runtime\` / \`all\`) to capture logs, a git diff fingerprint receipt (\`last-receipt.json\`), and a \`decisions.tsv\` row.
3. Run \`veriloop fleet --concurrency 3\` to verify every git worktree concurrently on deterministic isolated ports without collisions.
4. Turn recurring mistakes into deterministic checks inside \`veriloop.json\` instead of adding prose rules.
5. Run \`veriloop lint\` and \`veriloop prove <skill-dir> --tasks <proofs.json>\` before adopting or modifying a skill.
`;

async function loadCanonicalSkillMd(): Promise<string> {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../../skills/veriloop/SKILL.md"),
    resolve(here, "../skills/veriloop/SKILL.md"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return readFile(candidate, "utf8");
    }
  }
  return FALLBACK_SKILL_MD;
}

async function writeTextIfChanged(
  filePath: string,
  content: string,
  dryRun: boolean,
): Promise<"written" | "unchanged" | "planned"> {
  if (existsSync(filePath)) {
    try {
      const existing = await readFile(filePath, "utf8");
      if (existing === content) return "unchanged";
    } catch {
      // overwrite below
    }
  }
  if (dryRun) return "planned";
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
  return "written";
}

async function mergeJsonFile(
  filePath: string,
  updater: (current: Record<string, unknown>) => Record<string, unknown>,
  dryRun: boolean,
): Promise<"written" | "unchanged" | "planned"> {
  let current: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    const raw = await readFile(filePath, "utf8");
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        current = parsed as Record<string, unknown>;
      }
    } catch {
      throw new Error(`Refusing to overwrite invalid JSON at ${filePath}`);
    }
  }
  const before = JSON.stringify(current, null, 2) + "\n";
  const next = updater({ ...current });
  const after = JSON.stringify(next, null, 2) + "\n";
  if (existsSync(filePath) && before === after) return "unchanged";
  if (dryRun) return "planned";
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, after, "utf8");
  return "written";
}

const VERILOOP_MCP_ENTRY = {
  command: "npx",
  args: ["-y", "veriloop", "mcp"],
};

const CURSOR_HOOKS_BLOCK = {
  sessionStart: [
    {
      command:
        "command -v veriloop >/dev/null 2>&1 && veriloop hook session-start --format cursor || npx -y veriloop hook session-start --format cursor",
    },
  ],
  beforeSubmitPrompt: [
    {
      command:
        "command -v veriloop >/dev/null 2>&1 && veriloop hook prompt-route --format cursor || npx -y veriloop hook prompt-route --format cursor",
    },
  ],
  stop: [
    {
      command:
        "command -v veriloop >/dev/null 2>&1 && veriloop hook stop-gate --format cursor || npx -y veriloop hook stop-gate --format cursor",
    },
  ],
};

function mergeMcpServers(
  current: Record<string, unknown>,
  key: "mcpServers" | "mcp" = "mcpServers",
): Record<string, unknown> {
  const existing =
    current[key] && typeof current[key] === "object" && !Array.isArray(current[key])
      ? (current[key] as Record<string, unknown>)
      : {};
  const entry =
    key === "mcp"
      ? { type: "local", command: ["npx", "-y", "veriloop", "mcp"], enabled: true }
      : VERILOOP_MCP_ENTRY;
  return {
    ...current,
    [key]: {
      ...existing,
      veriloop: entry,
    },
  };
}

function mergeCursorHooks(current: Record<string, unknown>): Record<string, unknown> {
  const existingHooks =
    current.hooks && typeof current.hooks === "object" && !Array.isArray(current.hooks)
      ? { ...(current.hooks as Record<string, unknown>) }
      : {};

  for (const [eventName, entries] of Object.entries(CURSOR_HOOKS_BLOCK)) {
    const prev = Array.isArray(existingHooks[eventName])
      ? (existingHooks[eventName] as Array<{ command?: string }>)
      : [];
    const alreadyPresent = prev.some(
      (item) => typeof item?.command === "string" && item.command.includes("veriloop hook"),
    );
    if (!alreadyPresent) {
      existingHooks[eventName] = [...prev, ...entries];
    }
  }

  return {
    version: typeof current.version === "number" ? current.version : 1,
    ...current,
    hooks: existingHooks,
  };
}

const AGENTS_MD_START = "<!-- veriloop:start -->";
const AGENTS_MD_END = "<!-- veriloop:end -->";
const AGENTS_MD_BLOCK = `${AGENTS_MD_START}
## Verification Contract (veriloop)

Never declare a coding task done from intuition or a typecheck alone:
1. Run \`veriloop doctor\` (or \`veriloop setup\` in a fresh worktree if dependencies are missing).
2. Run \`veriloop verify --tier static\` (or \`--tier all\`) before finishing edits to record a passing diff receipt (\`.veriloop/last-receipt.json\`) and \`decisions.tsv\` row.
3. For parallel worktrees, run \`veriloop fleet --repo . --concurrency 3\` on isolated ports.
4. Promote recurring mistakes into deterministic checks inside \`veriloop.json\` instead of adding prose rules.
${AGENTS_MD_END}`;

async function installAgentsMdBlock(
  repoPath: string,
  dryRun: boolean,
): Promise<InstallAction> {
  const agentsMdPath = join(resolve(repoPath), "AGENTS.md");
  let nextContent: string;
  if (existsSync(agentsMdPath)) {
    const existing = await readFile(agentsMdPath, "utf8");
    const blockRe = new RegExp(`${AGENTS_MD_START}[\\s\\S]*?${AGENTS_MD_END}`, "m");
    if (blockRe.test(existing)) {
      nextContent = existing.replace(blockRe, AGENTS_MD_BLOCK);
    } else {
      nextContent = `${existing.trimEnd()}\n\n${AGENTS_MD_BLOCK}\n`;
    }
  } else {
    nextContent = `# AGENTS.md\n\n${AGENTS_MD_BLOCK}\n`;
  }

  const status = await writeTextIfChanged(agentsMdPath, nextContent, dryRun);
  return {
    target: "agents-md",
    kind: "agents-md",
    path: agentsMdPath,
    status,
    detail: "Upserted veriloop verification contract block in AGENTS.md.",
  };
}

const GIT_HOOK_START = "# >>> veriloop pre-push >>>";
const GIT_HOOK_END = "# <<< veriloop pre-push <<<";
const GIT_HOOK_BODY = `${GIT_HOOK_START}
VERILOOP_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
if command -v veriloop >/dev/null 2>&1; then
  veriloop hook stop-gate --format generic --cwd "$VERILOOP_ROOT" || exit 1
else
  npx -y veriloop hook stop-gate --format generic --cwd "$VERILOOP_ROOT" || exit 1
fi
${GIT_HOOK_END}`;

async function installGitPrePushHook(
  repoPath: string,
  dryRun: boolean,
): Promise<InstallAction> {
  const absRepo = resolve(repoPath);
  const gitDir = join(absRepo, ".git");
  if (!existsSync(gitDir)) {
    return {
      target: "git",
      kind: "git-hook",
      path: join(gitDir, "hooks", "pre-push"),
      status: "instruction",
      detail: `No .git directory at ${absRepo}. Run inside a git repository to install pre-push gate.`,
    };
  }

  const hookPath = join(gitDir, "hooks", "pre-push");
  let nextContent: string;
  if (existsSync(hookPath)) {
    const existing = await readFile(hookPath, "utf8");
    const blockRe = new RegExp(`${GIT_HOOK_START}[\\s\\S]*?${GIT_HOOK_END}`, "m");
    if (blockRe.test(existing)) {
      nextContent = existing.replace(blockRe, GIT_HOOK_BODY);
    } else {
      nextContent = `${existing.trimEnd()}\n\n${GIT_HOOK_BODY}\n`;
    }
  } else {
    nextContent = `#!/usr/bin/env sh\nset -e\n\n${GIT_HOOK_BODY}\n`;
  }

  const status = await writeTextIfChanged(hookPath, nextContent, dryRun);
  if (status === "written") {
    await chmod(hookPath, 0o755);
  }
  return {
    target: "git",
    kind: "git-hook",
    path: hookPath,
    status,
    detail: "Pre-push verification gate enforces last-receipt.json diff match for any coding agent.",
  };
}

export async function runInstall(options: InstallOptions): Promise<InstallReport> {
  const scope = options.scope ?? "user";
  const dryRun = Boolean(options.dryRun);
  const withMcp = Boolean(options.withMcp);
  const home = resolve(options.homeDir ?? homedir());
  const repo = resolve(options.repoPath ?? process.cwd());
  const baseRoot = scope === "project" ? repo : home;
  const skillMd = await loadCanonicalSkillMd();
  const actions: InstallAction[] = [];

  const targets: InstallAgentTarget[] =
    options.agent === "all"
      ? ["agents", "claude", "cursor", "codex", "opencode", "gemini", "windsurf", "antigravity"]
      : [options.agent];

  const writtenSkillPaths = new Set<string>();
  const ensureSkill = async (target: string, skillPath: string) => {
    if (writtenSkillPaths.has(skillPath)) return;
    writtenSkillPaths.add(skillPath);
    const status = await writeTextIfChanged(skillPath, skillMd, dryRun);
    actions.push({
      target,
      kind: "skill",
      path: skillPath,
      status,
      detail: `Installed veriloop SKILL.md (${scope} scope).`,
    });
  };

  for (const target of targets) {
    if (target === "agents" || target === "antigravity") {
      await ensureSkill(target, join(baseRoot, ".agents", "skills", "veriloop", "SKILL.md"));
      if (target === "antigravity" && withMcp) {
        actions.push({
          target: "antigravity",
          kind: "note",
          status: "instruction",
          detail:
            'Optional MCP: add "veriloop": { "command": "npx", "args": ["-y", "veriloop", "mcp"] } in your MCP config.',
        });
      }
      continue;
    }

    if (target === "claude") {
      await ensureSkill("claude", join(baseRoot, ".claude", "skills", "veriloop", "SKILL.md"));
      if (withMcp) {
        if (scope === "project") {
          const mcpPath = join(repo, ".mcp.json");
          const status = await mergeJsonFile(mcpPath, (cur) => mergeMcpServers(cur, "mcpServers"), dryRun);
          actions.push({
            target: "claude",
            kind: "mcp",
            path: mcpPath,
            status,
            detail: "Registered optional veriloop MCP server in project .mcp.json.",
          });
        } else {
          actions.push({
            target: "claude",
            kind: "note",
            status: "instruction",
            detail: "Optional MCP: `claude mcp add veriloop -- npx -y veriloop mcp`.",
          });
        }
      } else {
        actions.push({
          target: "claude",
          kind: "note",
          status: "instruction",
          detail:
            "For native SessionStart / UserPromptSubmit / Stop hooks run `claude plugin install veriloopdotfun/veriloop`.",
        });
      }
      continue;
    }

    if (target === "cursor") {
      await ensureSkill("cursor", join(baseRoot, ".cursor", "skills", "veriloop", "SKILL.md"));
      const hooksPath = join(baseRoot, ".cursor", "hooks.json");
      const hooksStatus = await mergeJsonFile(hooksPath, mergeCursorHooks, dryRun);
      actions.push({
        target: "cursor",
        kind: "hooks",
        path: hooksPath,
        status: hooksStatus,
        detail: `Wired Cursor sessionStart / beforeSubmitPrompt / stop hooks (${scope} scope).`,
      });
      if (withMcp) {
        const mcpPath = join(baseRoot, ".cursor", "mcp.json");
        const mcpStatus = await mergeJsonFile(mcpPath, (cur) => mergeMcpServers(cur, "mcpServers"), dryRun);
        actions.push({
          target: "cursor",
          kind: "mcp",
          path: mcpPath,
          status: mcpStatus,
          detail: `Registered optional veriloop MCP server in ${scope} Cursor mcp.json.`,
        });
      }
      continue;
    }

    if (target === "codex") {
      await ensureSkill("codex", join(baseRoot, ".codex", "skills", "veriloop", "SKILL.md"));
      if (withMcp) {
        actions.push({
          target: "codex",
          kind: "note",
          status: "instruction",
          detail: "Optional MCP: `codex mcp add veriloop -- npx -y veriloop mcp`.",
        });
      }
      continue;
    }

    if (target === "opencode") {
      await ensureSkill("opencode", join(baseRoot, ".agents", "skills", "veriloop", "SKILL.md"));
      if (withMcp) {
        const cfgPath =
          scope === "project"
            ? join(repo, "opencode.json")
            : join(home, ".config", "opencode", "opencode.json");
        const status = await mergeJsonFile(cfgPath, (cur) => mergeMcpServers(cur, "mcp"), dryRun);
        actions.push({
          target: "opencode",
          kind: "mcp",
          path: cfgPath,
          status,
          detail: `Registered optional local MCP server in ${scope} opencode.json.`,
        });
      }
      continue;
    }

    if (target === "gemini") {
      await ensureSkill("gemini", join(baseRoot, ".agents", "skills", "veriloop", "SKILL.md"));
      if (withMcp) {
        const cfgPath = join(baseRoot, ".gemini", "settings.json");
        const status = await mergeJsonFile(cfgPath, (cur) => mergeMcpServers(cur, "mcpServers"), dryRun);
        actions.push({
          target: "gemini",
          kind: "mcp",
          path: cfgPath,
          status,
          detail: `Registered optional veriloop MCP server in ${scope} Gemini CLI settings.json.`,
        });
      }
      continue;
    }

    if (target === "windsurf") {
      await ensureSkill("windsurf", join(baseRoot, ".agents", "skills", "veriloop", "SKILL.md"));
      if (withMcp) {
        const cfgPath =
          scope === "project"
            ? join(repo, ".windsurf", "mcp.json")
            : join(home, ".codeium", "windsurf", "mcp_config.json");
        const status = await mergeJsonFile(cfgPath, (cur) => mergeMcpServers(cur, "mcpServers"), dryRun);
        actions.push({
          target: "windsurf",
          kind: "mcp",
          path: cfgPath,
          status,
          detail: `Registered optional veriloop MCP server in ${scope} Windsurf MCP config.`,
        });
      }
      continue;
    }

    if (target === "agents-md") {
      actions.push(await installAgentsMdBlock(repo, dryRun));
      continue;
    }

    if (target === "git") {
      actions.push(await installGitPrePushHook(repo, dryRun));
    }
  }

  return {
    agent: options.agent,
    scope,
    dryRun,
    actions,
  };
}
