import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { CheckItem, DoctorItem, VerifierConfig, VerifierConfigInput } from "./schema.js";
import { verifierConfigSchema } from "./schema.js";

export interface InitRepoOptions {
  repoPath: string;
  force?: boolean;
  dryRun?: boolean;
  skillsDir?: string;
}

export interface InitRepoResult {
  config: VerifierConfig;
  configPath: string;
  skillPath: string;
  skillContent: string;
  written: boolean;
}

interface PackageJsonShape {
  name?: string;
  packageManager?: string;
  scripts?: Record<string, string>;
  workspaces?: unknown;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/**
 * Inspect a repository's package.json, AGENTS.md, and scripts to scaffold:
 * 1. `veriloop.json` (executable verifier contract)
 * 2. `.claude/skills/verify-<app>/SKILL.md` (following backnotprop/pstack's Doctor/Launch/Drive/Evidence/Cleanup contract)
 */
export async function scaffoldVerifier(options: InitRepoOptions): Promise<InitRepoResult> {
  const absRepo = resolve(options.repoPath);
  const pkgPath = join(absRepo, "package.json");
  let pkg: PackageJsonShape = {};
  if (existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(await readFile(pkgPath, "utf8")) as PackageJsonShape;
    } catch {
      pkg = {};
    }
  }

