# veriloop

**CLI-first verification loops, parallel git worktree fleet checks, native agent hooks, and bounded feedback gates for any coding agent.**

Static `SKILL.md` and `AGENTS.md` prose hits the same ceiling across Claude Code, Cursor, Codex CLI, OpenCode, Gemini CLI, Windsurf, and Antigravity: instructions are advisory, not enforced. `veriloop` is a zero-SaaS, local-first CLI, skill, and hook runtime that turns repo checks and recurring agent mistakes into hard executable gates with zero persistent MCP schema bloat.

## Why CLI + Skills + Hooks (Not MCP-First)

Every coding agent already has a shell tool and loads `SKILL.md` on demand. Invoking `veriloop` as a fast CLI paired with native hooks and a Git `pre-push` gate keeps zero tool schemas permanently pinned in your context window. An optional zero-dependency `veriloop mcp` stdio server is included only if you explicitly opt in (`--with-mcp`).

## Supported Coding Agents

| Agent | Native Integration | One-Command Setup |
| --- | --- | --- |
| **Any Coding Agent** | CLI + standard `.agents/skills/veriloop/SKILL.md` + Git `pre-push` gate | `npx skills add veriloopdotfun/veriloop` & `veriloop install --agent git` |
| **Claude Code** | Plugin (`.claude-plugin/`) + `SessionStart` / `UserPromptSubmit` / `Stop` hooks | `claude plugin install veriloopdotfun/veriloop` |
| **Cursor** | Plugin (`.cursor-plugin/`) + native `.cursor/hooks.json` (`--format cursor`) | `veriloop install --agent cursor` |
| **Codex CLI** | `~/.codex/skills/veriloop` + `--driver codex` (`codex exec`) + JSONL trace parser | `veriloop install --agent codex` |
| **OpenCode** | `~/.agents/skills/veriloop` + `--driver opencode` (`opencode run`) | `veriloop install --agent opencode` |
| **Gemini CLI** | `~/.agents/skills/veriloop` + `--driver gemini` (`gemini -p`) | `veriloop install --agent gemini` |
| **Windsurf / Antigravity** | `~/.agents/skills/veriloop` + CLI + Git `pre-push` gate | `veriloop install --agent all` |

```text
Any Agent via CLI   -> veriloop doctor / setup / verify / fleet (zero MCP schema overhead)
Claude / Cursor     -> SessionStart doctor + quiet BYODM prompt router + bounded Stop gate
Git pre-push hook   -> blocks unverified pushes for agents with zero hook API
veriloop loop       -> verify -> feed failing stderr to claude|codex|opencode|gemini|custom -> re-verify
veriloop fleet      -> parallel verification across every git worktree on isolated ports
```

## Core Capabilities

- **Corrections as Code**: Promote repeated setup steps and agent mistakes into deterministic `veriloop.json` stages (`doctor`, `setup`, `checks`, `cleanup`) instead of adding more prose rules.
- **Evidence Before Confidence**: Every verification run captures per-check stdout/stderr logs, a git diff fingerprint receipt (`last-receipt.json`), and an append-only `decisions.tsv` audit log. Native Stop hooks and Git `pre-push` block unverified diffs (capped at `maxBlocks` so loops stay bounded).
- **Parallel Multi-Worktree Fleet (`veriloop fleet`)**: Auto-discovers every `git worktree`, assigns deterministic isolated ports (`VERILOOP_PORT` / `PORT`) and isolated artifact directories, and verifies all worktrees concurrently without port collisions or polluting target checkouts.
- **Multi-Agent Bounded Loop (`veriloop loop`)**: Runs your verifier, feeds real failing `stderr` evidence into `--driver auto|claude|codex|opencode|gemini|custom` (or any `--agent-cmd`), re-verifies, and records every iteration to `decisions.tsv`.
- **BYODM (Bring Your Own Decision Model)**: Zero-config offline `local` BM25 routing (<1 ms, no API keys), or upgrade via env vars to local **Ollama** small models or **TypeSafe Jev / OpenRouter** calibrated decision models.
- **Skill Quality & Paired A/B Proof**: `veriloop lint` catches >200-char truncated descriptions and MinHash trigger overlaps across `.agents/skills`, `.claude/skills`, `.cursor/skills`, and `.codex/skills`; `veriloop prove` runs isolated paired `with_skill` vs `baseline` evaluation across any agent driver with paired-t confidence intervals and exact sign-flip tests.

## Quickstart

```bash
# Run directly via npx (Node >= 20)
npx veriloop --help

# Or install globally
npm install -g veriloop

# Install SKILL.md and native hooks across coding agents (zero MCP bloat)
veriloop install --agent all

# Add a universal Git pre-push verification gate in the current repo
veriloop install --agent git
```

### Install as a Skill or Plugin

```bash
# Universal Agent Skills installer (works across Claude, Cursor, Codex, OpenCode, Gemini, Antigravity)
npx skills add veriloopdotfun/veriloop

# Claude Code plugin (SessionStart, UserPromptSubmit, and Stop hooks)
claude plugin install veriloopdotfun/veriloop

# Cursor skill + native hooks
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

## Optional MCP Server

If you use an MCP-only client without shell access, pass `--with-mcp` to `veriloop install` or run `npx -y veriloop mcp` directly over stdio.

## License

MIT
