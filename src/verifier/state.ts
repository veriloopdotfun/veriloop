import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { allocateWorktreePort } from "./ports.js";

export interface StateDirOptions {
  /** Explicit override directory (never touches target repo) */
  stateDir?: string;
  /** True when the verifier config lives outside the target repo */
  isExternalConfig?: boolean;
  /** Force external read-only-on-target-repo state storage */
  readOnlyRepo?: boolean;
  /** Optional suffix/namespace for fleet runs */
  namespace?: string;
}

/**
 * Resolve where veriloop writes artifacts (`runs/<id>/`), `last-receipt.json`,
 * `decisions.tsv`, and `stop-gate-state.json`.
 *
 * Zero-pollution guarantee:
 * - If `stateDir` / `VERILOOP_STATE_DIR` is set → writes there.
 * - If `readOnlyRepo` is true OR config is external and repo hasn't adopted `.veriloop` / `veriloop.json`
 *   → writes to `~/.veriloop/workspaces/<slug>-<id>/` so target git worktrees stay 100% clean.
 * - Otherwise (repo has `veriloop.json` or `.veriloop/`) → `<repo>/.veriloop/`.
 */
export function resolveStateDir(
  repoPath: string,
  options: StateDirOptions = {},
): string {
  const absRepo = resolve(repoPath);
  const alloc = allocateWorktreePort(absRepo);
  const envState = process.env.VERILOOP_STATE_DIR;
  const explicit = options.stateDir || envState;

  if (explicit) {
    return options.namespace
      ? join(resolve(explicit), options.namespace, `${alloc.slug}-${alloc.worktreeId}`)
      : resolve(explicit);
  }

  const localConfigExists = existsSync(join(absRepo, "veriloop.json"));
  const localStateExists = existsSync(join(absRepo, ".veriloop"));

  if (options.readOnlyRepo || (options.isExternalConfig && !localConfigExists && !localStateExists)) {
    return join(homedir(), ".veriloop", "workspaces", `${alloc.slug}-${alloc.worktreeId}`);
  }

  return join(absRepo, ".veriloop");
}

export function resolveFleetStateDir(
  repoPath: string,
  explicitStateDir?: string,
): string {
  if (explicitStateDir) {
    return resolve(explicitStateDir);
  }
  if (process.env.VERILOOP_STATE_DIR) {
    return join(resolve(process.env.VERILOOP_STATE_DIR), "fleet");
  }
  const alloc = allocateWorktreePort(resolve(repoPath));
  return join(homedir(), ".veriloop", "fleet", `${alloc.slug}-${alloc.worktreeId}`);
}
