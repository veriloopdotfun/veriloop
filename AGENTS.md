# AGENTS.md

Rules for every coding agent (Claude Code, Codex, Cursor, OpenCode, Gemini CLI, Windsurf, Antigravity) working in this repository.

## Verification Contract (Evidence Before Confidence)

Never declare a change complete from intuition or a typecheck alone.

1. Run `node dist/cli.js doctor .` (or `npm run build` first if `dist/` is missing).
2. Run `node dist/cli.js verify . --tier all` (or `npm run typecheck && npm run build && npm test`) after edits so a fresh receipt is recorded in `.veriloop/last-receipt.json` and `.veriloop/decisions.tsv`.
3. When verifying multiple git worktrees in parallel, run `veriloop fleet --repo . --tier all --concurrency 3`.

## Engineering Constraints

- Keep runtime dependencies minimal (`commander` and `zod` only). Avoid adding heavy third-party packages when Node >= 20 built-ins suffice.
- Keep the core harness 100% agent-agnostic: CLI + `SKILL.md` + `AGENTS.md` + native hooks + Git `pre-push` are primary; MCP stays strictly opt-in (`--with-mcp`).
- Promote recurring agent mistakes into deterministic checks in `veriloop.json` (`checks[]` / `doctor[]`) instead of adding long prose sections here.
- Never commit private repo names, credentials, tokens, or local user paths into `presets/`, `tests/`, or `README.md`.
