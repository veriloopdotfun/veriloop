import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Command } from "commander";
import { parseAgentDriver } from "./agents/drivers.js";
import { readTypeSafeApiKeyFile } from "./decision/jev.js";
import type { DecisionProviderKind } from "./decision/types.js";
import { formatFleetTable, runFleet } from "./fleet/runner.js";
import {
  parseHookFormat,
  readHookStdin,
  resolveHookCwd,
  resolveHookPrompt,
  scanInstalledSkills,
} from "./hooks/common.js";
import { runPromptRouteHook } from "./hooks/prompt-route.js";
import { runSessionStartHook } from "./hooks/session-start.js";
import { runStopGateHook } from "./hooks/stop-gate.js";
import {
  INSTALL_AGENT_TARGETS,
  parseInstallAgent,
  runInstall,
} from "./install/installer.js";
import { startMcpServer } from "./mcp/server.js";
import { discoverSkillsInDir, type DiscoveredSkill } from "./skills/frontmatter.js";
import { lintSkills } from "./skills/lint.js";
import { loadSkillDirectory, runPairedProof } from "./skills/proof-runner.js";
import type { ProofTask } from "./skills/proof-types.js";
import { buildSbcExtractionPrompt } from "./skills/sbc.js";
import { analyzeTraces, parseTracePath } from "./skills/trace-analyze.js";
import { buildTraceExtractionPrompt, extractFromTracesWithAgent } from "./skills/trace-extract.js";
import type { LocalRuntime } from "./skills/trace-parser.js";
import { readDecisionRows } from "./verifier/decisions-log.js";
import { scaffoldVerifier } from "./verifier/init.js";
import {
  formatMetricsTerminal,
  loadVeriloopMetrics,
  renderMetricsHtmlReport,
} from "./verifier/metrics.js";
import { buildIsolatedEnv } from "./verifier/ports.js";
import { runDoctor, runVerification } from "./verifier/runner.js";
import { runBoundedLoop, runSetup } from "./verifier/loop.js";
import { loadVerifierConfig, type CheckTier } from "./verifier/schema.js";
import { resolveStateDir } from "./verifier/state.js";
import {
  parseSpatialSpec,
  runVisualCheck,
  type SpatialAssertionSpec,
} from "./verifier/visual.js";
import { runWatch } from "./verifier/watch.js";

const program = new Command();

program
  .name("veriloop")
  .description(
    "Universal zero-SaaS verification harness, parallel git worktree fleet runner, MCP server, BYODM skill router, and statistical proofs for any coding agent.",
  )
  .version("0.2.0");

// ---------------------------------------------------------------------------
// init
program
  .command("init [repo]")
  .description("Inspect a repo and scaffold veriloop.json + .claude/skills/verify-<app>/SKILL.md")
  .option("-f, --force", "Overwrite existing veriloop.json and SKILL.md", false)
  .option("--dry-run", "Print generated config without writing files", false)
  .option("--skills-dir <dir>", "Relative skill output directory (default .claude/skills/verify-<app>)")
  .action(async (repo: string | undefined, opts: { force?: boolean; dryRun?: boolean; skillsDir?: string }) => {
    const target = resolve(repo ?? process.cwd());
    const result = await scaffoldVerifier({
      repoPath: target,
      force: opts.force,
      dryRun: opts.dryRun,
      skillsDir: opts.skillsDir,
    });
    if (opts.dryRun) {
      console.log(JSON.stringify(result.config, null, 2));
      return;
    }
    console.log(`Initialized veriloop for ${result.config.name} (${result.config.surface ?? "project"})`);
    console.log(`  Config: ${result.configPath}`);
    console.log(`  Skill:  ${result.skillPath}`);
    console.log(`  Doctor: ${result.config.doctor.length} check(s), Verifier: ${result.config.checks.length} check(s)`);
    console.log("  Tip: add `.veriloop/` to `.gitignore` if you keep receipts local.");
  });

// ---------------------------------------------------------------------------
// doctor
program
  .command("doctor [repo]")
  .description("Run fast read-only environment readiness checks")
  .option("-c, --config <path>", "Path to veriloop.json or preset")
  .option("--json", "Output JSON", false)
  .action(async (repo: string | undefined, opts: { config?: string; json?: boolean }) => {
    const absRepo = resolve(repo ?? process.cwd());
    const { config } = await loadVerifierConfig(absRepo, opts.config);
    const { env, allocation } = buildIsolatedEnv({
      worktreePath: absRepo,
      artifactDir: absRepo,
      portBase: config.portBase,
      portSpan: config.portSpan,
    });
    const res = await runDoctor(absRepo, config, env);

    if (opts.json) {
      console.log(JSON.stringify({ project: config.name, worktree: absRepo, port: allocation.port, ...res }, null, 2));
    } else {
      console.log(`Doctor ${config.name} (${absRepo}) | port=${allocation.port} | ${res.ok ? "OK" : "BLOCKED"} (${res.durationMs}ms)`);
      for (const item of res.items) {
        const icon = item.ok ? "PASS" : "FAIL";
        console.log(`  [${icon}] ${item.id}: ${item.detail}${item.fixHint ? ` — ${item.fixHint}` : ""}`);
      }
    }
    if (!res.ok) process.exitCode = 1;
  });

