/**
 * Zero-dependency Model Context Protocol (MCP) stdio server (`veriloop mcp`).
 *
 * Works across Claude Code, Codex CLI, Cursor, Windsurf, OpenCode, Gemini CLI,
 * Antigravity, Zed, and any MCP-compatible coding agent.
 *
 * Strictly writes ONLY valid JSON-RPC 2.0 frames to stdout.
 */

import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { runFleet } from "../fleet/runner.js";
import { scanInstalledSkills } from "../hooks/common.js";
import { discoverSkillsInDir, type DiscoveredSkill } from "../skills/frontmatter.js";
import { lintSkills } from "../skills/lint.js";
import { readDecisionRows } from "../verifier/decisions-log.js";
import { runSetup } from "../verifier/loop.js";
import { buildIsolatedEnv } from "../verifier/ports.js";
import { runDoctor, runVerification } from "../verifier/runner.js";
import { loadVerifierConfig, type CheckTier } from "../verifier/schema.js";
import { resolveStateDir } from "../verifier/state.js";

const SERVER_NAME = "veriloop";
const SERVER_VERSION = "0.2.0";
const SUPPORTED_PROTOCOLS = new Set(["2025-03-26", "2024-11-05"]);

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "veriloop_doctor",
    description:
      "Run fast read-only environment readiness checks (doctor[]) for a repo or git worktree before making edits.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Target repo or worktree path (default: cwd)" },
        config: { type: "string", description: "Optional path to veriloop.json or preset" },
      },
    },
  },
  {
    name: "veriloop_setup",
    description:
      "Run deterministic setup[] steps from veriloop.json and re-verify doctor readiness (0 LLM tokens).",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Target repo or worktree path (default: cwd)" },
        config: { type: "string", description: "Optional path to veriloop.json or preset" },
        readOnly: {
          type: "boolean",
          description: "Store state/evidence externally under ~/.veriloop",
        },
      },
    },
  },
  {
    name: "veriloop_verify",
    description:
      "Run parallel verification checks (static | unit | runtime | all), capture logs, write git diff fingerprint receipt (last-receipt.json), and append to decisions.tsv.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Target repo or worktree path (default: cwd)" },
        config: { type: "string", description: "Optional path to veriloop.json or preset" },
        tier: {
          type: "string",
          enum: ["static", "unit", "runtime", "all"],
          description: "Verification tier (default: static)",
        },
        concurrency: { type: "number", description: "Parallel checks per pass (default: 4)" },
        checks: {
          type: "array",
          items: { type: "string" },
          description: "Optional subset of check IDs to execute",
        },
        runSetup: { type: "boolean", description: "Run setup[] steps before checks" },
        readOnly: {
          type: "boolean",
          description: "Store state/evidence externally under ~/.veriloop",
        },
      },
    },
  },
  {
    name: "veriloop_fleet",
    description:
      "Auto-discover all git worktrees for a repo and verify them concurrently on deterministic isolated ports without polluting target worktrees.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Git repository root for worktree discovery" },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Optional explicit worktree paths instead of auto-discovery",
        },
        config: { type: "string", description: "Optional path to veriloop.json or preset" },
        tier: {
          type: "string",
          enum: ["static", "unit", "runtime", "all"],
          description: "Verification tier (default: static)",
        },
        concurrency: { type: "number", description: "Parallel worktrees (default: 3)" },
        checkConcurrency: {
          type: "number",
          description: "Parallel checks per worktree (default: 4)",
        },
      },
    },
  },
  {
    name: "veriloop_decisions",
    description: "Read recent audit rows from decisions.tsv for a repo or worktree.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Target repo or worktree path (default: cwd)" },
        limit: { type: "number", description: "Maximum rows to return (default: 25)" },
      },
    },
  },
  {
    name: "veriloop_lint_skills",
    description:
      "Lint installed SKILL.md files across ~/.agents/skills, ~/.claude/skills, ~/.cursor/skills, ~/.codex/skills, or explicit directories for >200-char truncation, missing triggers, and MinHash overlaps.",
    inputSchema: {
      type: "object",
      properties: {
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Optional explicit skill directories to lint",
        },
        maxDesc: {
          type: "number",
          description: "Max description chars before warning (default: 200)",
        },
      },
    },
  },
];

