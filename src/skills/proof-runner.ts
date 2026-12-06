/**
 * Paired A/B proof task runner supporting any coding-agent driver
 * (`claude`, `codex`, `opencode`, `gemini`, or `--agent-cmd`).
 *
 * Baseline arm runs in a clean temp cwd; with_skill arm installs the skill
 * under universal project skill paths (`.agents/skills`, `.claude/skills`,
 * `.codex/skills`, `.cursor/skills`) while excluding answer keys `proofs.json`
 * and `evals/`. Statistical verdict via `proof-verdict.ts`.
 */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, normalize, relative, resolve } from "node:path";
import { runIsolatedAgent, type AgentDriverName } from "../agents/drivers.js";
import type { IsolatedRun, runIsolatedClaude } from "./headless-claude.js";
import type { ProofReportData, ProofTask, ProofTaskResult } from "./proof-types.js";
import {
  aggregateSamples,
  computeConfidence,
  computeDeltas,
  computeVerdict,
  runCheckers,
  summarizeArm,
} from "./proof-verdict.js";

export interface SkillFileInput {
  path: string;
  content: string;
}

export interface RunTaskOptions {
  skill?: { slug: string; files: SkillFileInput[] };
  driver?: AgentDriverName;
  agentCmd?: string;
  timeoutMs?: number;
  maxBudgetUsd?: number;
  /** Injectable runner for deterministic unit testing */
  runClaude?: typeof runIsolatedClaude;
}

export const DEFAULT_TIMEOUT_MS = 180_000;

export function skillActivated(
  run: Pick<IsolatedRun, "skillsInvoked" | "skillFilesRead">,
  slug: string,
): boolean {
  const s = slug.toLowerCase();
  return (
    run.skillsInvoked.some((n) => {
      const name = n.toLowerCase();
      return name === s || name.endsWith(`:${s}`);
    }) || run.skillFilesRead.some((p) => p.toLowerCase().startsWith(`${s}/`))
  );
}

function safeRelPath(p: string): string {
  const norm = normalize(p);
  if (norm.startsWith("..") || norm.startsWith("/")) {
    throw new Error(`Unsafe skill file path: ${p}`);
  }
  return norm;
}

const EXCLUDED_SKILL_FILES = /(^|\/)(proofs\.json|evals\/)/i;

export function normalizeSkillFiles(files: SkillFileInput[]): SkillFileInput[] {
  const kept = files.filter((f) => !EXCLUDED_SKILL_FILES.test(f.path));
  const skillMd = kept.find((f) => f.path.toLowerCase().endsWith("skill.md"));
  if (!skillMd) return kept;
  const prefix = skillMd.path.slice(0, skillMd.path.length - "SKILL.md".length);
  if (!prefix) return kept;
  return kept.map((f) =>
    f.path.startsWith(prefix) ? { ...f, path: f.path.slice(prefix.length) } : f,
  );
}

export async function loadSkillDirectory(
  skillDir: string,
): Promise<{ slug: string; files: SkillFileInput[] }> {
  const absDir = resolve(skillDir);
  const slug = basename(absDir);
  const files: SkillFileInput[] = [];

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const rel = relative(absDir, full).replace(/\\/g, "/");
        const content = await readFile(full, "utf8");
        files.push({ path: rel, content });
      }
    }
  }

  await walk(absDir);
  return { slug, files };
}

export async function runProofTask(
  task: ProofTask,
  options: RunTaskOptions = {},
): Promise<ProofTaskResult> {
  const startedAt = Date.now();
  const cwd = await mkdtemp(join(tmpdir(), "veriloop-proof-"));

  try {
    if (options.skill) {
      const normalized = normalizeSkillFiles(options.skill.files);
      const skillRoots = [
        join(cwd, ".agents", "skills", options.skill.slug),
        join(cwd, ".claude", "skills", options.skill.slug),
        join(cwd, ".codex", "skills", options.skill.slug),
        join(cwd, ".cursor", "skills", options.skill.slug),
      ];
      for (const skillDir of skillRoots) {
        for (const file of normalized) {
          const target = join(skillDir, safeRelPath(file.path));
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, file.content, "utf8");
        }
      }
    }

    const run = options.runClaude
      ? await options.runClaude(task.prompt, {
          cwd,
          timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          maxBudgetUsd: options.maxBudgetUsd,
        })
      : await runIsolatedAgent(task.prompt, {
          cwd,
          driver: options.driver,
          agentCmd: options.agentCmd,
          timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          maxBudgetUsd: options.maxBudgetUsd,
        });

    return {
      taskId: task.id,
      passed: runCheckers(run.output, task.checkers),
      outputPreview: run.output.slice(0, 500),
      durationMs: Date.now() - startedAt,
      costUsd: run.costUsd,
      ...(options.skill ? { skillActivated: skillActivated(run, options.skill.slug) } : {}),
      runInfo: { isolation: run.isolation, model: run.model, agentVersion: run.agentVersion },
    };
  } catch (err) {
    return {
      taskId: task.id,
      passed: false,
      outputPreview: "",
      durationMs: Date.now() - startedAt,
      costUsd: 0,
      error: err instanceof Error ? err.message.slice(0, 300) : "unknown error",
    };
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}

export interface RunPairedProofOptions {
  skill: { slug: string; files: SkillFileInput[]; version?: number };
  tasks: ProofTask[];
  samples?: number;
  driver?: AgentDriverName;
  agentCmd?: string;
  timeoutMs?: number;
  maxBudgetUsd?: number;
  runClaude?: typeof runIsolatedClaude;
}

export async function runPairedProof(
  options: RunPairedProofOptions,
): Promise<ProofReportData> {
  const samples = Math.max(1, options.samples ?? 2);
  const baselineResults: ProofTaskResult[] = [];
  const withSkillResults: ProofTaskResult[] = [];

  for (const task of options.tasks) {
    const baseSamples: ProofTaskResult[] = [];
    const skillSamples: ProofTaskResult[] = [];
    for (let s = 0; s < samples; s++) {
      baseSamples.push(
        await runProofTask(task, {
          driver: options.driver,
          agentCmd: options.agentCmd,
          timeoutMs: options.timeoutMs,
          maxBudgetUsd: options.maxBudgetUsd,
          runClaude: options.runClaude,
        }),
      );
      skillSamples.push(
        await runProofTask(task, {
          skill: { slug: options.skill.slug, files: options.skill.files },
          driver: options.driver,
          agentCmd: options.agentCmd,
          timeoutMs: options.timeoutMs,
          maxBudgetUsd: options.maxBudgetUsd,
          runClaude: options.runClaude,
        }),
      );
    }
    baselineResults.push(aggregateSamples(baseSamples));
    withSkillResults.push(aggregateSamples(skillSamples));
  }

  const baseline = summarizeArm("baseline", baselineResults);
  const withSkill = summarizeArm("with_skill", withSkillResults);
  const deltas = computeDeltas(baseline, withSkill);
  const confidence = computeConfidence(baseline, withSkill, samples);
  const verdict = computeVerdict(options.tasks.length, baseline, withSkill, confidence);

  return {
    skillId: options.skill.slug,
    skillVersion: options.skill.version ?? 1,
    taskCount: options.tasks.length,
    baseline,
    withSkill,
    deltas,
    verdict,
    confidence,
  };
}