// ---------------------------------------------------------------------------
// setup
program
  .command("setup [repo]")
  .description("Run deterministic setup[] steps from veriloop.json and re-check doctor (0 LLM tokens)")
  .option("-c, --config <path>", "Path to veriloop.json or preset")
  .option("--state-dir <dir>", "External state directory override")
  .option("--read-only", "Force external state directory under ~/.veriloop", false)
  .option("--json", "Output JSON", false)
  .action(
    async (
      repo: string | undefined,
      opts: { config?: string; stateDir?: string; readOnly?: boolean; json?: boolean },
    ) => {
      const absRepo = resolve(repo ?? process.cwd());
      const { config, isExternalConfig } = await loadVerifierConfig(absRepo, opts.config);
      const res = await runSetup({
        repoPath: absRepo,
        config,
        isExternalConfig,
        readOnlyRepo: opts.readOnly,
        stateDir: opts.stateDir,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `Setup ${config.name} (${absRepo}) | port=${res.port} | ${res.ok ? "OK" : "FAILED"} (${(res.durationMs / 1000).toFixed(2)}s)`,
        );
        for (const step of res.steps) {
          console.log(`  [${step.ok ? "PASS" : "FAIL"}] setup:${step.id} — ${step.detail}`);
        }
        for (const d of res.doctor.items) {
          console.log(`  [${d.ok ? "PASS" : "FAIL"}] doctor:${d.id} — ${d.detail}${d.fixHint ? ` (${d.fixHint})` : ""}`);
        }
        console.log(`  Decisions: ${res.decisionsLogPath}`);
      }
      if (!res.ok) process.exitCode = 1;
    },
  );

// ---------------------------------------------------------------------------
// loop
program
  .command("loop [repo]")
  .description("Run a bounded hillclimb loop: verify -> feed real failing evidence to agent -> re-verify")
  .requiredOption("--task <goal>", "Task goal / finish condition for the repair agent")
  .option("-c, --config <path>", "Path to veriloop.json or preset")
  .option("-t, --tier <tier>", "Tier to verify: static | unit | runtime | all", "static")
  .option("--max-iters <n>", "Max bounded repair iterations", "3")
  .option("--concurrency <n>", "Max parallel checks per pass", "4")
  .option("--checks <ids>", "Comma-separated check IDs")
  .option(
    "--driver <name>",
    "Coding agent driver: auto | claude | codex | opencode | gemini | custom",
    "auto",
  )
  .option("--agent-cmd <cmd>", "Custom shell agent receiving prompt on stdin (sets driver=custom)")
  .option("--dry-run", "Run initial verify and stop before invoking the agent", false)
  .option("--state-dir <dir>", "External state directory override")
  .option("--read-only", "Force external state directory under ~/.veriloop", false)
  .option("--json", "Output JSON", false)
  .action(
    async (
      repo: string | undefined,
      opts: {
        task: string;
        config?: string;
        tier: string;
        maxIters: string;
        concurrency: string;
        checks?: string;
        driver?: string;
        agentCmd?: string;
        dryRun?: boolean;
        stateDir?: string;
        readOnly?: boolean;
        json?: boolean;
      },
    ) => {
      const absRepo = resolve(repo ?? process.cwd());
      const { config, isExternalConfig } = await loadVerifierConfig(absRepo, opts.config);
      const tier = parseTier(opts.tier);
      const driver = parseAgentDriver(opts.driver);
      const checkIds = opts.checks
        ? opts.checks.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;

      const result = await runBoundedLoop({
        repoPath: absRepo,
        config,
        task: opts.task,
        tier,
        maxIterations: Number(opts.maxIters) || 3,
        concurrency: Number(opts.concurrency) || 4,
        isExternalConfig,
        readOnlyRepo: opts.readOnly,
        stateDir: opts.stateDir,
        checkIds,
        driver,
        agentCmd: opts.agentCmd,
        dryRun: opts.dryRun,
      });

      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `Loop ${config.name} | status=${result.status} | iterations=${result.iterations.length} | final=${result.finalReceipt.verdict} (${(result.durationMs / 1000).toFixed(2)}s)`,
        );
        for (const it of result.iterations) {
          console.log(
            `  iter ${it.iteration}: ${it.verdict} (${it.passedCount}P/${it.failedCount}F)${it.agentInvoked ? ` -> agent: ${it.agentSummary ?? "done"}` : ""}`,
          );
        }
        console.log(`  Evidence:  ${result.finalReceipt.artifactDir}`);
        console.log(`  Decisions: ${result.decisionsLogPath}`);
      }

      if (result.status !== "PASSED") process.exitCode = 1;
    },
  );

// ---------------------------------------------------------------------------
// verify
program
  .command("verify [repo]")
  .description("Run doctor + parallel checks with evidence capture, receipt, and decisions.tsv")
  .option("-c, --config <path>", "Path to veriloop.json or preset")
  .option("-t, --tier <tier>", "Tier to execute: static | unit | runtime | all", "static")
  .option("--concurrency <n>", "Max parallel checks", "4")
  .option("--state-dir <dir>", "External state/evidence directory (never touches target repo)")
  .option("--read-only", "Force external state directory under ~/.veriloop", false)
  .option("--run-setup", "Run setup[] steps before checks", false)
  .option("--checks <ids>", "Comma-separated check IDs to run")
  .option("--json", "Output full receipt JSON", false)
  .action(
    async (
      repo: string | undefined,
      opts: {
        config?: string;
        tier: string;
        concurrency: string;
        stateDir?: string;
        readOnly?: boolean;
        runSetup?: boolean;
        checks?: string;
        json?: boolean;
      },
    ) => {
      const absRepo = resolve(repo ?? process.cwd());
      const { config, isExternalConfig } = await loadVerifierConfig(absRepo, opts.config);
      const tier = parseTier(opts.tier);
      const checkIds = opts.checks
        ? opts.checks.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;

      const receipt = await runVerification({
        repoPath: absRepo,
        config,
        isExternalConfig,
        readOnlyRepo: opts.readOnly,
        stateDir: opts.stateDir,
        tier,
        concurrency: Number(opts.concurrency) || 4,
        runSetup: opts.runSetup,
        checkIds,
      });

      if (opts.json) {
        console.log(JSON.stringify(receipt, null, 2));
      } else {
        console.log(
          `Verify ${receipt.projectName} [${receipt.branch}] | verdict=${receipt.verdict} | tier=${receipt.tier} | port=${receipt.port} | ${(receipt.durationMs / 1000).toFixed(2)}s`,
        );
        if (!receipt.doctor.ok) {
          for (const d of receipt.doctor.items.filter((i) => !i.ok)) {
            console.log(`  [DOCTOR FAIL] ${d.id}: ${d.detail}${d.fixHint ? ` — ${d.fixHint}` : ""}`);
          }
        }
        for (const c of receipt.checks) {
          console.log(
            `  [${c.passed ? "PASS" : "FAIL"}] ${c.id} (${(c.durationMs / 1000).toFixed(2)}s) — ${c.summary}`,
          );
        }
        console.log(`  Evidence:  ${receipt.artifactDir}`);
        console.log(`  Decisions: ${receipt.decisionsLogPath}`);
      }

      if (receipt.verdict !== "PASS") process.exitCode = 1;
    },
  );

