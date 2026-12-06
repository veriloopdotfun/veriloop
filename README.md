# veriloop

**Turn static `SKILL.md` and `AGENTS.md` advice into an executable verification harness, parallel git worktree fleet runner, and self-improving feedback loop for any coding agent.**

Zero SaaS. Zero mandatory API keys. Zero persistent MCP schema bloat. Works with Claude Code, Cursor, Codex CLI, OpenCode, Gemini CLI, Windsurf, Antigravity, and any agent that can run a shell command or `git push`.

---

## What Problem Does `veriloop` Solve?

Every team running coding agents across multiple branches or worktrees hits the same four failure modes:

1. **Prose is advisory, not enforced** — You write rules into `SKILL.md` or `AGENTS.md`, and agents ignore them whenever context gets long.
2. **Parallel worktrees collide** — Running 3 to 6 copies of a repo on separate `git worktree`s breaks dev servers on shared ports, misses fresh-checkout build steps, or pollutes git status with test artifacts.
3. **Premature victory declarations** — Agents run `tsc`, see exit code `0`, and declare "done" without verifying lint, design tokens, unit tests, or runtime flows on the latest diff.
4. **Repeated corrections stay trapped in chat logs** — You correct the same mistake across 10 sessions, yet nothing turns those past session traces into hard automated checks.

```mermaid
flowchart LR
    subgraph BEFORE["Without veriloop (Prose-Only Hope)"]
        direction TB
        B1["Long SKILL.md / AGENTS.md<br/>(advisory prose)"] --> B2["Fresh git worktree<br/>missing deps / build artifacts"]
        B2 --> B3["Parallel agents collide<br/>on same port & files"]
        B3 --> B4["Agent declares 'done'<br/>after typecheck alone"]
        B4 --> B5["Human repeats the same<br/>correction every session"]
    end

    subgraph AFTER["With veriloop (Evidence Before Confidence)"]
        direction TB
        A1["veriloop doctor & setup<br/>(0-token env preflight)"] --> A2["veriloop fleet<br/>(parallel worktrees, deterministic ports)"]
        A2 --> A3["veriloop verify<br/>(logs + diff fingerprint + decisions.tsv)"]
        A3 --> A4["Stop hook / Git pre-push gate<br/>(blocks unverified diffs up to maxBlocks)"]
        A4 --> A5["veriloop trace --extract (BYOA)<br/>(turns mistakes into veriloop.json checks)"]
    end

    BEFORE -. "Replace prose hope with hard gates" .-> AFTER
```

---

## How the Self-Improving Loop Works

`veriloop` closes the loop between **past agent mistakes** and **future automated checks** using **BYOA (Bring Your Own Agent)** and **BYODM (Bring Your Own Decision Model)**:

```mermaid
flowchart TD
    S["1. Past Agent Sessions<br/>Claude Code / Codex JSONL traces"] --> T["2. veriloop trace --extract<br/>Redacts secrets, finds user corrections,<br/>missed triggers & tool errors"]
    T --> BYOA["3. Bring Your Own Agent (BYOA)<br/>claude | codex | opencode | gemini | custom<br/>synthesizes concrete upgrades"]

    BYOA --> C1["veriloop.json<br/>doctor[], setup[], checks[]<br/>(Highest trust: hard scripts)"]
    BYOA --> C2["SKILL.md<br/>Tighter YAML triggers<br/>& step-by-step workflows"]
    BYOA --> C3["AGENTS.md<br/>Minimal judgment rules<br/>only for non-scriptable checks"]

    C1 --> RUN["4. Execute & Gate Every Change"]
    C2 --> RUN
    C3 --> RUN

    RUN --> V1["veriloop verify<br/>Single checkout + receipt"]
    RUN --> V2["veriloop fleet<br/>All git worktrees in parallel<br/>on isolated VERILOOP_PORT"]
    RUN --> V3["veriloop loop<br/>Bounded repair loop feeding<br/>real stderr back to agent"]

    V1 --> GATE["5. Evidence Gate<br/>last-receipt.json + decisions.tsv<br/>Claude/Cursor Stop hook & Git pre-push"]
    V2 --> GATE
    V3 --> GATE
    GATE -. "New sessions feed next audit" .-> S
```

---

## Why CLI + `SKILL.md` + `AGENTS.md` + Hooks (Not MCP-First)

