---
name: veriloop
description: >
  Use when setting up a repo/worktree verifier, verifying changes before declaring done,
  running parallel multi-worktree checks, or turning recurring agent mistakes into hard
  executable checks in veriloop.json.
---

# veriloop — Evidence Before Confidence

Never declare a coding task done from intuition or a typecheck alone.

## Workflow
1. **Preflight**: Run `veriloop doctor` (or `veriloop setup` if dependencies/build artifacts are missing in a fresh worktree).
2. **Verify**: Run `veriloop verify --tier static` (or `--tier unit` / `--tier all`) to produce an inspectable evidence directory, a working-tree diff fingerprint receipt (`last-receipt.json`), and a `decisions.tsv` row.
3. **Parallel worktrees**: Run `veriloop fleet --concurrency 3` to verify every git worktree concurrently on deterministic isolated ports without colliding.
4. **Corrections as Code**: When a recurring mistake happens, add a deterministic check to `veriloop.json` (`checks[]`) instead of adding another prose rule to markdown.
5. **Prove skills**: Run `veriloop lint` and `veriloop prove <skill-dir> --tasks <proofs.json>` before adopting or auto-updating any skill.