  const rawName = (pkg.name || basename(absRepo) || "app").replace(/^@[^/]+\//, "");
  const slug = rawName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "app";
  const pm = detectPackageManager(absRepo, pkg);
  const scripts = pkg.scripts ?? {};
  const surface = detectSurface(absRepo, pkg);

  const doctor: DoctorItem[] = [];
  if (existsSync(pkgPath)) {
    doctor.push({
      id: "node-modules",
      name: "Dependencies installed",
      exists: "node_modules",
      timeoutMs: 15_000,
      fixHint: `Run \`${pm} install\` in this worktree.`,
    });
  }
  if (existsSync(join(absRepo, "packages", "tokens"))) {
    doctor.push({
      id: "tokens-dist",
      name: "Design tokens built",
      exists: "packages/tokens/dist",
      timeoutMs: 15_000,
      fixHint: `Run \`${pm} run tokens\`.`,
    });
  }

  const checks: CheckItem[] = [];
  const runPrefix = pm === "npm" ? "npm run" : pm;

  // Static tier checks: check:*, lint, format:check
  for (const [scriptName] of Object.entries(scripts)) {
    if (scriptName === "check" || scriptName === "check:ci" || scriptName === "check:api") continue;
    if (scriptName.startsWith("check:") || scriptName === "lint") {
      checks.push({
        id: scriptName.replace(/:/g, "-"),
        name: `Script ${scriptName}`,
        tier: "static",
        command: `${runPrefix} ${scriptName}`,
        timeoutMs: 60_000,
        parallel: true,
        required: true,
      });
    }
  }

  // Unit tier checks: typecheck, test
  if (scripts.typecheck) {
    checks.push({
      id: "typecheck",
      name: "TypeScript typecheck",
      tier: "unit",
      command: `${runPrefix} typecheck`,
      timeoutMs: 180_000,
      parallel: true,
      required: true,
    });
  } else if (scripts["check:ci"]?.includes("typecheck")) {
    checks.push({
      id: "typecheck",
      name: "Workspace typecheck",
      tier: "unit",
      command: `${pm} -r typecheck`,
      timeoutMs: 180_000,
      parallel: true,
      required: true,
    });
  }

  if (scripts.test) {
    checks.push({
      id: "test",
      name: "Unit tests",
      tier: "unit",
      command: pm === "npm" ? "npm test" : `${pm} test`,
      timeoutMs: 180_000,
      parallel: true,
      required: true,
    });
  }

  // Runtime tier checks: e2e, verify
  if (scripts.e2e) {
    checks.push({
      id: "e2e",
      name: "End-to-end verification",
      tier: "runtime",
      command: `${runPrefix} e2e`,
      timeoutMs: 300_000,
      parallel: false,
      required: false,
    });
  }

  if (checks.length === 0 && scripts.build) {
    checks.push({
      id: "build",
      name: "Project build",
      tier: "static",
      command: `${runPrefix} build`,
      timeoutMs: 120_000,
      parallel: true,
      required: true,
    });
  }

  const agentsNotes = await extractAgentsRuleHeadings(absRepo);

  const rawConfig: VerifierConfigInput = {
    version: "1",
    name: slug,
    surface,
    portBase: 4100,
    portSpan: 1000,
    doctor,
    setup: [],
    checks,
    cleanup: [],
    stopGate: {
      enabled: true,
      tiers: checks.some((c) => c.tier === "static") ? ["static"] : ["unit"],
      maxBlocks: 3,
      ignorePatterns: [],
    },
  };
  const config = verifierConfigSchema.parse(rawConfig);

  const skillRelDir = options.skillsDir ?? join(".claude", "skills", `verify-${slug}`);
  const configPath = join(absRepo, "veriloop.json");
  const skillPath = join(absRepo, skillRelDir, "SKILL.md");
  const devCommand = scripts.dev
    ? `${runPrefix} dev`
    : scripts.start
      ? `${runPrefix} start`
      : scripts.build
        ? `${runPrefix} build`
        : `${pm} test`;

  const skillContent = renderVerificationSkill({
    slug,
    surface,
    devCommand,
    config,
    agentsNotes,
  });

  let written = false;
  if (!options.dryRun) {
    if (!existsSync(configPath) || options.force) {
      await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
      written = true;
    }
    if (!existsSync(skillPath) || options.force) {
      await mkdir(join(absRepo, skillRelDir), { recursive: true });
      await writeFile(skillPath, skillContent, "utf8");
      written = true;
    }
  }

  return { config, configPath, skillPath, skillContent, written };
}

function detectPackageManager(absRepo: string, pkg: PackageJsonShape): "pnpm" | "yarn" | "bun" | "npm" {
  if (pkg.packageManager?.startsWith("pnpm") || existsSync(join(absRepo, "pnpm-lock.yaml"))) return "pnpm";
  if (pkg.packageManager?.startsWith("yarn") || existsSync(join(absRepo, "yarn.lock"))) return "yarn";
  if (pkg.packageManager?.startsWith("bun") || existsSync(join(absRepo, "bun.lockb"))) return "bun";
  return "npm";
}

function detectSurface(
  absRepo: string,
  pkg: PackageJsonShape,
): "web" | "cli" | "api" | "mobile" | "library" | "monorepo" {
  if (pkg.workspaces || existsSync(join(absRepo, "pnpm-workspace.yaml"))) return "monorepo";
  const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
  if (allDeps.expo || allDeps["react-native"]) return "mobile";
  if (allDeps.next || allDeps.vite || allDeps.react) return "web";
  if (allDeps.express || allDeps.fastify || allDeps.hono) return "api";
  if (allDeps.commander || allDeps.cac || allDeps.yargs) return "cli";
  return "library";
}

async function extractAgentsRuleHeadings(absRepo: string): Promise<string[]> {
  for (const file of ["AGENTS.md", "CLAUDE.md"]) {
    const full = join(absRepo, file);
    if (!existsSync(full)) continue;
    const text = await readFile(full, "utf8");
    const headings = text
      .split("\n")
      .filter((l) => /^##\s+/.test(l))
      .map((l) => l.replace(/^##\s+/, "").trim())
      .slice(0, 6);
    if (headings.length > 0) return headings;
  }
  return [];
}

function renderVerificationSkill(params: {
  slug: string;
  surface: string;
  devCommand: string;
  config: VerifierConfig;
  agentsNotes: string[];
}): string {
  const { slug, surface, devCommand, config, agentsNotes } = params;
  const doctorLines =
    config.doctor.length > 0
      ? config.doctor
          .map((d) => `- \`${d.id}\`: ${d.exists ? `verify \`${d.exists}\` exists` : `run \`${d.command}\``}${d.fixHint ? ` — fix: ${d.fixHint}` : ""}`)
          .join("\n")
      : "- Run `veriloop doctor` to confirm dependencies and environment readiness.";

  const staticChecks = config.checks.filter((c) => c.tier === "static");
  const unitChecks = config.checks.filter((c) => c.tier === "unit");
  const runtimeChecks = config.checks.filter((c) => c.tier === "runtime");

  const formatChecks = (list: CheckItem[]) =>
    list.length > 0
      ? list.map((c) => `- \`${c.id}\` (${c.tier}): \`${c.command}\``).join("\n")
      : "- _(none configured yet — add checks to `veriloop.json`)_";

  const agentsSection =
    agentsNotes.length > 0
      ? `\n## Repo invariants (from AGENTS.md)\n\n${agentsNotes.map((h) => `- ${h}`).join("\n")}\n`
      : "";

  return `---
name: verify-${slug}
description: "Run executable verification for ${slug} (${surface}): doctor readiness, static guards, unit tests, and isolated runtime checks with evidence capture. Use when verifying changes before claiming completion or running parallel worktree checks."
---

# Verify ${slug}

Executable verification contract generated by \`veriloop init\` following the **Doctor → Launch → Drive → Evidence → Cleanup** standard.

## Doctor

Run read-only environment readiness checks first (never drive a broken checkout):

\`\`\`bash
veriloop doctor
\`\`\`

Checks enforced:
${doctorLines}

## Isolate

\`veriloop\` assigns each git worktree a deterministic port (\`VERILOOP_PORT\` / \`PORT\`, base \`${config.portBase}\`, span \`${config.portSpan}\`) and isolated artifact directory (\`VERILOOP_ARTIFACT_DIR\`). Parallel worktrees can run \`veriloop verify\` or \`veriloop fleet\` side by side without port or state collisions.

## Launch

Start or build the ${surface} target using the worktree's isolated port:

\`\`\`bash
PORT=\${VERILOOP_PORT:-${config.portBase}} ${devCommand}
\`\`\`

## Drive

Run checks tier by tier via \`veriloop\`:

\`\`\`bash
# Fast static guards
veriloop verify --tier static

# Typecheck + unit tests
veriloop verify --tier unit

# Full suite (static + unit + runtime)
veriloop verify --tier all
\`\`\`

### Static checks
${formatChecks(staticChecks)}

### Unit checks
${formatChecks(unitChecks)}

### Runtime checks
${formatChecks(runtimeChecks)}
${agentsSection}
## Evidence

Every \`veriloop verify\` run captures:
- Per-check \`stdout\` / \`stderr\` logs and \`summary.json\` under \`.veriloop/runs/<runId>/\` (or \`$VERILOOP_STATE_DIR\`)
- Working-tree fingerprint receipt at \`.veriloop/last-receipt.json\` (verified by \`veriloop hook stop-gate\`)
- Append-only audit log at \`.veriloop/decisions.tsv\`

Never claim a fix works without a passing receipt matching the current git diff fingerprint.

## Cleanup

\`veriloop\` executes \`cleanup[]\` steps in a \`finally\` block whenever setup or runtime checks run. Cleanup tears down started processes and scratch state only — it **never** deletes captured evidence under \`.veriloop/runs/\`.
`;
}
