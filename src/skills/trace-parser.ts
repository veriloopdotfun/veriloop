/**
 * Standalone local agent trace parser for Claude Code and Codex JSONL sessions.
 * Zero DB or web-framework dependencies.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export type LocalRuntime = "codex" | "claude-code";

export interface TraceParserOptions {
  maxSpans?: number;
  includeContent?: boolean;
}

export interface ParsedSpan {
  spanId: string;
  name: string;
  spanType: "tool_call" | "generation" | "other";
  status: "running" | "success" | "error" | "cancelled";
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  spanData?: Record<string, unknown>;
  errorMessage?: string;
}

export interface ParsedTrace {
  traceId: string;
  name: string;
  taskDescription?: string;
  sessionId?: string;
  runtime: LocalRuntime;
  status: "success" | "error";
  startedAt?: string;
  completedAt?: string;
  totalDurationMs?: number;
  totalInputTokens?: number;
  totalOutputTokens?: number;
  userMessages: string[];
  skillsUsed: string[];
  spans: ParsedSpan[];
  metadata: {
    sourceFile: string;
    cwd: string;
    originalSpanCount: number;
    truncatedSpanCount: number;
  };
}

interface ParsedJsonLine {
  timestamp?: string;
  type?: string;
  payload?: Record<string, unknown>;
  message?: Record<string, unknown>;
  sessionId?: string;
  cwd?: string;
}

const DEFAULT_MAX_SPANS = 400;

export function detectTraceRuntime(raw: string): LocalRuntime {
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as ParsedJsonLine;
      if (obj.type === "session_meta" || obj.type === "turn_context" || obj.payload) {
        return "codex";
      }
      if (obj.message || obj.sessionId) {
        return "claude-code";
      }
    } catch {
      continue;
    }
  }
  return "claude-code";
}

export async function parseLocalAgentTraceFile(
  filePath: string,
  runtime: LocalRuntime | "auto" = "auto",
  options: TraceParserOptions = {},
): Promise<ParsedTrace> {
  const raw = await readFile(filePath, "utf8");
  const resolvedRuntime = runtime === "auto" ? detectTraceRuntime(raw) : runtime;
  return resolvedRuntime === "codex"
    ? parseCodexSessionJsonl(raw, filePath, options)
    : parseClaudeCodeSessionJsonl(raw, filePath, options);
}

export function parseCodexSessionJsonl(
  raw: string,
  sourcePath = "codex-session.jsonl",
  options: TraceParserOptions = {},
): ParsedTrace {
  const records = parseJsonl(raw);
  const maxSpans = options.maxSpans ?? DEFAULT_MAX_SPANS;
  const spansById = new Map<string, ParsedSpan>();
  const orderedSpanIds: string[] = [];
  const userMessages: string[] = [];
  const skillsUsed = new Set<string>();

  let traceId = stableTraceId("codex", sourcePath);
  let startedAt: string | undefined;
  let completedAt: string | undefined;
  let taskDescription: string | undefined;
  let cwd: string | undefined;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let sawError = false;

  for (const record of records) {
    const timestamp = asString(record.timestamp);
    if (timestamp) {
      startedAt = minIso(startedAt, timestamp);
      completedAt = maxIso(completedAt, timestamp);
    }

    const payload = record.payload || {};
    const payloadType = asString(payload.type);

    if (record.type === "session_meta") {
      traceId = asString(payload.id) || traceId;
      cwd = asString(payload.cwd) || cwd;
    }

    if (record.type === "turn_context") {
      traceId = asString(payload.trace_id) || traceId;
      cwd = asString(payload.cwd) || cwd;
    }

    if (payloadType === "user_message" || isUserResponseItem(payload)) {
      const text = extractAnyText(payload.message ?? payload.content);
      const cleaned = sanitizeDescription(text);
      if (cleaned && isLikelyUserTask(cleaned)) {
        userMessages.push(cleaned);
        taskDescription = chooseTaskDescription(taskDescription, cleaned);
      }
    }

    if (payloadType === "token_count") {
      const tokenCount = readTokenCount(payload);
      totalInputTokens += tokenCount.input;
      totalOutputTokens += tokenCount.output;
    }

    if (payloadType === "function_call" || payloadType === "custom_tool_call") {
      const callId =
        asString(payload.call_id) || stableTraceId("codex-call", JSON.stringify(payload));
      const toolName = asString(payload.name) || payloadType;
      const argsStr =
        typeof payload.arguments === "string"
          ? payload.arguments
          : JSON.stringify(payload.arguments ?? "");
      extractSkillReadsFromText(argsStr, skillsUsed);

      const span = upsertSpan(spansById, orderedSpanIds, callId, {
        spanId: callId,
        name: `codex:${toolName}`,
        spanType: "tool_call",
        status: "running",
        startedAt: timestamp || new Date().toISOString(),
        spanData: {
          toolName,
          argumentPreview: preview(payload.arguments, options.includeContent),
        },
      });
      span.startedAt = minIso(span.startedAt, timestamp) || span.startedAt;
    }

    if (payloadType === "exec_command_end") {
      const callId =
        asString(payload.call_id) || stableTraceId("codex-exec", JSON.stringify(payload));
      const command = redact(
        extractCommand(payload.command) || extractCommand(payload.parsed_cmd) || "",
      );
      extractSkillReadsFromText(command, skillsUsed);
      const exitCode = typeof payload.exit_code === "number" ? payload.exit_code : undefined;
      const durationMs = durationToMs(payload.duration);
      const span = upsertSpan(spansById, orderedSpanIds, callId, {
        spanId: callId,
        name: command ? `shell: ${truncate(command, 120)}` : "shell command",
        spanType: "tool_call",
        status: exitCode === 0 ? "success" : "error",
        startedAt: timestamp || new Date().toISOString(),
      });
      span.name = command ? `shell: ${truncate(command, 120)}` : span.name;
      span.status = exitCode === 0 ? "success" : "error";
      span.completedAt = timestamp || span.completedAt;
      span.durationMs = durationMs ?? span.durationMs;
      span.spanData = {
        ...(span.spanData || {}),
        toolName: "exec_command",
        command,
        cwd: redact(asString(payload.cwd) || cwd || ""),
        exitCode,
      };
      if (exitCode && exitCode !== 0) sawError = true;
    }

    if (payloadType === "patch_apply_end") {
      const callId =
        asString(payload.call_id) ||
        stableTraceId("codex-patch", `${timestamp}-${orderedSpanIds.length}`);
      const status =
        payload.status === "failed" || payload.success === false ? "error" : "success";
      upsertSpan(spansById, orderedSpanIds, callId, {
        spanId: callId,
        name: "apply_patch",
        spanType: "tool_call",
        status,
        startedAt: timestamp || new Date().toISOString(),
        completedAt: timestamp,
        spanData: { toolName: "apply_patch" },
      });
      if (status === "error") sawError = true;
    }

    if (payloadType === "error") {
      sawError = true;
    }
  }

  const allSpans = orderedSpanIds.map((id) => spansById.get(id)!).filter(Boolean);
  const selectedSpans = allSpans.slice(0, maxSpans);

  return {
    traceId,
    name: buildTraceName("Codex", taskDescription),
    taskDescription: sanitizeDescription(taskDescription),
    runtime: "codex",
    status: sawError ? "error" : "success",
    startedAt,
    completedAt,
    totalDurationMs: diffMs(startedAt, completedAt),
    totalInputTokens: totalInputTokens || undefined,
    totalOutputTokens: totalOutputTokens || undefined,
    userMessages,
    skillsUsed: [...skillsUsed],
    spans: selectedSpans,
    metadata: {
      sourceFile: basename(sourcePath),
      cwd: redact(cwd || ""),
      originalSpanCount: allSpans.length,
      truncatedSpanCount: Math.max(0, allSpans.length - selectedSpans.length),
    },
  };
}

export function parseClaudeCodeSessionJsonl(
  raw: string,
  sourcePath = "claude-session.jsonl",
  options: TraceParserOptions = {},
): ParsedTrace {
  const records = parseJsonl(raw);
  const maxSpans = options.maxSpans ?? DEFAULT_MAX_SPANS;
  const spansById = new Map<string, ParsedSpan>();
  const orderedSpanIds: string[] = [];
  const userMessages: string[] = [];
  const skillsUsed = new Set<string>();

  let traceId = stableTraceId("claude", sourcePath);
  let sessionId: string | undefined;
  let startedAt: string | undefined;
  let completedAt: string | undefined;
  let taskDescription: string | undefined;
  let cwd: string | undefined;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let sawError = false;

  for (const record of records) {
    const timestamp = asString(record.timestamp);
    if (timestamp) {
      startedAt = minIso(startedAt, timestamp);
      completedAt = maxIso(completedAt, timestamp);
    }

    sessionId = asString(record.sessionId) || sessionId;
    cwd = asString(record.cwd) || cwd;
    if (sessionId) traceId = sessionId;

    const message = record.message || {};
    const role = asString(message.role);
    const content = message.content;

    if (role === "user") {
      // Ignore tool_result-only user records
      const hasOnlyToolResults =
        Array.isArray(content) &&
        content.length > 0 &&
        content.every(
          (item) => item && typeof item === "object" && (item as { type?: string }).type === "tool_result",
        );
      if (!hasOnlyToolResults) {
        const text = extractAnyText(content);
        const cleaned = sanitizeDescription(text);
        if (cleaned && isLikelyUserTask(cleaned)) {
          userMessages.push(cleaned);
          taskDescription = chooseTaskDescription(taskDescription, cleaned);
        }
      }
    }

    const usage = message.usage as Record<string, unknown> | undefined;
    if (usage) {
      totalInputTokens +=
        numberValue(usage.input_tokens) +
        numberValue(usage.cache_creation_input_tokens) +
        numberValue(usage.cache_read_input_tokens);
      totalOutputTokens += numberValue(usage.output_tokens);
    }

    if (Array.isArray(content)) {
      for (const item of content) {
        if (!item || typeof item !== "object") continue;
        const block = item as Record<string, unknown>;
        if (block.type === "tool_use") {
          const toolId =
            asString(block.id) || stableTraceId("claude-tool", JSON.stringify(block));
          const toolName = asString(block.name) || "tool";
          const input = block.input as Record<string, unknown> | undefined;

          if (toolName === "Skill" && typeof input?.skill === "string") {
            skillsUsed.add(input.skill.split(":").at(-1)!.toLowerCase());
          }
          if (typeof input?.file_path === "string") {
            extractSkillReadsFromText(input.file_path, skillsUsed);
          }

          const command =
            toolName === "Bash" ? redact(extractCommand(input?.command) || "") : "";
          upsertSpan(spansById, orderedSpanIds, toolId, {
            spanId: toolId,
            name: command ? `bash: ${truncate(command, 120)}` : `claude:${toolName}`,
            spanType: "tool_call",
            status: "running",
            startedAt: timestamp || new Date().toISOString(),
            spanData: {
              toolName,
              inputPreview: preview(input, options.includeContent),
            },
          });
        }

        if (block.type === "tool_result") {
          const toolId =
            asString(block.tool_use_id) || stableTraceId("claude-result", JSON.stringify(block));
          const isError = block.is_error === true;
          const span = upsertSpan(spansById, orderedSpanIds, toolId, {
            spanId: toolId,
            name: "tool_result",
            spanType: "tool_call",
            status: isError ? "error" : "success",
            startedAt: timestamp || new Date().toISOString(),
          });
          span.status = isError ? "error" : "success";
          span.completedAt = timestamp || span.completedAt;
          span.durationMs = diffMs(span.startedAt, span.completedAt) ?? span.durationMs;
          if (isError) sawError = true;
        }
      }
    }
  }

  const allSpans = orderedSpanIds.map((id) => spansById.get(id)!).filter(Boolean);
  const selectedSpans = allSpans.slice(0, maxSpans);

  return {
    traceId,
    name: buildTraceName("Claude Code", taskDescription),
    taskDescription: sanitizeDescription(taskDescription),
    sessionId,
    runtime: "claude-code",
    status: sawError ? "error" : "success",
    startedAt,
    completedAt,
    totalDurationMs: diffMs(startedAt, completedAt),
    totalInputTokens: totalInputTokens || undefined,
    totalOutputTokens: totalOutputTokens || undefined,
    userMessages,
    skillsUsed: [...skillsUsed],
    spans: selectedSpans,
    metadata: {
      sourceFile: basename(sourcePath),
      cwd: redact(cwd || ""),
      originalSpanCount: allSpans.length,
      truncatedSpanCount: Math.max(0, allSpans.length - selectedSpans.length),
    },
  };
}

function extractSkillReadsFromText(text: string, into: Set<string>): void {
  const re = /(?:\.claude|\.agents|\.cursor|\.pi)\/skills\/([a-zA-Z0-9._-]+)\//g;
  for (const m of text.matchAll(re)) {
    if (m[1]) into.add(m[1].toLowerCase());
  }
}

function parseJsonl(raw: string): ParsedJsonLine[] {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as ParsedJsonLine];
      } catch {
        return [];
      }
    });
}

function upsertSpan(
  spansById: Map<string, ParsedSpan>,
  orderedSpanIds: string[],
  id: string,
  fallback: ParsedSpan,
): ParsedSpan {
  const existing = spansById.get(id);
  if (existing) return existing;
  spansById.set(id, fallback);
  orderedSpanIds.push(id);
  return fallback;
}

function isUserResponseItem(payload: Record<string, unknown>) {
  return payload.type === "message" && payload.role === "user";
}

function extractAnyText(value: unknown): string | undefined {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => {
        if (typeof item === "string") return item;
        if (!item || typeof item !== "object") return "";
        const record = item as Record<string, unknown>;
        if (record.type === "tool_result") return "";
        return asString(record.text) || asString(record.content) || "";
      })
      .filter(Boolean);
    return parts.length > 0 ? redact(parts.join("\n")) : undefined;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return redact(
      asString(record.text) || asString(record.content) || asString(record.message) || "",
    );
  }
  return undefined;
}

function chooseTaskDescription(
  current: string | undefined,
  candidate: string | undefined,
): string | undefined {
  if (current && isLikelyUserTask(current)) return current;
  const cleaned = sanitizeDescription(candidate);
  if (!cleaned || !isLikelyUserTask(cleaned)) return current;
  return cleaned;
}

function isLikelyUserTask(value: string): boolean {
  const cleaned = value.trim();
  if (!cleaned) return false;
  const lower = cleaned.toLowerCase();
  if (lower.startsWith("# agents.md instructions")) return false;
  if (lower.startsWith("<environment_context>")) return false;
  if (lower.startsWith("<system-reminder")) return false;
  if (lower.startsWith("<task-notification")) return false;
  if (lower.startsWith("<codex_internal_context")) return false;
  if (lower.startsWith("<send_user_message_question_reply")) return false;
  if (lower.startsWith("<cross-session-message") || lower.startsWith("another claude session sent a message")) return false;
  if (lower.startsWith("<command-name>") || lower.startsWith("<local-command-")) return false;
  if (lower.includes("[system notification - not user input]")) return false;
  if (lower.includes("<instructions>") && lower.includes("agent guide")) return false;
  if (lower.startsWith("knowledge cutoff:")) return false;
  if (lower.startsWith("generate a short git branch name")) return false;
  if (lower.startsWith("name this chat from the user's first request")) return false;
  if (lower.startsWith("[cross-session idle notice]")) return false;
  if (lower.startsWith("this session is being continued from a previous conversation")) return false;
  return true;
}

function extractCommand(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const commands = value
      .map((item) => {
        if (typeof item === "string") return item;
        if (!item || typeof item !== "object") return "";
        const record = item as Record<string, unknown>;
        return asString(record.cmd) || asString(record.command) || "";
      })
      .filter(Boolean);
    return commands.length > 0 ? commands.join(" && ") : undefined;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return asString(record.cmd) || asString(record.command);
  }
  return undefined;
}

function readTokenCount(payload: Record<string, unknown>) {
  const info = (
    payload.info && typeof payload.info === "object" ? payload.info : payload
  ) as Record<string, unknown>;
  return {
    input:
      numberValue(info.input_tokens) ||
      numberValue(info.inputTokens) ||
      numberValue(info.total_input_tokens),
    output:
      numberValue(info.output_tokens) ||
      numberValue(info.outputTokens) ||
      numberValue(info.total_output_tokens),
  };
}

function durationToMs(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (!value || typeof value !== "object") return undefined;
  const duration = value as Record<string, unknown>;
  return (
    numberValue(duration.secs) * 1000 + Math.round(numberValue(duration.nanos) / 1_000_000)
  );
}

function preview(value: unknown, includeContent = false): string | undefined {
  if (!includeContent && typeof value === "string" && value.length > 240) {
    return redact(truncate(value, 240));
  }
  if (!includeContent && value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const safeRecord: Record<string, unknown> = {};
    for (const key of Object.keys(record).slice(0, 12)) {
      const val = record[key];
      safeRecord[key] = typeof val === "string" ? redact(truncate(val, 240)) : val;
    }
    return redact(JSON.stringify(safeRecord));
  }
  if (value === undefined) return undefined;
  return redact(
    truncate(
      typeof value === "string" ? value : JSON.stringify(value),
      includeContent ? 2000 : 500,
    ),
  );
}

function redact(value: string): string {
  return value
    .replace(/sk-or-v1-[A-Za-z0-9_-]+/g, "[REDACTED_OPENROUTER_KEY]")
    .replace(/sk-[A-Za-z0-9_-]{20,}/g, "[REDACTED_API_KEY]")
    .replace(/(authorization\s*:\s*bearer\s+)[^\s"']+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|token|secret|password)\s*[:=]\s*["']?)[^"'\s]+/gi, "$1[REDACTED]");
}

function sanitizeDescription(value: string | undefined): string | undefined {
  const cleaned = redact((value || "").replace(/\s+/g, " ").trim());
  return cleaned ? truncate(cleaned, 500) : undefined;
}

function buildTraceName(runtimeLabel: string, description: string | undefined): string {
  const cleaned = sanitizeDescription(description);
  if (!cleaned) return `${runtimeLabel} local session`;
  return `${runtimeLabel}: ${truncate(cleaned, 80)}`;
}

function stableTraceId(prefix: string, value: string) {
  return `${prefix}-${createHash("sha256").update(value).digest("hex").slice(0, 16)}`;
}

function minIso(a: string | undefined, b: string | undefined) {
  if (!b) return a;
  if (!a) return b;
  return Date.parse(b) < Date.parse(a) ? b : a;
}

function maxIso(a: string | undefined, b: string | undefined) {
  if (!b) return a;
  if (!a) return b;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

function diffMs(start: string | undefined, end: string | undefined): number | undefined {
  if (!start || !end) return undefined;
  const diff = Date.parse(end) - Date.parse(start);
  return Number.isFinite(diff) && diff >= 0 ? diff : undefined;
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}...`;
}

function basename(path: string): string {
  return path.split("/").filter(Boolean).at(-1) || path;
}