Every coding agent already has a shell tool and loads `SKILL.md` and `AGENTS.md` natively. Running `veriloop` as a fast CLI paired with native hooks and a Git `pre-push` gate avoids pinning permanent MCP tool schemas into every prompt turn. An optional zero-dependency `veriloop mcp` stdio server is included only if you pass `--with-mcp`.

## Supported Coding Agents

| Agent | Native Integration | Setup Command |
| --- | --- | --- |
| **Any Coding Agent** | CLI + `SKILL.md` + `AGENTS.md` + Git `pre-push` gate | `npx skills add veriloopdotfun/veriloop` & `veriloop install --agent agents-md` & `veriloop install --agent git` |
| **Claude Code** | Plugin (`.claude-plugin/`) + `SessionStart` / `UserPromptSubmit` / `Stop` hooks | `claude plugin install veriloopdotfun/veriloop` |
| **Cursor** | Plugin (`.cursor-plugin/`) + native `.cursor/hooks.json` (`--format cursor`) | `veriloop install --agent cursor` |
| **Codex CLI** | `~/.codex/skills/veriloop` + `--driver codex` (`codex exec`) + JSONL trace parser | `veriloop install --agent codex` |
| **OpenCode** | `~/.agents/skills/veriloop` + `--driver opencode` (`opencode run`) | `veriloop install --agent opencode` |
| **Gemini CLI** | `~/.agents/skills/veriloop` + `--driver gemini` (`gemini -p`) | `veriloop install --agent gemini` |
| **Windsurf / Antigravity** | `~/.agents/skills/veriloop` + `AGENTS.md` + Git `pre-push` gate | `veriloop install --agent all` |

---

## Repo & Feature Map (Where Everything Lives)

| Feature / Artifact | Location in Repo | Purpose |
| --- | --- | --- |
| **Universal Skill (`SKILL.md`)** | [`skills/veriloop/SKILL.md`](./skills/veriloop/SKILL.md) | Agent Skills standard workflow installed across `.agents/`, `.claude/`, `.cursor/`, `.codex/` |
| **Repo Contract (`AGENTS.md`)** | [`AGENTS.md`](./AGENTS.md) | Dogfooded universal agent rules for this repo (plus `veriloop install --agent agents-md` for target repos) |
| **Self-Verifier Config** | [`veriloop.json`](./veriloop.json) | Dogfooded `doctor`, `setup`, `checks`, and `stopGate` config for `veriloop` itself |
| **Core Verifier, Loop & Metrics** | [`src/verifier/`](./src/verifier/) | `schema.ts`, `ports.ts`, `fingerprint.ts`, `runner.ts`, `loop.ts`, `decisions-log.ts`, `metrics.ts` (`metrics` + static HTML `report`), `init.ts` |
| **Multimodal Visual Verifier** | [`src/verifier/visual.ts`](./src/verifier/visual.ts) | `veriloop visual`: ~150ms TypeSafe Jev multimodal `noul`, `score`, and `box` spatial assertions (`--above`/`--below`/`--left-of`/`--right-of`, `--compare`) |
| **Polling + Inquiry Supervisor** | [`src/verifier/watch.ts`](./src/verifier/watch.ts) | `veriloop watch`: Orca-inspired polling + Jev/BYODM triage (`wait_in_progress` / `auto_repair` / `ask_human`) + Codex/Claude guided repair + headless `pending-inquiry.json` |
| **Parallel Worktree Fleet** | [`src/fleet/`](./src/fleet/) | `worktrees.ts` (auto-discovers `git worktree`s) & `runner.ts` (parallel isolated execution) |
| **Multi-Agent Drivers (BYOA)** | [`src/agents/drivers.ts`](./src/agents/drivers.ts) | Pluggable `claude`, `codex`, `opencode`, `gemini`, `auto`, and custom `--agent-cmd` stdin runners |
| **Trace Parser & BYOA Extractor** | [`src/skills/trace-parser.ts`](./src/skills/trace-parser.ts), [`trace-analyze.ts`](./src/skills/trace-analyze.ts), [`trace-extract.ts`](./src/skills/trace-extract.ts) | Parses Claude Code / Codex JSONL traces, redacts secrets, flags corrections/missed triggers, and runs BYOA extraction |
| **Skill Linter & Paired A/B Proof** | [`src/skills/lint.ts`](./src/skills/lint.ts), [`minhash.ts`](./src/skills/minhash.ts), [`sbc.ts`](./src/skills/sbc.ts), [`proof-runner.ts`](./src/skills/proof-runner.ts), [`proof-verdict.ts`](./src/skills/proof-verdict.ts) | Catches >200-char descriptions, MinHash trigger overlaps, EARS SBC extraction, and statistical A/B proofs |
| **BYODM Decision Layer** | [`src/decision/`](./src/decision/) | Offline zero-key `local` BM25 + `agent` (BYOA CLI decision model) + `ollama` + `jev` / OpenRouter (`choice` / `noul` / `score`) |
| **Lifecycle Hooks & Plugins** | [`src/hooks/`](./src/hooks/), [`.claude-plugin/`](./.claude-plugin/), [`hooks/hooks.json`](./hooks/hooks.json), [`.cursor-plugin/`](./.cursor-plugin/), [`.cursor/hooks.json`](./.cursor/hooks.json) | `session-start`, quiet `prompt-route`, and bounded `stop-gate` (`--format claude\|cursor\|generic`) |
| **Cross-Agent Installer** | [`src/install/installer.ts`](./src/install/installer.ts) | `veriloop install` for `all`, `agents-md`, `claude`, `cursor`, `codex`, `opencode`, `gemini`, `windsurf`, `antigravity`, `git` |
| **Optional MCP Server** | [`src/mcp/server.ts`](./src/mcp/server.ts) | Zero-dep JSON-RPC 2.0 stdio server (`veriloop mcp`, opt-in via `--with-mcp`) |
| **Starter Preset** | [`presets/pnpm-monorepo.json`](./presets/pnpm-monorepo.json) | External verifier preset that runs with zero files written inside target worktrees |