// ---------------------------------------------------------------------------
// fleet
program
  .command("fleet")
  .description("Auto-discover git worktrees and verify them in parallel with isolated ports & evidence")
  .option("-r, --repo <path>", "Git repo root for automatic worktree discovery")
  .option("-p, --paths <paths>", "Comma-separated explicit worktree directories")
  .option("-c, --config <path>", "Path to veriloop.json or preset")
  .option("-t, --tier <tier>", "Tier to execute: static | unit | runtime | all", "static")
  .option("--concurrency <n>", "Parallel worktree concurrency", "3")
  .option("--check-concurrency <n>", "Parallel check concurrency inside each worktree", "4")
  .option("--state-dir <dir>", "Fleet state/evidence directory")
  .option("--in-repo-state", "Write .veriloop/ inside each worktree instead of external fleet dir", false)
  .option("--json", "Output combined JSON report", false)
  .action(
    async (opts: {
      repo?: string;
      paths?: string;
      config?: string;
      tier: string;
      concurrency: string;
      checkConcurrency: string;
      stateDir?: string;
      inRepoState?: boolean;
      json?: boolean;
    }) => {
      const explicitPaths = opts.paths
        ? opts.paths.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
      const anchorRepo = resolve(opts.repo ?? explicitPaths?.[0] ?? process.cwd());
      const { config, isExternalConfig } = await loadVerifierConfig(anchorRepo, opts.config);
      const tier = parseTier(opts.tier);

      const report = await runFleet({
        repoPath: opts.repo ? resolve(opts.repo) : explicitPaths ? undefined : anchorRepo,
        paths: explicitPaths,
        config,
        isExternalConfig,
        tier,
        concurrency: Number(opts.concurrency) || 3,
        checkConcurrency: Number(opts.checkConcurrency) || 4,
        stateDir: opts.stateDir,
        inRepoState: opts.inRepoState,
      });

      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatFleetTable(report));
      }

      if (report.overallVerdict !== "PASS") process.exitCode = 1;
    },
  );

// ---------------------------------------------------------------------------
// visual (TypeSafe Jev multimodal UI + spatial box assertions)
program
  .command("visual <image>")
  .description(
    "Fast multimodal UI & spatial (box) assertions on screenshots via TypeSafe Jev (noul, score, above/below/left-of/right-of)",
  )
  .option("--compare <baseline>", "Optional baseline screenshot to compare against")
  .option("--noul <criterion>", "Boolean visual assertion (repeatable)", collectOption, [])
  .option("--score <rubric>", "0..1 visual quality rubric (repeatable)", collectOption, [])
  .option("--above <A::B>", "Assert element A is above element B (repeatable)", collectOption, [])
  .option("--below <A::B>", "Assert element A is below element B (repeatable)", collectOption, [])
  .option("--left-of <A::B>", "Assert element A is left of element B (repeatable)", collectOption, [])
  .option("--right-of <A::B>", "Assert element A is right of element B (repeatable)", collectOption, [])
  .option("--threshold <n>", "Pass threshold for noul/score assertions (0..1)", "0.7")
  .option("--model <name>", "TypeSafe Jev model name (default jev-latest)")
  .option("--json", "Output JSON report", false)
  .action(
    async (
      image: string,
      opts: {
        compare?: string;
        noul: string[];
        score: string[];
        above: string[];
        below: string[];
        leftOf: string[];
        rightOf: string[];
        threshold: string;
        model?: string;
        json?: boolean;
      },
    ) => {
      const spatialAssertions: SpatialAssertionSpec[] = [
        ...opts.above.map((s) => parseSpatialSpec("above", s)),
        ...opts.below.map((s) => parseSpatialSpec("below", s)),
        ...opts.leftOf.map((s) => parseSpatialSpec("left-of", s)),
        ...opts.rightOf.map((s) => parseSpatialSpec("right-of", s)),
      ];

      const report = await runVisualCheck({
        imagePath: image,
        baselineImagePath: opts.compare,
        noulCriteria: opts.noul,
        scoreRubrics: opts.score,
        spatialAssertions,
        threshold: Number(opts.threshold) || 0.7,
        model: opts.model,
      });

      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        const verdict = report.ok
          ? "PASS"
          : report.needsHumanReview
            ? "NEEDS_HUMAN_REVIEW"
            : "FAIL";
        console.log(
          `Visual ${verdict} | model=${report.model} | ${Math.round(report.latencyMs)}ms | ${report.assertions.length} assertion(s)`,
        );
        for (const a of report.assertions) {
          const tag = a.passed ? "PASS" : a.uncertain ? "REVIEW" : "FAIL";
          console.log(`  [${tag}] (${a.kind}) ${a.prompt} | ${a.detail}`);
        }
      }

      if (!report.ok) {
        process.exitCode = report.needsHumanReview ? 2 : 1;
      }
    },
  );

