import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface DiscoveredWorktree {
  path: string;
  name: string;
  head: string;
  branch: string;
  detached: boolean;
  bare: boolean;
  prunable: boolean;
  locked: boolean;
}

/**
 * Parse `git worktree list --porcelain` output into structured entries.
 */
export function parseWorktreeListPorcelain(output: string): DiscoveredWorktree[] {
  const blocks = output
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);

  const worktrees: DiscoveredWorktree[] = [];

  for (const block of blocks) {
    let wtPath = "";
    let head = "";
    let branch = "";
    let detached = false;
    let bare = false;
    let prunable = false;
    let locked = false;

    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) {
        wtPath = line.slice("worktree ".length).trim();
      } else if (line.startsWith("HEAD ")) {
        head = line.slice("HEAD ".length).trim();
      } else if (line.startsWith("branch ")) {
        branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
      } else if (line === "detached") {
        detached = true;
      } else if (line === "bare") {
        bare = true;
      } else if (line.startsWith("prunable")) {
        prunable = true;
      } else if (line.startsWith("locked")) {
        locked = true;
      }
    }

    if (!wtPath) continue;
    worktrees.push({
      path: resolve(wtPath),
      name: basename(wtPath) || wtPath,
      head: head || "unknown",
      branch: branch || (detached ? `detached@${head.slice(0, 8)}` : "unknown"),
      detached,
      bare,
      prunable,
      locked,
    });
  }

  return worktrees;
}

export interface DiscoverWorktreesOptions {
  repoPath?: string;
  paths?: string[];
  includePrunable?: boolean;
}

export async function discoverWorktrees(
  options: DiscoverWorktreesOptions,
): Promise<DiscoveredWorktree[]> {
  const byPath = new Map<string, DiscoveredWorktree>();

  if (options.repoPath) {
    const absRepo = resolve(options.repoPath);
    try {
      const { stdout } = await execFileAsync(
        "git",
        ["-C", absRepo, "worktree", "list", "--porcelain"],
        { timeout: 15_000, maxBuffer: 5 * 1024 * 1024 },
      );
      for (const wt of parseWorktreeListPorcelain(stdout)) {
        if (wt.bare) continue;
        if (wt.prunable && !options.includePrunable) continue;
        if (!existsSync(wt.path)) continue;
        byPath.set(wt.path, wt);
      }
    } catch {
      // Fallback: treat repoPath itself as a single target if not a git repo
      if (existsSync(absRepo)) {
        byPath.set(absRepo, {
          path: absRepo,
          name: basename(absRepo),
          head: "none",
          branch: "none",
          detached: false,
          bare: false,
          prunable: false,
          locked: false,
        });
      }
    }
  }

  for (const rawPath of options.paths ?? []) {
    const abs = resolve(rawPath);
    if (!existsSync(abs) || byPath.has(abs)) continue;
    let head = "unknown";
    let branch = "unknown";
    try {
      const [{ stdout: h }, { stdout: b }] = await Promise.all([
        execFileAsync("git", ["-C", abs, "rev-parse", "HEAD"], { timeout: 5_000 }),
        execFileAsync("git", ["-C", abs, "rev-parse", "--abbrev-ref", "HEAD"], { timeout: 5_000 }),
      ]);
      head = h.trim();
      branch = b.trim() === "HEAD" ? `detached@${head.slice(0, 8)}` : b.trim();
    } catch {
      // Non-git explicit directory
    }
    byPath.set(abs, {
      path: abs,
      name: basename(abs),
      head,
      branch,
      detached: branch.startsWith("detached@"),
      bare: false,
      prunable: false,
      locked: false,
    });
  }

  return [...byPath.values()];
}