function asTier(raw: unknown): CheckTier | "all" {
  if (raw === "static" || raw === "unit" || raw === "runtime" || raw === "all") return raw;
  return "static";
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined;
}

function asNumber(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;
}

function asStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  return out.length > 0 ? out : undefined;
}

async function executeMcpTool(
  name: string,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  try {
    if (name === "veriloop_doctor") {
      const absRepo = resolve(asString(args.repo) ?? process.cwd());
      const { config } = await loadVerifierConfig(absRepo, asString(args.config));
      const { env, allocation } = buildIsolatedEnv({
        worktreePath: absRepo,
        artifactDir: absRepo,
        portBase: config.portBase,
        portSpan: config.portSpan,
      });
      const res = await runDoctor(absRepo, config, env);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { project: config.name, worktree: absRepo, port: allocation.port, ...res },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === "veriloop_setup") {
      const absRepo = resolve(asString(args.repo) ?? process.cwd());
      const { config, isExternalConfig } = await loadVerifierConfig(absRepo, asString(args.config));
      const res = await runSetup({
        repoPath: absRepo,
        config,
        isExternalConfig,
        readOnlyRepo: Boolean(args.readOnly),
      });
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    }

    if (name === "veriloop_verify") {
      const absRepo = resolve(asString(args.repo) ?? process.cwd());
      const { config, isExternalConfig } = await loadVerifierConfig(absRepo, asString(args.config));
      const receipt = await runVerification({
        repoPath: absRepo,
        config,
        isExternalConfig,
        readOnlyRepo: Boolean(args.readOnly),
        tier: asTier(args.tier),
        concurrency: asNumber(args.concurrency, 4),
        runSetup: Boolean(args.runSetup),
        checkIds: asStringArray(args.checks),
      });
      return { content: [{ type: "text", text: JSON.stringify(receipt, null, 2) }] };
    }

    if (name === "veriloop_fleet") {
      const explicitPaths = asStringArray(args.paths);
      const repoArg = asString(args.repo);
      const anchorRepo = resolve(repoArg ?? explicitPaths?.[0] ?? process.cwd());
      const { config, isExternalConfig } = await loadVerifierConfig(
        anchorRepo,
        asString(args.config),
      );
      const report = await runFleet({
        repoPath: repoArg ? resolve(repoArg) : explicitPaths ? undefined : anchorRepo,
        paths: explicitPaths,
        config,
        isExternalConfig,
        tier: asTier(args.tier),
        concurrency: asNumber(args.concurrency, 3),
        checkConcurrency: asNumber(args.checkConcurrency, 4),
      });
      return { content: [{ type: "text", text: JSON.stringify(report, null, 2) }] };
    }

    if (name === "veriloop_decisions") {
      const absRepo = resolve(asString(args.repo) ?? process.cwd());
      const tsvPath = join(resolveStateDir(absRepo), "decisions.tsv");
      if (!existsSync(tsvPath)) {
        return {
          content: [{ type: "text", text: JSON.stringify({ file: tsvPath, rows: [] }, null, 2) }],
        };
      }
      const rows = await readDecisionRows(tsvPath, asNumber(args.limit, 25));
      return {
        content: [{ type: "text", text: JSON.stringify({ file: tsvPath, rows }, null, 2) }],
      };
    }

    if (name === "veriloop_lint_skills") {
      const explicitPaths = asStringArray(args.paths);
      let skills: DiscoveredSkill[];
      if (explicitPaths && explicitPaths.length > 0) {
        const collected: DiscoveredSkill[] = [];
        for (const p of explicitPaths) {
          collected.push(...(await discoverSkillsInDir(p)));
        }
        const dedup = new Map<string, DiscoveredSkill>();
        for (const s of collected) {
          let canonical = s.filePath;
          try {
            canonical = realpathSync(s.filePath);
          } catch {
            // keep original
          }
          if (!dedup.has(canonical)) dedup.set(canonical, s);
        }
        skills = [...dedup.values()];
      } else {
        skills = await scanInstalledSkills({ cwd: process.cwd(), includeUserDirs: true });
      }
      const report = lintSkills(skills, {
        maxDescriptionChars: asNumber(args.maxDesc, 200),
      });
      return { content: [{ type: "text", text: JSON.stringify(report, null, 2) }] };
    }

    return {
      isError: true,
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
    };
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: err instanceof Error ? err.message : String(err),
        },
      ],
    };
  }
}

