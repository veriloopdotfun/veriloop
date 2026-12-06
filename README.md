# veriloop

**Universal verification loops, parallel git worktree fleet checks, MCP server, and bounded feedback gates for any coding agent.**

Static `SKILL.md` and `AGENTS.md` prose hits the same ceiling across Claude Code, Cursor, Codex CLI, OpenCode, Gemini CLI, Windsurf, and Antigravity: instructions are advisory, not enforced. `veriloop` is a zero-SaaS, local-first CLI and MCP server that turns repo checks and recurring agent mistakes into deterministic, evidence-gated execution.

## Supported Coding Agents

| Agent | Integration | One-Command Setup |
| --- | --- | --- |
| **Any MCP Agent** | Zero-dep MCP stdio server (`veriloop mcp`) | `npx -y veriloop mcp` |
| **Claude Code** | Plugin (`.claude-plugin/`) + `SessionStart` / `UserPromptSubmit` / `Stop` hooks + MCP | `claude plugin install veriloopdotfun/veriloop` or `veriloop install --agent claude` |
| **Cursor** | Plugin (`.cursor-plugin/`) + native `.cursor/hooks.json` + MCP | `veriloop install --agent cursor` |
| **Codex CLI** | `SKILL.md` + MCP + `--driver codex` (`codex exec`) + JSONL trace parser | `veriloop install --agent codex` |
| **OpenCode** | Standard `.agents/skills` + `opencode.json` MCP + `--driver opencode` | `veriloop install --agent opencode` |
| **Gemini CLI** | Standard `.agents/skills` + `.gemini/settings.json` MCP + `--driver gemini` | `veriloop install --agent gemini` |
| **Windsurf / Antigravity** | Standard `.agents/skills` + MCP server config | `veriloop install --agent windsurf` / `--agent antigravity` |
| **Any Agent (Git fallback)** | `.git/hooks/pre-push` diff-fingerprint verification gate | `veriloop install --agent git` |

```text
Any Agent via MCP   -> veriloop_doctor / veriloop_setup / veriloop_verify / veriloop_fleet
Claude / Cursor     -> SessionStart doctor + quiet BYODM prompt router + bounded Stop gate
Git pre-push hook   -> blocks unverified pushes for agents with zero hook API
veriloop loop       -> verify -> feed failing stderr to claude|codex|opencode|gemini|custom -> re-verify
veriloop fleet      -> parallel verification across every git worktree on isolated ports
```

## Core Capabilities

- **Corrections as Code**: Promote repeated setup steps and agent mistakes into deterministic `veriloop.json` stages (`doctor`, `setup`, `checks`, `cleanup`) instead of adding more prose rules.
- **Evidence Before Confidence**: Every verification run captures per-check stdout/stderr logs, a git diff fingerprint receipt (`last-receipt.json`), and an append-only `decisions.tsv` audit log. Stop and pre-push gates block unverified diffs (capped at `maxBlocks` so loops stay bounded).
- **Parallel Multi-Worktree Fleet (`veriloop fleet`)**: Auto-discovers every `git worktree`, assigns deterministic isolated ports (`VERILOOP_PORT` / `PORT`) and isolated artifact directories, and verifies all worktrees concurrently without port collisions or polluting target checkouts.
- **Universal MCP Server (`veriloop mcp`)**: Zero extra runtime dependencies. Exposes `veriloop_doctor`, `veriloop_setup`, `veriloop_verify`, `veriloop_fleet`, `veriloop_decisions`, and `veriloop_lint_skills` over JSON-RPC 2.0 stdio.
- **Multi-Agent Bounded Loop (`veriloop loop`)**: Runs your verifier, feeds real failing `stderr` evidence into `--driver auto|claude|codex|opencode|gemini|custom` (or any `--agent-cmd`), re-verifies, and records every iteration to `decisions.tsv`.
- **BYODM (Bring Your Own Decision Model)**: Zero-config offline `local` BM25 routing (<1 ms, no API keys), or upgrade via env vars to local **Ollama** small models or **TypeSafe Jev / OpenRouter** calibrated decision models.
- **Skill Quality & Paired A/B Proof**: `veriloop lint` catches >200-char truncated descriptions and MinHash trigger overlaps across `.agents/skills`, `.claude/skills`, `.cursor/skills`, and `.codex/skills`; `veriloop prove` runs isolated paired `with_skill` vs `baseline` evaluation across any agent driver with paired-t confidence intervals and exact sign-flip tests.