// ---------------------------------------------------------------------------
// watch (Orca-inspired polling + inquiry supervisor loop)
program
  .command("watch [repo]")
  .description(
    "Orca-inspired Polling + Inquiry supervisor: poll repo or git worktree fleet, triage failures via Jev/BYODM, auto-repair with Codex/Claude, or escalate to human",
  )
  .option("-c, --config <path>", "Path to veriloop.json or preset")
  .option("--fleet", "Poll all discovered git worktrees in parallel", false)
  .option("-p, --paths <paths>", "Comma-separated explicit worktree paths (implies --fleet)")
  .option("-t, --tier <tier>", "Tier to execute: static | unit | runtime | all", "static")
  .option("--interval <sec>", "Seconds between polling cycles", "30")
  .option("--max-cycles <n>", "Max polling cycles (0 = run until all pass or quit)", "5")
  .option("--stall-cycles <n>", "Unchanged failing cycles before escalating to human", "2")
  .option("--auto-repair", "Allow automatic agent repair when triage chooses auto_repair", false)
  .option("--max-repairs <n>", "Max automatic repair attempts per worktree before escalating", "2")
  .option(
    "--driver <name>",
    "Coding agent driver for repair / guided fixes: auto | claude | codex | opencode | gemini | custom",
    "auto",
  )
  .option("--agent-cmd <cmd>", "Custom shell agent command receiving prompt on stdin")
  .option("--provider <kind>", "System-1 triage provider: jev | local | agent | ollama (auto-uses jev if API key present)")
  .option("--model <name>", "Decision model name")
  .option("--concurrency <n>", "Parallel worktree concurrency for --fleet", "3")
  .option("--check-concurrency <n>", "Parallel check concurrency inside each worktree", "4")
  .option("--non-interactive", "Never prompt stdin; write pending-inquiry.json and exit 2 on escalation", false)
  .option("--on-escalate <cmd>", "Shell command receiving inquiry JSON on stdin when escalating")
  .option("--state-dir <dir>", "External state directory override")
  .option("--read-only", "Store watch state externally under ~/.veriloop", false)
  .option("--json", "Output JSON report", false)
  .action(
    async (
      repo: string | undefined,
      opts: {
        config?: string;
        fleet?: boolean;
        paths?: string;
        tier: string;
        interval: string;
        maxCycles: string;
        stallCycles: string;
        autoRepair?: boolean;
        maxRepairs: string;
        driver?: string;
        agentCmd?: string;
        provider?: string;
        model?: string;
        concurrency: string;
        checkConcurrency: string;
        nonInteractive?: boolean;
        onEscalate?: string;
        stateDir?: string;
        readOnly?: boolean;
        json?: boolean;
      },
    ) => {
      const explicitPaths = opts.paths
        ? opts.paths.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
      const absRepo = resolve(repo ?? explicitPaths?.[0] ?? process.cwd());
      const { config, isExternalConfig } = await loadVerifierConfig(absRepo, opts.config);
      const tier = parseTier(opts.tier);
      const driver = parseAgentDriver(opts.driver);

      const hasTypeSafeKey = Boolean(
        process.env.TYPESAFE_API_KEY ||
          process.env.VERILOOP_JEV_API_KEY ||
          process.env.JEV_API_KEY ||
          readTypeSafeApiKeyFile(),
      );
      const resolvedProvider = (opts.provider ??
        process.env.VERILOOP_DECISION_PROVIDER ??
        (hasTypeSafeKey ? "jev" : "local")) as DecisionProviderKind;

      const result = await runWatch({
        repoPath: absRepo,
        config,
        isExternalConfig,
        readOnlyRepo: opts.readOnly,
        stateDir: opts.stateDir,
        fleet: Boolean(opts.fleet || explicitPaths),
        paths: explicitPaths,
        tier,
        intervalSec: Number(opts.interval) >= 0 ? Number(opts.interval) : 30,
        maxCycles: Number(opts.maxCycles) >= 0 ? Number(opts.maxCycles) : 5,
        stallCycles: Number(opts.stallCycles) || 2,
        autoRepair: opts.autoRepair,
        maxRepairs: Number(opts.maxRepairs) >= 0 ? Number(opts.maxRepairs) : 2,
        driver,
        agentCmd: opts.agentCmd,
        providerConfig: {
          provider: resolvedProvider,
          driver,
          agentCmd: opts.agentCmd,
          model: opts.model,
          fallbackToLocal: true,
        },
        nonInteractive: opts.nonInteractive,
        onEscalateCmd: opts.onEscalate,
        concurrency: Number(opts.concurrency) || 3,
        checkConcurrency: Number(opts.checkConcurrency) || 4,
      });

      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `Watch ${config.name} | status=${result.status} | cycles=${result.cycles.length} | inquiries=${result.inquiries.length} | ${(result.durationMs / 1000).toFixed(2)}s`,
        );
        for (const c of result.cycles) {
          console.log(
            `  cycle ${c.cycle}: ${c.passedWorktrees} pass / ${c.failedWorktrees} fail / ${c.blockedWorktrees} blocked | repairs=${c.repairsTriggered} | inquiries=${c.inquiriesRaised}`,
          );
        }
        for (const inq of result.inquiries) {
          console.log(
            `  [INQUIRY] ${inq.worktree} (${inq.branch}) | triage=${inq.triageProvider}(${Math.round(inq.triageConfidence * 100)}%) | ${inq.triageReason}`,
          );
          console.log(`    Detail:   ${inq.failingSummary.slice(0, 200)}`);
          console.log(`    Question: ${inq.question}`);
        }
        if (result.pendingInquiryPath) {
          console.log(`  Pending inquiry: ${result.pendingInquiryPath}`);
        }
      }

      if (result.status === "NEEDS_HUMAN_INPUT") process.exitCode = 2;
      else if (result.status === "MAX_CYCLES_REACHED") process.exitCode = 1;
    },
  );

// ---------------------------------------------------------------------------
// mcp
program
  .command("mcp")
  .description("Start the zero-dependency MCP stdio server for Claude Code, Cursor, Codex, OpenCode, Gemini CLI, Windsurf, and Antigravity")
  .action(async () => {
    await startMcpServer();
  });

