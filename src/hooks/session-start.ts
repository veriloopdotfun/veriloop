import { existsSync } from "node:fs";
import { cp, lstat, mkdir, readdir, readlink, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { runDoctor } from "../verifier/runner.js";
import { findLocalConfigPath, loadVerifierConfig } from "../verifier/schema.js";

export interface SessionStartOptions {
  cwd: string;
  configPath?: string;
  syncFrom?: string;
  syncTarget?: string;
  copyInsteadOfSymlink?: boolean;
}

export interface SessionStartOutput {
  hookSpecificOutput?: {
    hookEventName: "SessionStart";
    additionalContext: string;
  };
  doctorOk: boolean | null;
  syncedSkills: string[];
  skippedSkills: string[];
}

/**
 * Sync skills from a single canonical source directory into target skills dir
 * (default `~/.claude/skills`), without overwriting unrelated local skills.
 */
export async function syncSkillsFromSource(
  sourceDir: string,
  targetDir: string,
  copyMode = false,
): Promise<{ synced: string[]; skipped: string[] }> {
  const absSource = resolve(sourceDir);
  const absTarget = resolve(targetDir);
  if (!existsSync(absSource)) {
    return { synced: [], skipped: [] };
  }

  await mkdir(absTarget, { recursive: true });
  const entries = await readdir(absSource, { withFileTypes: true });
  const synced: string[] = [];
  const skipped: string[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const srcSkillDir = join(absSource, entry.name);
    if (!existsSync(join(srcSkillDir, "SKILL.md"))) continue;

    const destSkillDir = join(absTarget, entry.name);
    if (existsSync(destSkillDir)) {
      try {
        const st = await lstat(destSkillDir);
        if (st.isSymbolicLink()) {
          const current = await readlink(destSkillDir);
          if (resolve(current) === resolve(srcSkillDir)) {
            skipped.push(entry.name);
            continue;
          }
        }
      } catch {
        // fall through
      }
      skipped.push(entry.name);
      continue;
    }

    if (copyMode || process.platform === "win32") {
      await cp(srcSkillDir, destSkillDir, { recursive: true });
    } else {
      await symlink(srcSkillDir, destSkillDir, "dir");
    }
    synced.push(entry.name);
  }

  return { synced, skipped };
}

export async function runSessionStartHook(
  options: SessionStartOptions,
): Promise<SessionStartOutput> {
  const absCwd = resolve(options.cwd);
  const lines: string[] = [];
  let syncedSkills: string[] = [];
  let skippedSkills: string[] = [];

  if (options.syncFrom) {
    const target = options.syncTarget ?? join(homedir(), ".claude", "skills");
    const res = await syncSkillsFromSource(
      options.syncFrom,
      target,
      options.copyInsteadOfSymlink,
    );
    syncedSkills = res.synced;
    skippedSkills = res.skipped;
    if (syncedSkills.length > 0) {
      lines.push(`[veriloop sync] Linked ${syncedSkills.length} skill(s) from ${options.syncFrom}: ${syncedSkills.join(", ")}`);
    }
  }

  let doctorOk: boolean | null = null;
  const cfgPath = options.configPath ?? findLocalConfigPath(absCwd);
  if (cfgPath) {
    try {
      const { config } = await loadVerifierConfig(absCwd, cfgPath);
      const doc = await runDoctor(absCwd, config);
      doctorOk = doc.ok;
      if (doc.ok) {
        lines.push(
          `[veriloop doctor] ${config.name}: OK (${doc.items.length} check(s) ready). Run \`veriloop verify\` before finishing code edits.`,
        );
      } else {
        const failed = doc.items.filter((i) => !i.ok);
        lines.push(
          `[veriloop doctor] ${config.name}: BLOCKED (${failed.length} issue(s)): ` +
            failed
              .map((f) => `${f.id} (${f.detail}${f.fixHint ? ` — ${f.fixHint}` : ""})`)
              .join("; "),
        );
      }
    } catch (err) {
      lines.push(
        `[veriloop doctor] Config error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    doctorOk,
    syncedSkills,
    skippedSkills,
    ...(lines.length > 0
      ? {
          hookSpecificOutput: {
            hookEventName: "SessionStart",
            additionalContext: lines.join("\n"),
          },
        }
      : {}),
  };
}
