# Reflex

[![npm version](https://img.shields.io/npm/v/reflex-code.svg)](https://www.npmjs.com/package/reflex-code)
[![npm downloads](https://img.shields.io/npm/dm/reflex-code.svg)](https://www.npmjs.com/package/reflex-code)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Your code's reflex. Quality on automatic.**

Reflex is a fully local coding agent swarm in progress: it will catch code errors and vulnerabilities and patch them automatically, on your machine, with local models by default. Phase 0 (foundations and safety gates), Phase 1 (real sensing), and Phase 2 (the verified patch loop) are in place: deterministic local detectors produce structured findings, patches are produced and verified in an isolated git worktree before they are proposed, proposals are the default, writing requires explicit approval, and no shell commands come from prescription or program files. Swarm orchestration and outcome learning are the next phases.

Your code fixes itself on reflex.

![Reflex Logo](reflex-logo.svg)

![Reflex Pipeline](reflex-diagram.png)

---


## Quick Start

### Install

```bash
npm install -g reflex-code
```

Or with Bun:

```bash
bun install -g reflex-code
```

### Run

```bash
# Diagnose your codebase
reflex introspect --project ./my-app

# Diagnose a GitHub repo
reflex introspect --project https://github.com/owner/repo

# Full self-enhancement cycle
reflex full-cycle --project ./my-app
```

---

## The Problem

Technical debt compounds silently. Every sprint, code quality degrades — type coverage slips, tests go unwritten, complexity grows, dependencies rot. By the time you notice, it's a two-week refactor nobody has time for.

Code reviews catch symptoms, not root causes. Linters flag violations but can't explain *why*. CI fails but doesn't suggest fixes.

**Reflex closes the loop.** It diagnoses, prescribes, and treats — automatically.

---

## Dev Tools (from CodeRabbit & Others)

### Plan Generator

Turn vague ideas into clear phased plans:

```bash
reflex plan "add user authentication"
```

**Output:**
```
═ DEVELOPMENT PLAN: USER AUTHENTICATION ═

┌─ PHASE 1: Research & Design ─────────────
│  Tasks:
│  □ Analyze requirements
│  □ Design auth flow
│  □ Choose auth provider
│  Risks:
│  ⚠ Unclear OAuth scope requirements
└──────────────────────────────────────────────

┌─ PHASE 2: Implementation ───────────────────
│  Tasks:
│  □ Set up auth middleware
│  □ Implement login/register endpoints
│  □ Add session management
│  Dependencies:
│  → Design approved
└──────────────────────────────────────────────
```

### Pre-commit Hook

Quality gate before every commit:

```bash
reflex pre-commit --install   # Install git hook
reflex pre-commit --fix       # Auto-fix issues
```

### Analytics Tracking

Track quality over time:

```bash
reflex analytics --record     # Save current score
reflex analytics --weekly     # Weekly trends
```

### Risk Scoring

Calculate PR risk level:

```bash
reflex risk --files 15 --lines 300 --database
```

### Knowledge Graph

Ask questions about your codebase:

```bash
reflex graph --question "how does auth work?"
reflex graph --format mermaid > graph.md
```

## Predictive Features



### Simulate — Pre-Merge Prediction

Predict what breaks before you ship:

```bash
reflex simulate                    # Simulate current uncommitted changes
reflex simulate --pr 42            # Simulate a PR before merge
reflex simulate --json            # JSON output for CI gates
```

**Output:**
```
═ REFLEX SIMULATION RESULTS ═

Analyzing: 3 files changed, +127/-45 lines

┌─ SCENARIO RUNS ─────────────────────────────┐
│  ✓ Happy path: User login                   │
│  ⚠ Edge case: SSO re-auth after timeout     │
│    → BLOCKED: Session not cleared properly  │
│  ⚠ Edge case: Legacy config users           │
│    → RISK: Config schema mismatch           │
└──────────────────────────────────────────────┘

RISK SCORE: 34/100 (MEDIUM)

RECOMMENDATION: Fix HIGH issues before merge.
════════════════════════════════════════════════
```

### Memory — Production Learning Loop

Every resolved incident teaches the model:

```bash
reflex memory --status                      # View memory stats
reflex memory --search "checkout failed"    # Search past incidents
reflex memory --add "Fixed X by doing Y"    # Add resolved incident
reflex memory --insights --files auth.ts    # Get insights for changes
```

### Context — Engineering Context Graph

Connect code, tickets, PRs, decisions into one graph:

```bash
reflex context "why does checkout fail?"    # Natural language query
reflex context --trace "auth timeout"       # Trace root cause
reflex context --who-owns "payment-service" # Find owner
reflex context --graph --format mermaid     # Export graph
```


---

## Ways to Import Your Code

### 1. CLI — Local Project or GitHub URL (All Users)
```bash
# Local project
reflex introspect --project ./my-app
reflex check ./my-app

# GitHub repository (public or private)
reflex introspect --project https://github.com/username/my-app
reflex check https://github.com/username/repo

# GitHub shorthand
reflex introspect --project username/repo
```
Best for: Private repos, local development, CI/CD, remote analysis.

### 2. CLI — Natural Language (Beginners)
```bash
reflex ask "check my code in this folder"
reflex ask "fix the problems"
```
Just describe what you want. No flags, no commands to memorize.

### 3. GitHub Webhook (Teams, local server)
Run the PR webhook on your own machine with `bun run webhook`, then point
your repo webhook at your own URL or tunnel. No hosted Reflex service.
See: [github-app/README.md](github-app/README.md)


## CLI Reference

The CLI is fully available. Use it for:

- Local development
- CI/CD pipelines
- Private repositories
- Batch analysis
- Custom configurations

### Quick Commands

```bash
reflex check [path]              # Findings gate (exit 1 on critical/high)
reflex fix [path]                # Report issues (report-only)
reflex ask "your question"       # Natural language Q&A
```

### Options

```bash
--project <path>     # Project directory (default: current)
--json               # JSON output for scripts
--verbose            # Detailed breakdown
--dry-run            # Preview fixes without applying
--max <n>            # Max cycles (for full-cycle)
```

---


## How It Works

### The Reflex Loop

```
CHECK (findings) -> PRESCRIBE -> PATCH (isolated, verified) -> PROPOSE or APPLY -> (repeat)
```

1. **Check / Introspect** - Deterministic local detectors produce structured findings. No LLM is needed for sensing, target code is never executed, and anything not measured is listed with a reason instead of being invented.
2. **Prescribe** - Consumes findings in severity order and generates a prescription targeting the real files named by the top findings, capped at 5 files. Prescriptions carry no shell commands and grant no approval.
3. **Patch / Evolve** - The verified patch loop (below) produces a diff in isolation, proves it, and proposes it. Writing to your tree requires the explicit `--apply` flag; `autoApprove` inside a prescription grants nothing.
4. **Verify** - Targeted findings resolved, no new critical/high findings, and allowlisted verification commands (`bun-test`, `typecheck`) held against their baseline. Any regression rejects the patch and your tree stays untouched.

### Detectors (Phase 1)

All detectors are deterministic, read-only, offline, and contained to the project root. They respect basic `.gitignore` patterns, skip `node_modules`, `.git`, `dist`, `build`, `vendor`, and similar directories, and cap scanned files (2000) and file size (512 KB). Findings in test and fixture files are downgraded in severity, not hidden.

| Detector | Category | What it finds |
|----------|----------|---------------|
| Secrets | security | Private keys, AWS/GitHub/Slack tokens, bearer tokens, URL credentials, hardcoded fallback secrets, generic secret assignments, secrets in env files. Evidence is redacted to at most 4 characters. |
| Dangerous patterns | security | `eval`, Function constructor, shell-enabled or interpolated child processes, `innerHTML` sinks, SQL string concatenation, `Math.random` in security contexts, disabled TLS verification, prototype pollution sinks. |
| TypeScript | correctness | Real `tsc --noEmit` diagnostics when the target has a tsconfig and typescript is available locally; strict-mode and missing-tsconfig signals. Otherwise correctness is reported unmeasured. |
| Dependencies | dependencies | Offline risk only: missing lockfile, unpinned (`*`/`latest`) ranges, git/http/local dependency URLs, install lifecycle scripts, invalid package.json. |
| Test signals | tests | Source files without a matching test file (name-pairing heuristic), empty test files, skipped tests. |
| Markers and heuristics | maintainability, reliability, correctness | TODO/FIXME/HACK markers, empty catch blocks, long files, branch density, deep nesting, explicit `any` density. Heuristics are labelled as heuristics with low or medium confidence. |

### Finding format

Every finding, in human and JSON output alike, has one shape:

```json
{
  "id": "stable hash of rule, file, line, column",
  "rule": "dangerous-eval",
  "category": "security",
  "severity": "critical",
  "file": "src/run.ts",
  "line": 12,
  "column": 3,
  "message": "eval() executes dynamically built code",
  "evidence": "short snippet, secrets redacted",
  "confidence": "high",
  "source": "dangerous-patterns",
  "fixHint": "Remove eval. Parse data with JSON.parse or a real parser instead."
}
```

Categories: `security`, `correctness`, `reliability`, `maintainability`, `dependencies`, `tests`. Severities: `critical`, `high`, `medium`, `low`, `info`.

`reflex check --json` emits `{ findings, summary, measured, unmeasured, score }` plus compatibility fields. The same project content always produces byte-identical findings and score: findings are sorted deterministically and carry no timestamps.

### Scoring

```
score = max(0, 100 - totalDeduction)
totalDeduction = sum over measured categories of min(categoryDeduction, 40)
categoryDeduction = sum of severity weights in that category
weights: critical 25, high 10, medium 4, low 1, info 0
```

Unmeasured categories are excluded and listed with reasons. If nothing was measured, the score is `null`, never a default number.

### Exit codes

`reflex check` and `reflex security` are gates: exit `0` when there are no critical or high findings, `1` when there are, and `2` for usage errors. `reflex introspect` is the report surface and exits `0` unless there is a usage error.

### What is not measured yet

- No CVE database is consulted, so known-vulnerability coverage for dependencies is unmeasured. Dependency findings cover only offline-observable risk.
- No runtime or dynamic analysis: target code, build scripts, audit tooling, and tests are never executed during sensing. The only subprocess is `tsc --noEmit` when available, with a secret-scrubbed environment.
- No lint execution, no coverage measurement, no build performance. Those categories do not appear as invented numbers.

### Verified patch loop (Phase 2)

`reflex patch` is the patch surface; `reflex evolve` (prescription input) and `reflex loop` (single file) run on the same loop, and `reflex full-cycle` chains check, prescribe, and patch. Propose-only is the default everywhere.

How one attempt works:

1. **Isolation.** The patch is produced in a git worktree on a dedicated `reflex/*` branch, or in a copied temp tree when the project is not a git repo. A dirty working tree is refused unless `--allow-dirty` says to patch from HEAD. Your tree is never the scratch space.
2. **Reproduce first.** Sensing re-runs in the isolation tree to confirm the targeted findings are present, and allowlisted verification commands (`bun-test`, `typecheck`, chosen by project signals or `--metric`) record a baseline. A failing baseline refuses unless `--allow-baseline-failure` judges regression as no-new-failures where failure counts are measurable.
3. **Diff-only patches.** Mechanical codemods run first where they apply (hardcoded fallback secrets become env-only, empty catch blocks log the error), clearly labelled in the receipt. Otherwise the LLM (local Ollama by default) gets the findings and real file contents and must return a unified diff. Whole-file replacement and JSON output are rejected. Context lines must match exactly or the attempt aborts with nothing written. Blast radius is capped (5 files, 400 changed lines by default), paths stay inside the tree, and lockfiles, CI config, and secret files are off limits without `--allow-sensitive-files`.
4. **Verify after.** Sensing re-runs: at least one targeted finding group must be resolved and no new critical/high findings may appear. Verification commands re-run against baseline. Regression, new critical/high, failed context, or timeout rejects the patch; the worktree is discarded (or kept with `--keep-worktree`) and the original tree is untouched.
5. **Approval tiers.** Default is propose-only: diff and receipt land in `.reflex/` and nothing is applied. `--apply` applies a verified diff only if it still applies cleanly to your current tree. Critical/high patches stay propose-only under `--apply` unless `--allow-critical-apply` is also passed. Config can opt into auto-applying verified low/medium mechanical codemod patches (`patch.autoApplyMechanical`); nothing else auto-applies.
6. **Receipts.** Every attempt writes `.reflex/receipt-<id>.json`, a human summary `.reflex/receipt-<id>.md`, and the secret-redacted diff `.reflex/patch-<id>.diff`: findings targeted, baseline, per-attempt source (codemod name or model/provider), verification results, decision with reasons, and timestamps. Attempts are bounded (3 by default, capped at 5, plus a time budget), each from a clean isolation state, stopping at the first verified patch.

```bash
reflex patch --project ./my-app                 # propose a verified patch
reflex patch --project ./my-app --apply         # apply if verified and tier allows
reflex patch --prescription rx.json --project ./my-app --codemods-only
reflex evolve --prescription rx.json --project ./my-app
```

What is not true yet: there is no swarm of specialist agents and no outcome learning (Phases 3 and 4). One loop, one patch at a time, verified before it is offered.

### Safety Rules (Phase 0, still in force)

1. **Propose-only by default** - `fix` is report-only, `patch`, `evolve`, and `loop` propose verified diffs, `--apply` writes under the approval tiers
2. **Blast radius limit** - Max 5 files per cycle by default
3. **Path containment** - Writes only inside the project, only to prescribed files
4. **No shell from data** - Commands run as argument arrays; metric commands come from a fixed allowlist, never from JSON or markdown
5. **Read-only analysis** - Target build, audit, and test scripts are never executed during sensing; clones land in fresh temp directories
6. **Secrets stay out** - Commands against a target project run with a scrubbed environment, and finding evidence redacts secret values

---

## LLM Integration

Reflex supports multiple LLM backends:

### Ollama (Local, Default)

Reflex is local-first. With no configuration it uses Ollama on your own
machine, no account and no API key:

```bash
ollama pull qwen2.5:3b
reflex introspect --project ./my-app
```

### BYO-Model

Cloud providers are opt-in. Configure your own LLM:

```bash
# OpenAI
export REFLEX_LLM_PROVIDER=openai
export REFLEX_LLM_API_KEY=sk-xxx
export REFLEX_LLM_MODEL=gpt-5.4

# Anthropic
export REFLEX_LLM_PROVIDER=anthropic
export REFLEX_LLM_API_KEY=sk-ant-xxx
export REFLEX_LLM_MODEL=claude-opus-4-6

# Ollama (local, this is the default)
export REFLEX_LLM_PROVIDER=ollama
export REFLEX_LLM_MODEL=qwen2.5:3b

# Custom OpenAI-compatible endpoint
export REFLEX_LLM_PROVIDER=openai
export REFLEX_LLM_ENDPOINT=https://my-api.com/v1
export REFLEX_LLM_API_KEY=xxx
```

---

## Commands

```bash
# === SETUP ===
reflex setup                      # Interactive setup wizard
reflex llm --config               # Show LLM configuration
reflex llm --test                 # Test LLM connection

# === ANALYSIS ===
reflex check [path]               # Findings gate (exit 1 on critical/high)
reflex introspect [options]       # Detailed analysis
reflex security [options]         # Security findings (exit 1 on critical/high)
reflex risk --pr 42               # Calculate PR risk

# === FIXES ===
reflex fix [path]                 # Report issues (report-only)
reflex prescribe [options]        # Generate fix plan
reflex evolve [options]           # Execute fixes
reflex full-cycle [options]       # Complete self-healing loop

# === PLANNING ===
reflex plan "your idea"           # Generate development plan
reflex interview                  # Socratic requirements gathering
reflex graph --question "..."     # Ask about codebase

# === HELP ===
reflex unstuck --problem "..."    # Debug help with personas
reflex ask "your question"        # Natural language Q&A
reflex explain <metric>           # Plain English docs

# === DEV TOOLS ===
reflex eval --artifact <path> --seed <file>   # Three-stage verification
reflex pre-commit --install       # Install git hook
reflex pre-commit --fix           # Auto-fix on commit
reflex analytics --record         # Track quality over time
```

### Common Options

```bash
--project <path>     # Project directory (default: current)
--json               # JSON output for scripts
--verbose            # Detailed breakdown
--dry-run            # Preview fixes without applying
--max <n>            # Max cycles (for full-cycle)
--scorecard <file>   # Input scorecard (for prescribe)
--prescription <file> # Input prescription (for evolve)
```

### Examples

```bash
# Analyze a GitHub repo
reflex check https://github.com/owner/repo

# Analyze local project
reflex introspect --project ./my-app

# JSON output for CI/CD
reflex introspect --project . --json > scorecard.json

# Full autonomous healing
reflex full-cycle --project ./my-app --max 3

# Security scan
reflex security --project ./my-app --json

# Get unstuck on a bug
reflex unstuck --problem "I keep hitting null pointer exceptions"

# Ask about your code
reflex ask "Why is my build slow?"
```

---

## Deployment

### Docker

```bash
docker build -t reflex .
docker run -v /path/to/project:/project reflex introspect --project /project
```

### Docker Compose

```yaml
# docker-compose.yml included
docker-compose up  # Runs weekly scheduled introspection
```

### GitHub Actions

```yaml
# .github/workflows/reflex.yml included
# Runs every Monday at 6am UTC
# Opens an issue with scorecard and recommendations
```

### Bun CLI

```bash
bun link  # Install globally
reflex introspect --project ./my-app
```

---

## Skill Reference

Reflex is built as modular skills that run locally with Bun:

| Skill | Purpose |
|-------|---------|
| `reflex-introspect` | Deterministic findings (check/introspect) |
| `reflex-security` | Security-category findings view |
| `reflex-core` | Shared safety, config, findings, and sensing engine |
| `reflex-prescribe` | Prescription from findings |
| `reflex-evolve` | Evolution executor |
| `reflex-loop` | Single-metric optimization |
| `reflex-interview` | Socratic requirements |
| `reflex-eval` | Three-stage verification |
| `reflex-unstuck` | 9 debug personas |

Each skill can be used independently:

```bash
bun skills/reflex-introspect/scripts/introspect.ts --project ./app
bun skills/reflex-unstuck/scripts/unstuck.ts --problem "async race condition"
```

---

## Reflex Personas (9 Total)

When you're stuck on a problem, Reflex has 9 lateral-thinking personas:

| Persona | When to Use |
|---------|-------------|
| **Debugger** | Errors, exceptions, crashes |
| **Investigator** | Unexpected behavior, confusion |
| **Pruner** | Overwhelming complexity |
| **Structurer** | Coupling, fragility |
| **Polisher** | Code quality, technical debt |
| **Challenger** | Questioning the approach |
| **Prototyper** | Analysis paralysis, design decisions |
| **Automator** | Repetitive work, toil |
| **Shipper** | Perfectionism, release blocking |

```bash
reflex unstuck --problem "I keep hitting null pointer exceptions"
# → Auto-selects Debugger persona

reflex unstuck --persona structurer
# → Get Structurer's perspective
```

---

## Example Output

```
$ reflex check ./my-app

========================================
  REFLEX CHECK
========================================
  Findings: 3 (critical 1, high 1, medium 0, low 1, info 0)
  Scanned files: 42
  Score: 61/100
  Measured: security, correctness, reliability, maintainability, dependencies, tests
  Unmeasured: dependencies (cve-database): No offline CVE database; known-vulnerability coverage is not measured
----------------------------------------
  CRITICAL (1)
    [dangerous-eval] src/run.ts:12 (security, confidence high)
      eval() executes dynamically built code
  HIGH (1)
    [dependencies-unpinned-range] package.json:14 (dependencies, confidence high)
      dependencies entry left uses an unpinned range (latest): any future version can land without review
  LOW (1)
    [tests-untested-file] src/util.ts:1 (tests, confidence medium)
      Heuristic: no test file with a matching name for this source file
========================================
```

Exit code is 1 here, because critical and high findings exist. Add `--json` for machine-readable findings, `--verbose` for fix hints.

---

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                      DEVELOPER                               │
│   • Approves critical playbooks                             │
│   • Receives findings reports                               │
│   • Can override governor                                   │
└────────────────────────────┬────────────────────────────────┘
                             │
         ┌───────────────────┼───────────────────┐
         ▼                   ▼                   ▼
  ┌─────────────┐     ┌─────────────┐     ┌─────────────┐
  │ INTROSPECT  │────▶│  PRESCRIBE  │────▶│   EVOLVE    │
  │ (diagnose)  │     │   (plan)    │     │  (execute)  │
  │             │     │             │     │             │
  │  findings   │     │ 12 playbooks│     │ proposals   │
  │ Score 0-100 │     │ Governor    │     │ Pre/post    │
  └─────────────┘     └─────────────┘     └─────────────┘
         │                   │                   │
         └───────────────────┼───────────────────┘
                             ▼
                      ┌─────────────┐
                      │   VERIFY    │
                      │  (revert    │
                      │   on fail)  │
                      └─────────────┘
```

---

## Requirements

- **Bun** v1.0+ (runtime) — [Install](https://bun.sh) | Works on Windows, Mac, Linux
- **TypeScript** (for type analysis)
- **Git** (for snapshots/rollback)
- **LLM** (local Ollama by default, or OpenAI / Anthropic if you opt in)

---

## Credits

**Inspiration & Attribution**

Reflex was inspired by and borrows concepts from:

- **[Zouroboros](https://github.com/marlandoj/zouroboros-seedkit)** — Self-enhancement loop, introspect/prescribe/evolve architecture, adapted from [Q00/ouroboros](https://github.com/Q00/ouroboros)
- **[BugBunny.ai](https://bugbunny.ai)** — Autonomous security testing, simulation before merge, production incident learning
- **[CodeRabbit](https://coderabbit.ai)** — AI code review patterns, PR analysis, risk scoring
- **[karpathy/autoresearch](https://github.com/karpathy)** — Single-metric optimization loop concept

Built to run fully on your own machine.

---

## License

[MIT License](LICENSE) - Copyright (c) 2026 Emperor M.K.

---


---

**Emperor M.K** ([@EmperorMK](https://github.com/EmperorMK), emperormk07@gmail.com), X [@EmperorMK_01](https://x.com/EmperorMK_01), Telegram [@emperormk01](https://t.me/emperormk01)