// ---------------------------------------------------------------------------
// install
program
  .command("install")
  .description(
    `Install veriloop SKILL.md, native hooks, or Git pre-push gate (${INSTALL_AGENT_TARGETS.join(" | ")})`,
  )
  .option(
    "-a, --agent <target>",
    `Target agent: ${INSTALL_AGENT_TARGETS.join(" | ")}`,
    "agents",
  )
  .option("-s, --scope <scope>", "Install scope: user | project", "user")
  .option("-r, --repo <path>", "Target repo path (for project scope or --agent git)")
  .option("--with-mcp", "Also register optional MCP server config (off by default to avoid context bloat)", false)
  .option("--dry-run", "Preview planned changes without writing files", false)
  .option("--json", "Output JSON report", false)
  .action(
    async (opts: {
      agent: string;
      scope: string;
      repo?: string;
      withMcp?: boolean;
      dryRun?: boolean;
      json?: boolean;
    }) => {
      const agent = parseInstallAgent(opts.agent);
      const scope = opts.scope === "project" ? "project" : "user";
      const report = await runInstall({
        agent,
        scope,
        repoPath: opts.repo,
        withMcp: opts.withMcp,
        dryRun: opts.dryRun,
      });
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      console.log(
        `veriloop install | agent=${report.agent} | scope=${report.scope}${report.dryRun ? " | DRY RUN" : ""}`,
      );
      for (const a of report.actions) {
        const loc = a.path ? ` (${a.path})` : "";
        console.log(`  [${a.status.toUpperCase()}] ${a.target}:${a.kind}${loc} - ${a.detail}`);
      }
    },
  );

// ---------------------------------------------------------------------------
// hook subcommands
const hookCmd = program
  .command("hook")
  .description("Multi-agent lifecycle hooks (session-start, prompt-route, stop-gate) for Claude Code, Cursor, and Git");

hookCmd
  .command("session-start")
  .description("Check worktree doctor status and optionally sync skills from a canonical directory")
  .option("--cwd <dir>", "Working directory (defaults to stdin payload cwd/workspace_roots or process.cwd())")
  .option("-c, --config <path>", "Verifier config path")
  .option("--sync-from <dir>", "Sync skills from this directory into target skills dir")
  .option("--sync-target <dir>", "Override skill sync destination")
  .option("--copy", "Copy instead of symlink when syncing", false)
  .option("--format <fmt>", "Output format: claude | cursor | generic", "claude")
  .action(
    async (opts: {
      cwd?: string;
      config?: string;
      syncFrom?: string;
      syncTarget?: string;
      copy?: boolean;
      format?: string;
    }) => {
      const fmt = parseHookFormat(opts.format);
      const stdin = await readHookStdin();
      const cwd = resolveHookCwd(opts.cwd, stdin);
      const out = await runSessionStartHook({
        cwd,
        configPath: opts.config,
        syncFrom: opts.syncFrom,
        syncTarget: opts.syncTarget,
        copyInsteadOfSymlink: opts.copy,
      });
      if (fmt === "cursor") {
        const ctx = out.hookSpecificOutput?.additionalContext;
        console.log(JSON.stringify(ctx ? { additional_context: ctx } : {}));
        return;
      }
      if (fmt === "generic") {
        console.log(
          JSON.stringify({
            ok: out.doctorOk !== false,
            doctorOk: out.doctorOk,
            syncedSkills: out.syncedSkills,
            message: out.hookSpecificOutput?.additionalContext ?? "",
          }),
        );
        return;
      }
      console.log(JSON.stringify(out.hookSpecificOutput ? { hookSpecificOutput: out.hookSpecificOutput } : {}));
    },
  );

hookCmd
  .command("prompt-route")
  .description("Route a user prompt to an installed skill via BYODM (silent when below threshold)")
  .option("--cwd <dir>", "Working directory")
  .option("--prompt <text>", "User prompt (otherwise read from stdin JSON)")
  .option("--skills-dir <dirs>", "Extra comma-separated skill directories")
  .option("--no-user-dirs", "Skip user global skill directories")
  .option("--threshold <n>", "Minimum confidence threshold (0..1)", "0.55")
  .option("--provider <kind>", "Decision provider: local | agent | ollama | jev")
  .option("--driver <name>", "Agent driver when --provider agent (auto | claude | codex | opencode | gemini | custom)")
  .option("--model <name>", "Decision model name")
  .option("--format <fmt>", "Output format: claude | cursor | generic", "claude")
  .action(
    async (opts: {
      cwd?: string;
      prompt?: string;
      skillsDir?: string;
      userDirs?: boolean;
      threshold: string;
      provider?: string;
      driver?: string;
      model?: string;
      format?: string;
    }) => {
      const fmt = parseHookFormat(opts.format);
      const stdin = await readHookStdin();
      const prompt = resolveHookPrompt(opts.prompt, stdin);
      const cwd = resolveHookCwd(opts.cwd, stdin);
      const extraDirs = opts.skillsDir
        ? opts.skillsDir.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;

      const out = await runPromptRouteHook({
        prompt,
        cwd,
        skillsDirs: extraDirs,
        includeUserDirs: opts.userDirs,
        threshold: Number(opts.threshold) || 0.55,
        providerConfig: {
          provider: opts.provider as DecisionProviderKind | undefined,
          driver: opts.driver ? parseAgentDriver(opts.driver) : undefined,
          model: opts.model,
          fallbackToLocal: true,
        },
      });
      if (fmt === "cursor") {
        const ctx = out.hookSpecificOutput?.additionalContext;
        console.log(JSON.stringify(ctx ? { continue: true, user_message: ctx } : { continue: true }));
        return;
      }
      if (fmt === "generic") {
        console.log(
          JSON.stringify({
            matched: out.matched,
            skillSlug: out.skillSlug,
            skillPath: out.skillPath,
            confidence: out.confidence,
            provider: out.provider,
            message: out.hookSpecificOutput?.additionalContext ?? "",
          }),
        );
        return;
      }
      console.log(JSON.stringify(out.hookSpecificOutput ? { hookSpecificOutput: out.hookSpecificOutput } : {}));
    },
  );