/**
 * Pure JSON-RPC 2.0 handler for MCP messages. Returns `null` for notifications.
 */
export async function handleMcpRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
  const id = req.id ?? null;

  // Notifications have no id and expect no response.
  if (req.id === undefined && req.method.startsWith("notifications/")) {
    return null;
  }

  if (req.method === "initialize") {
    const requested = asString(req.params?.protocolVersion);
    const protocolVersion =
      requested && SUPPORTED_PROTOCOLS.has(requested) ? requested : "2024-11-05";
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      },
    };
  }

  if (req.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (req.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOLS },
    };
  }

  if (req.method === "tools/call") {
    const toolName = asString(req.params?.name);
    if (!toolName) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Missing required params.name" },
      };
    }
    const toolArgs =
      req.params?.arguments && typeof req.params.arguments === "object"
        ? (req.params.arguments as Record<string, unknown>)
        : {};
    const toolResult = await executeMcpTool(toolName, toolArgs);
    return { jsonrpc: "2.0", id, result: toolResult };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  };
}

/**
 * Start the MCP stdio loop (supports standard newline-delimited JSON-RPC framing).
 */
export function startMcpServer(): Promise<void> {
  return new Promise((resolveDone) => {
    let buffer = "";
    let pending = 0;
    let ended = false;

    const maybeFinish = () => {
      if (ended && pending === 0) resolveDone();
    };

    const dispatchRaw = (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed) return;
      let msg: JsonRpcRequest;
      try {
        msg = JSON.parse(trimmed) as JsonRpcRequest;
      } catch {
        const errResp: JsonRpcResponse = {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        };
        process.stdout.write(`${JSON.stringify(errResp)}\n`);
        return;
      }

      pending++;
      handleMcpRequest(msg)
        .then((resp) => {
          if (resp) {
            process.stdout.write(`${JSON.stringify(resp)}\n`);
          }
        })
        .catch((err) => {
          if (msg.id !== undefined) {
            const errResp: JsonRpcResponse = {
              jsonrpc: "2.0",
              id: msg.id ?? null,
              error: {
                code: -32603,
                message: err instanceof Error ? err.message : String(err),
              },
            };
            process.stdout.write(`${JSON.stringify(errResp)}\n`);
          }
        })
        .finally(() => {
          pending--;
          maybeFinish();
        });
    };

    const drainBuffer = () => {
      while (buffer.length > 0) {
        // Support optional LSP-style Content-Length framing if a client sends it.
        if (buffer.startsWith("Content-Length:")) {
          const sepIdx = buffer.indexOf("\r\n\r\n");
          if (sepIdx === -1) return;
          const header = buffer.slice(0, sepIdx);
          const match = header.match(/Content-Length:\s*(\d+)/i);
          if (!match) {
            buffer = buffer.slice(sepIdx + 4);
            continue;
          }
          const len = Number(match[1]);
          const bodyStart = sepIdx + 4;
          if (Buffer.byteLength(buffer.slice(bodyStart), "utf8") < len) return;
          const bodyBuf = Buffer.from(buffer.slice(bodyStart), "utf8");
          const msgStr = bodyBuf.subarray(0, len).toString("utf8");
          buffer = bodyBuf.subarray(len).toString("utf8");
          dispatchRaw(msgStr);
          continue;
        }

        const nlIdx = buffer.indexOf("\n");
        if (nlIdx === -1) return;
        const line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        dispatchRaw(line);
      }
    };

    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      drainBuffer();
    });
    process.stdin.on("end", () => {
      if (buffer.trim()) dispatchRaw(buffer);
      ended = true;
      maybeFinish();
    });
    process.stdin.resume();
  });
}