## Quickstart

```bash
# Run directly via npx (Node >= 20)
npx veriloop --help

# Or install globally
npm install -g veriloop

# Wire SKILL.md, MCP server, and native hooks into all detected agents
veriloop install --agent all

# Add a universal Git pre-push verification gate in the current repo
veriloop install --agent git
```

### Register as an MCP Server

```json
{
  "mcpServers": {
    "veriloop": {
      "command": "npx",
      "args": ["-y", "veriloop", "mcp"]
    }
  }
}
```

Or via CLI for Claude Code / Codex:

```bash
claude mcp add veriloop -- npx -y veriloop mcp
codex mcp add veriloop -- npx -y veriloop mcp
```

### Install as a Skill or Plugin

```bash
# Universal Agent Skills installer (works across Claude, Cursor, Codex, OpenCode, Gemini, Antigravity)
npx skills add veriloopdotfun/veriloop

# Claude Code plugin (includes SessionStart, UserPromptSubmit, and Stop hooks)
claude plugin install veriloopdotfun/veriloop

# Cursor skill + MCP + native hooks
veriloop install --agent cursor
```

## Commands

### 1. Scaffold and Prepare a Repo (`init`, `doctor`, `setup`)

```bash
veriloop init .
veriloop doctor .
veriloop setup .
```

### 2. Verify a Repo or Parallel Multi-Worktree Fleet

```bash
# Single checkout (tiers: static | unit | runtime | all)
veriloop verify --tier static

# Auto-discover and verify all git worktrees concurrently on isolated ports
veriloop fleet --repo /path/to/repo --tier static --concurrency 3

# Use an external preset with zero files written inside target worktrees
veriloop fleet --repo /path/to/repo --config ./presets/pnpm-monorepo.json --tier static --concurrency 3
```

### 3. Bounded Repair Loop with Any Agent Driver

```bash
# Auto-detect installed CLI (claude, codex, opencode, gemini) or pick explicitly
veriloop loop . \
  --driver codex \
  --task "Fix all check-ui violations without disabling any rule" \
  --tier static \
  --max-iters 3

# Or plug in any custom command reading the repair prompt from stdin
veriloop loop . \
  --agent-cmd "aider --yes --message-file -" \
  --task "Fix failing unit tests" \
  --tier unit

# Inspect the audit trail
veriloop decisions .
```

### 4. Lint Skills, Run Paired A/B Proofs, and Audit Traces

```bash
# Lint across ~/.agents/skills, ~/.claude/skills, ~/.cursor/skills, ~/.codex/skills
veriloop lint

# Emit an anti-injection EARS Skill Behavior Constraint (SBC) prompt
veriloop lint --sbc-prompt ~/.agents/skills/my-skill/SKILL.md

# Run isolated paired A/B proof with any agent driver
veriloop prove ~/.agents/skills/my-skill --tasks ./proofs.json --driver claude --samples 2

# Parse Claude Code / Codex JSONL sessions for missed triggers and repeated corrections
veriloop trace ~/.claude/projects/<project> --runtime claude-code
veriloop trace ~/.codex/sessions --runtime codex
```

## BYODM (Bring Your Own Decision Model)

`veriloop` never requires an external API key. Its 3-primitive `DecisionProvider` (`choice` / `noul` / `score`) defaults to zero-config offline `local`, and upgrades with one env var:

```bash
# Default: zero-config local BM25 (<1ms, offline, no keys)
export VERILOOP_DECISION_PROVIDER=local

# Local small model via Ollama
export VERILOOP_DECISION_PROVIDER=ollama
export VERILOOP_OLLAMA_URL=http://127.0.0.1:11434
export VERILOOP_OLLAMA_MODEL=qwen2.5:1.5b

# TypeSafe Jev or OpenRouter calibrated System-1 decision API
export VERILOOP_DECISION_PROVIDER=jev
export VERILOOP_JEV_URL=https://api.typesafe.ai
export VERILOOP_JEV_API_KEY=...
# Or via OpenRouter:
# export OPENROUTER_API_KEY=sk-or-v1-...
# export VERILOOP_DECISION_MODEL=google/gemini-2.5-flash-lite
```

## License

MIT