---

## Quickstart

```bash
# Run directly via npx (Node >= 20)
npx veriloop --help

# Or install globally
npm install -g veriloop

# 1. Install SKILL.md and native hooks across coding agents (zero MCP bloat)
veriloop install --agent all

# 2. Wire the verification contract into your repo's AGENTS.md + Git pre-push gate
veriloop install --agent agents-md --repo .
veriloop install --agent git --repo .

# 3. Scaffold veriloop.json and verify-<app>/SKILL.md from your package.json & AGENTS.md
veriloop init .
```

## Core Workflows

### 1. Audit Past Traces & Extract Hard Checks via BYOA (`trace --extract`)

Feed your existing Claude Code or Codex session logs through `veriloop trace --extract` so your own coding agent distills recurring mistakes into concrete `veriloop.json` checks, `SKILL.md` trigger updates, and minimal `AGENTS.md` rules:

```bash
# Deterministic audit only (0 LLM tokens, local secret redaction)
veriloop trace ~/.claude/projects/<your-project> --runtime claude-code --limit 20
veriloop trace ~/.codex/sessions --runtime codex --limit 20

# BYOA extraction using your own Claude Code / Codex / OpenCode / Gemini CLI
veriloop trace ~/.claude/projects/<your-project> \
  --extract \
  --driver claude \
  --limit 20 \
  --extract-out ./veriloop-audit.md

# Or inspect the exact compact redacted prompt before invoking any agent
veriloop trace ~/.claude/projects/<your-project> --extract-prompt-only
```

### 2. Verify a Single Checkout or All Git Worktrees in Parallel (`doctor`, `setup`, `verify`, `fleet`)

```bash
# Preflight readiness check & deterministic setup (0 LLM tokens)
veriloop doctor .
veriloop setup .

# Verify current checkout (tiers: static | unit | runtime | all)
veriloop verify . --tier static

# Auto-discover every git worktree and verify them concurrently on isolated ports
veriloop fleet --repo /path/to/repo --tier static --concurrency 3

# Use an external preset with zero files written inside target worktrees
veriloop fleet --repo /path/to/repo --config ./presets/pnpm-monorepo.json --tier static --concurrency 3
```

### 3. Bounded Repair Loop with Any Agent Driver (`loop`)

