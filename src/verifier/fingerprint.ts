import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface WorktreeFingerprint {
  isGitRepo: boolean;
  head: string;
  branch: string;
  dirtyFiles: string[];
  codeDirtyFiles: string[];
  hasCodeChanges: boolean;
  fingerprint: string;
}

const ALWAYS_IGNORED_PREFIXES = [".veriloop/"];

async function git(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
      maxBuffer: 10 * 1024 * 1024,
      timeout: 15_000,
    });
    return stdout;
  } catch {
    return null;
  }
}

function matchesIgnore(filePath: string, ignorePatterns: string[]): boolean {
  const norm = filePath.replace(/\\/g, "/");
  if (ALWAYS_IGNORED_PREFIXES.some((p) => norm === p.slice(0, -1) || norm.startsWith(p))) {
    return true;
  }
  for (const pat of ignorePatterns) {
    if (!pat) continue;
    if (pat.endsWith("/") && norm.startsWith(pat)) return true;
    if (pat.startsWith("*.") && norm.endsWith(pat.slice(1))) return true;
    if (norm === pat || norm.includes(pat)) return true;
  }
  return false;
}

/**
 * Compute a deterministic fingerprint of the current worktree state:
 * HEAD commit + `git status --porcelain` + `git diff HEAD` + untracked file hashes.
 *
 * Any code edit changes the fingerprint, immediately invalidating old receipts.
 */
export async function computeWorktreeFingerprint(
  repoPath: string,
  ignorePatterns: string[] = [],
): Promise<WorktreeFingerprint> {
  const absRepo = resolve(repoPath);
  const headOut = await git(absRepo, ["rev-parse", "HEAD"]);
  if (headOut === null) {
    // Could be an empty git repo (no commits yet) or non-git directory
    const inside = await git(absRepo, ["rev-parse", "--is-inside-work-tree"]);
    if (inside?.trim() !== "true") {
      const hash = createHash("sha256").update(`non-git:${absRepo}`).digest("hex").slice(0, 16);
      return {
        isGitRepo: false,
        head: "none",
        branch: "none",
        dirtyFiles: [],
        codeDirtyFiles: [],
        hasCodeChanges: false,
        fingerprint: hash,
      };
    }
  }

  const head = headOut?.trim() || "UNBORN";
  const branchRaw = (await git(absRepo, ["rev-parse", "--abbrev-ref", "HEAD"]))?.trim();
  const branch = branchRaw && branchRaw !== "HEAD" ? branchRaw : `detached@${head.slice(0, 8)}`;

  const porcelain = (await git(absRepo, ["status", "--porcelain=v1", "-uall"])) ?? "";
  const lines = porcelain.split("\n").filter((l) => l.length > 0);

  const dirtyFiles: string[] = [];
  const untrackedFiles: string[] = [];
  for (const line of lines) {
    const code = line.slice(0, 2);
    let file = line.slice(3).trim();
    if (file.includes(" -> ")) {
      file = file.split(" -> ").at(-1)!.trim();
    }
    if (file.startsWith('"') && file.endsWith('"')) {
      file = file.slice(1, -1);
    }
    dirtyFiles.push(file);
    if (code === "??") {
      untrackedFiles.push(file);
    }
  }

  const codeDirtyFiles = dirtyFiles.filter((f) => !matchesIgnore(f, ignorePatterns));

  const diffText =
    head === "UNBORN"
      ? (await git(absRepo, ["diff", "--cached"])) ?? ""
      : (await git(absRepo, ["diff", "HEAD"])) ?? "";

  const hash = createHash("sha256");
  hash.update(`head:${head}\n`);
  hash.update(`status:\n${lines.filter((l) => !matchesIgnore(l.slice(3).trim(), ignorePatterns)).join("\n")}\n`);
  hash.update(`diff:\n${diffText}\n`);

  // Include untracked file contents (capped) so editing a brand-new file invalidates the receipt
  for (const rel of untrackedFiles.filter((f) => !matchesIgnore(f, ignorePatterns)).sort()) {
    const full = join(absRepo, rel);
    try {
      const info = await stat(full);
      if (info.isFile() && info.size <= 512 * 1024) {
        const buf = await readFile(full);
        hash.update(`untracked:${rel}:${buf.length}:`);
        hash.update(buf);
      } else {
        hash.update(`untracked:${rel}:size:${info.size}:mtime:${info.mtimeMs}\n`);
      }
    } catch {
      hash.update(`untracked:${rel}:missing\n`);
    }
  }

  return {
    isGitRepo: true,
    head,
    branch,
    dirtyFiles,
    codeDirtyFiles,
    hasCodeChanges: codeDirtyFiles.length > 0,
    fingerprint: hash.digest("hex").slice(0, 24),
  };
}