hookCmd
  .command("stop-gate")
  .description("Evidence-Before-Confidence Stop/Pre-Push gate: block unverified diffs up to maxBlocks")
  .option("--cwd <dir>", "Working directory")
  .option("-c, --config <path>", "Verifier config path")
  .option("--state-dir <dir>", "State directory override")
  .option("--read-only", "Store stop-gate state externally under ~/.veriloop", false)
  .option("--max-blocks <n>", "Override bounded retry cap (default 3)")
  .option("--format <fmt>", "Output format: claude | cursor | generic", "claude")
  .action(
    async (opts: {
      cwd?: string;
      config?: string;
      stateDir?: string;
      readOnly?: boolean;
      maxBlocks?: string;
      format?: string;
    }) => {
      const fmt = parseHookFormat(opts.format);
      const stdin = await readHookStdin();
      const cwd = resolveHookCwd(opts.cwd, stdin);
      const res = await runStopGateHook({
        cwd,
        configPath: opts.config,
        stateDir: opts.stateDir,
        readOnlyRepo: opts.readOnly,
        maxBlocksOverride: opts.maxBlocks ? Number(opts.maxBlocks) : undefined,
      });
      if (fmt === "cursor") {
        const reason = typeof res.hookJson.reason === "string" ? res.hookJson.reason : undefined;
        console.log(
          JSON.stringify(res.action === "block" && reason ? { followup_message: reason } : {}),
        );
        return;
      }
      if (fmt === "generic") {
        const reason = typeof res.hookJson.reason === "string" ? res.hookJson.reason : "";
        console.log(
          JSON.stringify({
            ok: res.action === "approve",
            action: res.action,
            code: res.code,
            blockCount: res.blockCount,
            maxBlocks: res.maxBlocks,
            message: reason,
          }),
        );
        if (res.action === "block") {
          process.exitCode = 1;
        }
        return;
      }
      console.log(JSON.stringify(res.hookJson));
    },
  );

// ---------------------------------------------------------------------------
// lint
program
  .command("lint [paths...]")
  .description("Validate SKILL.md frontmatter, trigger clarity, MinHash near-duplicates & overlaps")
  .option("--max-desc <n>", "Max description chars before truncation warning", "200")
  .option("--trigger-threshold <n>", "MinHash trigger-overlap threshold (0..1)", "0.45")
  .option("--dup-threshold <n>", "MinHash near-duplicate body threshold (0..1)", "0.65")
  .option("--sbc-prompt <skillPath>", "Emit EARS Skill Behavior Constraint extraction prompt for a SKILL.md")
  .option("--json", "Output JSON report", false)
  .action(
    async (
      paths: string[],
      opts: {
        maxDesc: string;
        triggerThreshold: string;
        dupThreshold: string;
        sbcPrompt?: string;
        json?: boolean;
      },
    ) => {
      if (opts.sbcPrompt) {
        const target = resolve(opts.sbcPrompt);
        const filePath = target.endsWith(".md") ? target : join(target, "SKILL.md");
        const content = await readFile(filePath, "utf8");
        console.log(buildSbcExtractionPrompt(content));
        return;
      }

      let skills: DiscoveredSkill[];
      if (paths.length > 0) {
        const collected: DiscoveredSkill[] = [];
        for (const p of paths) {
          collected.push(...(await discoverSkillsInDir(p)));
        }
        const dedup = new Map<string, DiscoveredSkill>();
        for (const s of collected) {
          let canonical = s.filePath;
          try {
            canonical = realpathSync(s.filePath);
          } catch {
            // keep original path
          }
          if (!dedup.has(canonical)) dedup.set(canonical, s);
        }
        skills = [...dedup.values()];
      } else {
        skills = await scanInstalledSkills({ cwd: process.cwd(), includeUserDirs: true });
      }

      const report = lintSkills(skills, {
        maxDescriptionChars: Number(opts.maxDesc) || 200,
        triggerOverlapThreshold: Number(opts.triggerThreshold) || 0.45,
        duplicateBodyThreshold: Number(opts.dupThreshold) || 0.65,
      });

      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          `Linted ${report.totalSkills} skill(s): ${report.errorCount} error(s), ${report.warningCount} warning(s)`,
        );
        for (const d of report.diagnostics) {
          console.log(`  [${d.severity.toUpperCase()}] ${d.skillSlug} (${d.code}): ${d.message}`);
        }
        if (report.pairs.length > 0) {
          console.log("");
          console.log("Similarity / Overlap Findings (MinHash):");
          for (const p of report.pairs) {
            const labelA = p.skillA === p.skillB ? `${p.skillA} (${p.pathA})` : p.skillA;
            const labelB = p.skillA === p.skillB ? `${p.skillB} (${p.pathB})` : p.skillB;
            console.log(`  [${p.kind}] ${labelA} <-> ${labelB} (sim=${p.similarity})`);
          }
        }
      }

      if (!report.passed) process.exitCode = 1;
    },
  );