```bash
# Auto-detect installed CLI (claude, codex, opencode, gemini) or specify explicitly
veriloop loop . \
  --driver claude \
  --task "Fix all failing static checks without weakening any rule" \
  --tier static \
  --max-iters 3

# Or plug in any custom agent CLI reading the repair prompt on stdin
veriloop loop . \
  --agent-cmd "codex exec -" \
  --task "Fix failing unit tests" \
  --tier unit

# Inspect the audit trail, terminal metrics, or generate a zero-server HTML report
veriloop decisions .
veriloop metrics .
veriloop report . --out ./.veriloop/report.html
```

### 4. Continuous Polling + Human Inquiry Supervisor (`watch`)

Inspired by Orca's polling-and-inquiry workflow, `veriloop watch` monitors a single repo or an entire multi-worktree fleet, tracks git diff progress across cycles, uses a fast System-1 Decision Model (`jev`, `agent`, `ollama`, or `local`) to triage failures, runs bounded repairs with `--driver codex` (or `claude`), and escalates to a human whenever a worktree stalls or hits an ambiguous product/UX failure:

```bash
# Interactive fleet watch: poll every 30s, Jev triage, auto-repair mechanical bugs with Codex, ask human on stalls
veriloop watch /path/to/repo \
  --fleet \
  --tier static \
  --interval 30 \
  --provider jev \
  --driver codex \
  --auto-repair

# Safe headless / CI / orchestrator mode: observe, triage via Jev, write pending-inquiry.json, exit code 2
veriloop watch /path/to/repo \
  --fleet \
  --tier static \
  --provider jev \
  --driver codex \
  --non-interactive
```

### 5. Fast Multimodal Visual & Spatial Assertions (`visual`)

Verify rendered UI screenshots in one ~150ms round-trip via TypeSafe Jev (`POST https://api.typesafe.ai/v1/systemone`, `TypeSafe-Danger-Zone-Images: true`) using boolean `noul` checks, `score` rubrics, `--compare` baselines, and `box` spatial layout checks (`--above`, `--below`, `--left-of`, `--right-of`):

```bash
veriloop visual ./screenshots/feed.png \
  --noul "Is the translate control visible without overlapping the post header?" \
  --above "the translate button::the post body text" \
  --score "Visual hierarchy and spacing clarity"
```

Exit codes: `0` = PASS, `2` = uncertain (`NEEDS_HUMAN_REVIEW`), `1` = clear FAIL.

### 6. Lint Skills & Run Isolated Paired A/B Proofs (`lint`, `prove`)

```bash
# Catch >200-char truncated descriptions, missing triggers, and MinHash overlaps
veriloop lint

# Emit an anti-injection EARS Skill Behavior Constraint (SBC) extraction prompt
veriloop lint --sbc-prompt ~/.agents/skills/my-skill/SKILL.md

# Run isolated paired A/B proof (with_skill vs baseline) across any driver
veriloop prove ~/.agents/skills/my-skill --tasks ./proofs.json --driver claude --samples 2
```

## BYODM (Bring Your Own Decision Model)

`veriloop` defaults to zero-config offline `local` BM25 (<1 ms, no API keys) and upgrades via one env var:

```bash
# Default: offline local BM25 (<1 ms, zero keys)
export VERILOOP_DECISION_PROVIDER=local

# Bring Your Own Agent CLI as a real semantic Decision Model (zero extra keys or Ollama!)
export VERILOOP_DECISION_PROVIDER=agent
export VERILOOP_DECISION_DRIVER=codex   # or claude | opencode | gemini | auto

# Local small model via Ollama
export VERILOOP_DECISION_PROVIDER=ollama
export VERILOOP_OLLAMA_URL=http://127.0.0.1:11434
export VERILOOP_OLLAMA_MODEL=qwen2.5:1.5b

# TypeSafe Jev calibrated System-1 API (auto-reads ~/.config/typesafe/api_key or TYPESAFE_API_KEY)
export VERILOOP_DECISION_PROVIDER=jev
# Optional overrides:
# export TYPESAFE_API_KEY=...
# export VERILOOP_JEV_MODEL=jev-latest
# Or OpenRouter chat JSON fallback:
# export OPENROUTER_API_KEY=sk-or-v1-...
# export VERILOOP_DECISION_MODEL=google/gemini-2.5-flash-lite
```

## Optional MCP Server

If you use an MCP-only client without shell access, pass `--with-mcp` to `veriloop install` or run `npx -y veriloop mcp` directly over stdio.

## License

MIT
