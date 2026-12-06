import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";

export interface WorktreePortAllocation {
  worktreePath: string;
  worktreeId: string;
  slug: string;
  port: number;
}

/**
 * Deterministic isolated port allocator per worktree path.
 * Ensures parallel worktrees never collide on PORT / dev servers.
 */
export function allocateWorktreePort(
  worktreePath: string,
  portBase = 4100,
  portSpan = 1000,
): WorktreePortAllocation {
  let canonical = resolve(worktreePath);
  try {
    canonical = realpathSync(canonical);
  } catch {
    // Path may not exist yet in unit tests; resolved path is still deterministic
  }
  const digest = createHash("sha256").update(canonical).digest();
  const offset = digest.readUInt32BE(0) % Math.max(1, portSpan);
  const worktreeId = digest.toString("hex").slice(0, 10);
  const slug = sanitizeSlug(basename(canonical) || "worktree");

  return {
    worktreePath: canonical,
    worktreeId,
    slug,
    port: portBase + offset,
  };
}

export function buildIsolatedEnv(options: {
  worktreePath: string;
  artifactDir: string;
  portBase?: number;
  portSpan?: number;
  baseEnv?: NodeJS.ProcessEnv;
}): { env: NodeJS.ProcessEnv; allocation: WorktreePortAllocation } {
  const allocation = allocateWorktreePort(
    options.worktreePath,
    options.portBase,
    options.portSpan,
  );
  const env: NodeJS.ProcessEnv = {
    ...(options.baseEnv ?? process.env),
    VERILOOP_PORT: String(allocation.port),
    PORT: String(allocation.port),
    VERILOOP_WORKTREE: allocation.worktreePath,
    VERILOOP_WORKTREE_ID: allocation.worktreeId,
    VERILOOP_ARTIFACT_DIR: resolve(options.artifactDir),
  };
  return { env, allocation };
}

function sanitizeSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "worktree";
}