// ---------------------------------------------------------------------------
// prove
program
  .command("prove <skillDir>")
  .description("Run isolated paired A/B proof across any coding-agent driver and compute statistical verdict")
  .requiredOption("--tasks <file>", "Path to JSON file containing ProofTask[] (or { tasks: ProofTask[] })")
  .option("--driver <name>", "Coding agent driver: auto | claude | codex | opencode | gemini | custom", "auto")
  .option("--agent-cmd <cmd>", "Custom shell agent receiving prompt on stdin (sets driver=custom)")
  .option("--samples <n>", "Repeat samples per task per arm (min 2 for verdict)", "2")
  .option("--timeout <ms>", "Per-run timeout in ms", "180000")
  .option("--max-budget <usd>", "Per-run USD budget cap")
  .option("--out <file>", "Write full JSON proof report to file")
  .option("--json", "Output JSON report", false)
  .action(
    async (
      skillDir: string,
      opts: {
        tasks: string;
        driver?: string;
        agentCmd?: string;
        samples: string;
        timeout: string;
        maxBudget?: string;
        out?: string;
        json?: boolean;
      },
    ) => {
      const skill = await loadSkillDirectory(skillDir);
      const rawTasks = JSON.parse(await readFile(resolve(opts.tasks), "utf8")) as
        | ProofTask[]
        | { tasks: ProofTask[] };
      const tasks = Array.isArray(rawTasks) ? rawTasks : rawTasks.tasks;

      const report = await runPairedProof({
        skill,
        tasks,
        driver: parseAgentDriver(opts.driver),
        agentCmd: opts.agentCmd,
        samples: Number(opts.samples) || 2,
        timeoutMs: Number(opts.timeout) || 180_000,
        maxBudgetUsd: opts.maxBudget ? Number(opts.maxBudget) : undefined,
      });

      if (opts.out) {
        await writeFile(resolve(opts.out), JSON.stringify(report, null, 2), "utf8");
      }

      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`Proof: ${report.skillId} | verdict=${report.verdict.toUpperCase()}`);
        console.log(
          `  Baseline:   ${(report.baseline.passRate * 100).toFixed(1)}% (${report.baseline.passCount}/${report.taskCount}) | $${report.baseline.totalCostUsd.toFixed(4)}`,
        );
        console.log(
          `  With skill: ${(report.withSkill.passRate * 100).toFixed(1)}% (${report.withSkill.passCount}/${report.taskCount}) | activation=${report.withSkill.activationRate != null ? `${(report.withSkill.activationRate * 100).toFixed(0)}%` : "n/a"} | $${report.withSkill.totalCostUsd.toFixed(4)}`,
        );
        console.log(
          `  Delta:      ${report.deltas.passRate >= 0 ? "+" : ""}${(report.deltas.passRate * 100).toFixed(1)}pp | 95% CI=[${report.confidence.ciLow ?? "n/a"}, ${report.confidence.ciHigh ?? "n/a"}] | sign-flip p=${report.confidence.pSignFlip?.toFixed(4) ?? "n/a"}`,
        );
      }
    },
  );

// ---------------------------------------------------------------------------
// trace
program
  .command("trace <path>")
  .description("Parse Claude Code / Codex JSONL traces, detect missed triggers & corrections, and optionally extract checks via BYOA (--extract)")
  .option("--runtime <rt>", "Parser runtime: auto | claude-code | codex", "auto")
  .option("--skills-dir <dirs>", "Comma-separated skill dirs to test for missed triggers")
  .option("--no-user-dirs", "Skip global skill directories")
  .option("--provider <kind>", "Decision provider: local | agent | ollama | jev")
  .option("--model <name>", "Decision model name")
  .option("--threshold <n>", "Missed-trigger confidence threshold", "0.55")
  .option("--limit <n>", "Max JSONL files when scanning a directory", "20")
  .option("--extract", "Bring Your Own Agent (claude/codex/opencode/gemini/custom) to synthesize veriloop.json checks, SKILL.md updates, and AGENTS.md rules", false)
  .option("--filtered-only", "For --extract, send only heuristic-filtered excerpts instead of all cleaned human turns", false)
  .option("--extract-prompt-only", "Print the compact BYOA extraction prompt without invoking an agent", false)
  .option("--driver <name>", "BYOA driver for --extract or --provider agent: auto | claude | codex | opencode | gemini | custom", "auto")
  .option("--agent-cmd <cmd>", "Custom shell agent command for --extract (receives prompt on stdin)")
  .option("--extract-out <file>", "Write the BYOA Markdown extraction report to a file")
  .option("--json", "Output JSON report", false)
  .action(
    async (
      targetPath: string,
      opts: {
        runtime: string;
        skillsDir?: string;
        userDirs?: boolean;
        provider?: string;
        model?: string;
        threshold: string;
        limit: string;
        extract?: boolean;
        filteredOnly?: boolean;
        extractPromptOnly?: boolean;
        driver?: string;
        agentCmd?: string;
        extractOut?: string;
        json?: boolean;
      },
    ) => {
      const runtime = (
        opts.runtime === "codex" || opts.runtime === "claude-code" ? opts.runtime : "auto"
      ) as LocalRuntime | "auto";
      const traces = await parseTracePath(targetPath, runtime, Number(opts.limit) || 20);
      const extraDirs = opts.skillsDir
        ? opts.skillsDir.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
      const installedSkills = await scanInstalledSkills({
        cwd: process.cwd(),
        extraDirs,
        includeUserDirs: opts.userDirs,
      });

      const report = await analyzeTraces({
        traces,
        installedSkills,
        triggerThreshold: Number(opts.threshold) || 0.55,
        providerConfig: {
          provider: opts.provider as DecisionProviderKind | undefined,
          driver: opts.driver ? parseAgentDriver(opts.driver) : undefined,
          agentCmd: opts.agentCmd,
          model: opts.model,
          fallbackToLocal: true,
        },
      });

      if (opts.extractPromptOnly) {
        console.log(buildTraceExtractionPrompt(report, { allUserTurns: !opts.filteredOnly }));
        return;
      }

      let extraction:
        | { ok: boolean; driver: string; markdown: string; stderr: string; durationMs: number }
        | undefined;

      if (opts.extract) {
        const res = await extractFromTracesWithAgent(report, {
          driver: parseAgentDriver(opts.driver),
          agentCmd: opts.agentCmd,
          allUserTurns: !opts.filteredOnly,
        });
        extraction = {
          ok: res.ok,
          driver: res.driver,
          markdown: res.markdown,
          stderr: res.stderr,
          durationMs: res.durationMs,
        };
        if (opts.extractOut && res.markdown) {
          await writeFile(resolve(opts.extractOut), res.markdown, "utf8");
        }
        if (!res.ok) process.exitCode = 1;
      }

      if (opts.json) {
        console.log(JSON.stringify(extraction ? { ...report, extraction } : report, null, 2));
      } else {
        console.log(
          `Analyzed ${report.sessionsAnalyzed} trace(s) via ${report.provider} | spans=${report.totalSpans} (errors=${report.errorSpans})`,
        );
        console.log(
          `  Missed triggers: ${report.missedTriggers.length} | User corrections: ${report.corrections.length}`,
        );
        for (const m of report.missedTriggers.slice(0, 10)) {
          console.log(
            `  [MISSED TRIGGER] ${m.sourceFile}#${m.turnIndex} -> ${m.suggestedSkill} (${Math.round(m.confidence * 100)}%): "${m.promptPreview}"`,
          );
        }
        for (const c of report.corrections.slice(0, 10)) {
          console.log(
            `  [CORRECTION] ${c.sourceFile}#${c.turnIndex} (${Math.round(c.confidence * 100)}%): "${c.textPreview}"`,
          );
        }
        if (report.trustPyramidSuggestions.length > 0) {
          console.log("");
          console.log("Trust Pyramid Recommendations:");
          for (const tip of report.trustPyramidSuggestions) {
            console.log(`  - ${tip}`);
          }
        }
        if (extraction) {
          console.log("");
          console.log(
            `=== BYOA Extraction (${extraction.driver}, ${(extraction.durationMs / 1000).toFixed(1)}s, ${extraction.ok ? "OK" : "ERROR"}) ===`,
          );
          if (extraction.ok) {
            console.log(extraction.markdown);
            if (opts.extractOut) {
              console.log(`\nSaved extraction report to ${resolve(opts.extractOut)}`);
            }
          } else {
            console.error(extraction.stderr || "Agent extraction failed");
          }
        }
      }
    },
  );

