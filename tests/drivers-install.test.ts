import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseAgentDriver, resolveAgentDriver, runAgentPrompt } from "../src/agents/drivers.js";
import { runInstall } from "../src/install/installer.js";
import { buildTraceExtractionPrompt, extractFromTracesWithAgent } from "../src/skills/trace-extract.js";
import type { TraceAnalysisReport } from "../src/skills/trace-analyze.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Multi-agent drivers and universal installer", () => {
  it("parses and resolves drivers cleanly and pipes quotes/multiline prompts via custom stdin", async () => {
    expect(parseAgentDriver("codex")).toBe("codex");
    expect(parseAgentDriver("opencode")).toBe("opencode");
    expect(parseAgentDriver("gemini")).toBe("gemini");
    expect(() => parseAgentDriver("unknown-agent")).toThrow();
    expect(resolveAgentDriver({ driver: "auto", agentCmd: "cat" })).toBe("custom");
    expect(resolveAgentDriver({ driver: "codex" })).toBe("codex");

    const prompt = "Line 1 with 'single' and \"double\" quotes\nLine 2 $HOME `backticks`";
    const res = await runAgentPrompt(prompt, {
      driver: "custom",
      agentCmd: "cat",
    });
    expect(res.ok).toBe(true);
    expect(res.driver).toBe("custom");
    expect(res.output).toBe(prompt);
  });

  it("installs Cursor skill and hooks cleanly by default (no MCP bloat), and merges MCP when --with-mcp is set", async () => {
    const fakeHome = await makeTempDir("veriloop-home-");
    const cursorDir = join(fakeHome, ".cursor");
    await runInstall({ agent: "cursor", scope: "user", homeDir: fakeHome, dryRun: true });
    expect(existsSync(join(cursorDir, "hooks.json"))).toBe(false);

    // Default install writes skill + hooks ONLY (no mcp.json created)
    const defaultRun = await runInstall({ agent: "cursor", scope: "user", homeDir: fakeHome });
    expect(defaultRun.actions.every((a) => a.status === "written")).toBe(true);
    expect(existsSync(join(cursorDir, "mcp.json"))).toBe(false);

    const hooks = JSON.parse(await readFile(join(cursorDir, "hooks.json"), "utf8"));
    expect(hooks.version).toBe(1);
    expect(hooks.hooks.stop[0].command).toContain("--format cursor");

    // Pre-populate existing MCP server to prove non-destructive JSON merge with --with-mcp
    await writeFile(
      join(cursorDir, "mcp.json"),
      JSON.stringify({ mcpServers: { existing: { command: "echo" } } }, null, 2),
      "utf8",
    );

    const withMcp = await runInstall({
      agent: "cursor",
      scope: "user",
      homeDir: fakeHome,
      withMcp: true,
    });
    expect(withMcp.actions.find((a) => a.kind === "mcp")?.status).toBe("written");

    const mcp = JSON.parse(await readFile(join(cursorDir, "mcp.json"), "utf8"));
    expect(mcp.mcpServers.existing).toEqual({ command: "echo" });
    expect(mcp.mcpServers.veriloop).toEqual({ command: "npx", args: ["-y", "veriloop", "mcp"] });

    // Second run is idempotent (unchanged)
    const second = await runInstall({
      agent: "cursor",
      scope: "user",
      homeDir: fakeHome,
      withMcp: true,
    });
    expect(second.actions.every((a) => a.status === "unchanged")).toBe(true);
  });

  it("installs skills across all agents and Git pre-push hook (with optional --with-mcp)", async () => {
    const fakeHome = await makeTempDir("veriloop-home-all-");
    const repo = await makeTempDir("veriloop-git-hook-");
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });

    const allReport = await runInstall({
      agent: "all",
      scope: "user",
      homeDir: fakeHome,
      withMcp: true,
    });
    expect(allReport.actions.length).toBeGreaterThanOrEqual(8);
    expect(existsSync(join(fakeHome, ".agents", "skills", "veriloop", "SKILL.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".claude", "skills", "veriloop", "SKILL.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".codex", "skills", "veriloop", "SKILL.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".cursor", "skills", "veriloop", "SKILL.md"))).toBe(true);

    const opencodeCfg = JSON.parse(
      await readFile(join(fakeHome, ".config", "opencode", "opencode.json"), "utf8"),
    );
    expect(opencodeCfg.mcp.veriloop.type).toBe("local");

    const geminiCfg = JSON.parse(await readFile(join(fakeHome, ".gemini", "settings.json"), "utf8"));
    expect(geminiCfg.mcpServers.veriloop.command).toBe("npx");

    const gitReport = await runInstall({ agent: "git", repoPath: repo });
    expect(gitReport.actions[0]?.status).toBe("written");
    const prePush = join(repo, ".git", "hooks", "pre-push");
    const content = await readFile(prePush, "utf8");
    expect(content).toContain("veriloop hook stop-gate --format generic");
    expect((statSync(prePush).mode & 0o111) !== 0).toBe(true);
  });

  it("supports --format cursor and --format generic exit codes on stop-gate CLI", async () => {
    const cliPath = resolve("dist/cli.js");
    if (!existsSync(cliPath)) return;

    const repo = await makeTempDir("veriloop-fmt-");
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@veriloop.local"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Veriloop Test"], { cwd: repo });
    await writeFile(join(repo, "index.ts"), "export const a = 1;\n", "utf8");
    await writeFile(
      join(repo, "veriloop.json"),
      JSON.stringify({
        name: "fmt-demo",
        checks: [{ id: "ok", tier: "static", command: "exit 0" }],
      }),
      "utf8",
    );
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

    // Edit code without running verify
    await writeFile(join(repo, "index.ts"), "export const a = 2;\n", "utf8");

    const cursorRes = spawnSync(
      process.execPath,
      [cliPath, "hook", "stop-gate", "--format", "cursor"],
      {
        input: JSON.stringify({ workspace_roots: [repo] }),
        encoding: "utf8",
      },
    );
    expect(cursorRes.status).toBe(0);
    const cursorJson = JSON.parse(cursorRes.stdout);
    expect(cursorJson.followup_message).toContain("veriloop stop-gate 1/3");

    const genericBlock = spawnSync(
      process.execPath,
      [cliPath, "hook", "stop-gate", "--format", "generic", "--cwd", repo],
      { encoding: "utf8" },
    );
    expect(genericBlock.status).toBe(1);
    const genericJson = JSON.parse(genericBlock.stdout);
    expect(genericJson.ok).toBe(false);
    expect(genericJson.action).toBe("block");

    // Verify then confirm generic exits 0
    const verifyRes = spawnSync(process.execPath, [cliPath, "verify", repo, "--tier", "static"], {
      encoding: "utf8",
    });
    expect(verifyRes.status).toBe(0);

    const genericPass = spawnSync(
      process.execPath,
      [cliPath, "hook", "stop-gate", "--format", "generic", "--cwd", repo],
      { encoding: "utf8" },
    );
    expect(genericPass.status).toBe(0);
    expect(JSON.parse(genericPass.stdout).ok).toBe(true);
  });

  it("installs AGENTS.md verification block idempotently and runs BYOA trace extraction", async () => {
    const repo = await makeTempDir("veriloop-agents-md-");
    await writeFile(join(repo, "AGENTS.md"), "# Team Rules\n\nKeep PRs small.\n", "utf8");

    const first = await runInstall({ agent: "agents-md", repoPath: repo });
    expect(first.actions[0]?.status).toBe("written");
    const content = await readFile(join(repo, "AGENTS.md"), "utf8");
    expect(content).toContain("Keep PRs small.");
    expect(content).toContain("<!-- veriloop:start -->");
    expect(content).toContain("veriloop verify");

    const second = await runInstall({ agent: "agents-md", repoPath: repo });
    expect(second.actions[0]?.status).toBe("unchanged");

    const mockReport: TraceAnalysisReport = {
      provider: "local",
      sessionsAnalyzed: 2,
      totalSpans: 14,
      errorSpans: 3,
      skillsUsedCounts: { "verify-web": 1 },
      missedTriggers: [
        {
          traceId: "t1",
          sourceFile: "session-1.jsonl",
          turnIndex: 0,
          promptPreview: "fix hardcoded hex color in Button.tsx",
          suggestedSkill: "design-tokens",
          confidence: 0.82,
          provider: "local",
        },
      ],
      corrections: [
        {
          traceId: "t1",
          sourceFile: "session-1.jsonl",
          turnIndex: 2,
          textPreview: "No, do not hardcode hex colors, always run pnpm check:ui first",
          confidence: 0.9,
        },
      ],
      trustPyramidSuggestions: [],
      traces: [],
    };

    const prompt = buildTraceExtractionPrompt(mockReport);
    expect(prompt).toContain("Corrections-as-Code");
    expect(prompt).toContain("do not hardcode hex colors");
    expect(prompt).toContain("design-tokens");

    const res = await extractFromTracesWithAgent(mockReport, {
      driver: "custom",
      agentCmd: "cat",
    });
    expect(res.ok).toBe(true);
    expect(res.driver).toBe("custom");
    expect(res.markdown).toContain("do not hardcode hex colors");
  });
});