// ---------------------------------------------------------------------------
// metrics
program
  .command("metrics [repo]")
  .description("Print pass-rate trends, first-pass rate, stop-gate catches, and top failures from decisions.tsv")
  .option("--file <path>", "Explicit path to decisions.tsv")
  .option("--state-dir <dir>", "State directory override")
  .option("--all", "Aggregate across all ~/.veriloop/workspaces and fleets", false)
  .option("--json", "Output JSON summary", false)
  .action(
    async (
      repo: string | undefined,
      opts: { file?: string; stateDir?: string; all?: boolean; json?: boolean },
    ) => {
      const summary = await loadVeriloopMetrics({
        repoPath: repo,
        filePath: opts.file,
        stateDir: opts.stateDir,
        allWorkspaces: opts.all,
      });
      if (opts.json) {
        console.log(JSON.stringify(summary, null, 2));
        return;
      }
      console.log(formatMetricsTerminal(summary));
    },
  );

// ---------------------------------------------------------------------------
// report
program
  .command("report [repo]")
  .description("Generate a zero-server self-contained HTML metrics report from decisions.tsv")
  .option("--file <path>", "Explicit path to decisions.tsv")
  .option("--state-dir <dir>", "State directory override")
  .option("--all", "Aggregate across all ~/.veriloop/workspaces and fleets", false)
  .option("-o, --out <file>", "Output HTML path (defaults to stateDir/report.html)")
  .action(
    async (
      repo: string | undefined,
      opts: { file?: string; stateDir?: string; all?: boolean; out?: string },
    ) => {
      const absRepo = resolve(repo ?? process.cwd());
      const summary = await loadVeriloopMetrics({
        repoPath: repo,
        filePath: opts.file,
        stateDir: opts.stateDir,
        allWorkspaces: opts.all,
      });
      const outPath = opts.out
        ? resolve(opts.out)
        : join(resolveStateDir(absRepo, { stateDir: opts.stateDir, readOnlyRepo: opts.all }), "report.html");
      const html = renderMetricsHtmlReport(summary);
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, html, "utf8");
      console.log(`Generated veriloop HTML report: ${outPath}`);
      console.log(
        `  Verify runs: ${summary.verifyRuns} | First-pass: ${(summary.firstPassRate * 100).toFixed(1)}% | Overall: ${(summary.overallPassRate * 100).toFixed(1)}% | Stop-gate catches: ${summary.stopGateBlocks}`,
      );
    },
  );

// ---------------------------------------------------------------------------
// decisions
program
  .command("decisions [repo]")
  .description("Display recent entries from the decisions.tsv audit log")
  .option("--file <path>", "Explicit path to decisions.tsv")
  .option("--state-dir <dir>", "State directory override")
  .option("--limit <n>", "Number of recent rows to print", "25")
  .option("--json", "Output JSON", false)
  .action(
    async (
      repo: string | undefined,
      opts: { file?: string; stateDir?: string; limit: string; json?: boolean },
    ) => {
      const absRepo = resolve(repo ?? process.cwd());
      const tsvPath = opts.file
        ? resolve(opts.file)
        : join(resolveStateDir(absRepo, { stateDir: opts.stateDir }), "decisions.tsv");
      if (!existsSync(tsvPath)) {
        console.log(`No decisions log found at ${tsvPath}`);
        return;
      }
      const rows = await readDecisionRows(tsvPath, Number(opts.limit) || 25);
      if (opts.json) {
        console.log(JSON.stringify(rows, null, 2));
        return;
      }
      console.log(`Decisions log: ${tsvPath} (${rows.length} row(s))`);
      for (const r of rows) {
        console.log(
          `  ${r.timestamp} | ${r.action.padEnd(9)} | ${r.verdict.padEnd(14)} | ${r.branch} | ${r.passed}P/${r.failed}F | ${r.durationMs}ms | ${r.note}`,
        );
      }
    },
  );

function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function parseTier(raw: string): CheckTier | "all" {
  if (raw === "static" || raw === "unit" || raw === "runtime" || raw === "all") return raw;
  throw new Error(`Invalid tier "${raw}". Expected static | unit | runtime | all.`);
}

program.parseAsync(process.argv).catch((err) => {
  console.error(`veriloop error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
