# Reflex

[![npm version](https://img.shields.io/npm/v/reflex-code.svg)](https://www.npmjs.com/package/reflex-code)
[![npm downloads](https://img.shields.io/npm/dm/reflex-code.svg)](https://www.npmjs.com/package/reflex-code)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Your code's reflex. Quality on automatic.**

Reflex is a coding agent swarm: it catches code errors and vulnerabilities and patches them, with the model provider you choose in `reflex setup`. No provider is forced: pick a local one and it runs fully on your machine, pick a hosted one, or pick none and use deterministic sensing and codemods only. (The GitHub About line about running fully on your machine describes that local option.) Phase 0 (foundations and safety gates), Phase 1 (real sensing), Phase 2 (the verified patch loop), Phase 3 (swarm orchestration), Phase 4 (memory and learning), and Phase 5 (opt-in cross-project learning) are in place: deterministic local detectors produce structured findings, specialist agents per finding category work them under one governor policy, every patch is produced and verified in an isolated git worktree before it is proposed, proposals are the default, writing requires explicit approval, and no shell commands come from prescription or program files. Per-project outcome memory suppresses known false positives, adjusts ranking within bounded limits, and briefs specialists from local history; projects that opt in also share aggregate-only outcome records through a local global store, so a rule proven or declined in one repo informs ranking and suppression suggestions in another without any path, code, or reason crossing.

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

### Memory: Outcome Learning Loop (Phase 4)

Reflex remembers per-project outcomes (seen, proposed, applied,
rejected, verified-resolved, suppressed) in `.reflex/memory/` and
uses them to suppress known false positives, adjust ranking within
bounded limits, and brief specialists. Local, redacted, deletable:

```bash
reflex memory status                        # Store, counts, suppressions
reflex memory list                          # Suppressions and recent outcomes
reflex memory suppress <id|rule> --reason "reviewed fixture"
reflex memory suppress <rule> --reason "reviewed" --to-file   # into suppressions.md
reflex memory digest                        # Regenerate .reflex/memory/MEMORY.md
reflex memory export --out memory.json      # Export JSON
reflex memory forget --yes                  # Delete the store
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
CHECK (findings) -> SWARM (route to specialists, governor, review) -> PROPOSE or APPLY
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
3. **Diff-only patches.** Mechanical codemods run first where they apply (hardcoded fallback secrets become env-only, empty catch blocks log the error), clearly labelled in the receipt. Otherwise the LLM (the provider you chose in `reflex setup`) gets the findings and real file contents and must return a unified diff. Whole-file replacement and JSON output are rejected. Context lines must match exactly or the attempt aborts with nothing written. Blast radius is capped (5 files, 400 changed lines by default), paths stay inside the tree, and lockfiles, CI config, and secret files are off limits without `--allow-sensitive-files`.
4. **Verify after.** Sensing re-runs: at least one targeted finding group must be resolved and no new critical/high findings may appear. Verification commands re-run against baseline. Regression, new critical/high, failed context, or timeout rejects the patch; the worktree is discarded (or kept with `--keep-worktree`) and the original tree is untouched.
5. **Approval tiers.** Default is propose-only: diff and receipt land in `.reflex/` and nothing is applied. `--apply` applies a verified diff only if it still applies cleanly to your current tree. Critical/high patches stay propose-only under `--apply` unless `--allow-critical-apply` is also passed. Config can opt into auto-applying verified low/medium mechanical codemod patches (`patch.autoApplyMechanical`); nothing else auto-applies.
6. **Receipts.** Every attempt writes `.reflex/receipt-<id>.json`, a human summary `.reflex/receipt-<id>.md`, and the secret-redacted diff `.reflex/patch-<id>.diff`: findings targeted, baseline, per-attempt source (codemod name or model/provider), verification results, decision with reasons, and timestamps. Attempts are bounded (3 by default, capped at 5, plus a time budget), each from a clean isolation state, stopping at the first verified patch.

```bash
reflex patch --project ./my-app                 # propose a verified patch
reflex patch --project ./my-app --apply         # apply if verified and tier allows
reflex patch --prescription rx.json --project ./my-app --codemods-only
reflex evolve --prescription rx.json --project ./my-app
```

What is not true yet at this layer: one loop patches one finding set at a time. The swarm below routes many finding sets to specialists, but every agent still runs this same loop.

### Swarm orchestration (Phase 3)

`reflex swarm [path]` routes findings to specialist agents, one per category, under a single governor policy. Propose-only is the default, with the same approval tiers as `reflex patch`.

**Specialists.** Security and correctness use the large model tier, dependencies, reliability, tests, and maintainability the small tier. Set tier models with `REFLEX_SWARM_MODEL_SMALL` / `REFLEX_SWARM_MODEL_LARGE` or `swarm.models` in `reflex.config.ts`; unset tiers fall back to `REFLEX_LLM_MODEL`, then the provider default (local Ollama). Each specialist gets a focused prompt template for its category and a bounded context budget of line-numbered excerpts around its findings, secret-redacted before any prompt is built. There are no whole-repo dumps. Codemod-eligible findings (hardcoded fallback secrets, empty catch blocks) skip the LLM entirely, so those categories work with no model running.

**Findings bus.** Findings are deduped (exact ids, and overlapping same file/line/rule-family findings, best severity and confidence kept), ranked by severity, confidence, and blast radius (findings sharing a file), and routed to their category specialist. Routing and ranking are deterministic: same findings and config, same plan. Findings below the severity floor (default `low`), in disabled roles, or over per-agent caps are dropped with recorded reasons.

**Governor.** One policy caps the whole run: agents run (default 6), parallel concurrency (default 2; agents sharing a target file always serialize, and `--apply` serializes everything), total LLM calls (default 12, `--budget`), total attempts (default 12), wall time (default 15 minutes), whole-run blast radius (default 10 files, 800 changed lines), and the severity floor. Calls, attempts, and changed lines are reserved at admission and unused reservation is released, so parallel agents cannot jointly overspend. Every governor decision is logged in the receipt with its reason. CLI flags (`--max-agents`, `--budget`, `--concurrency`, `--time-budget-ms`, `--max-files`, `--max-changed-lines`, `--severity-floor`, `--category`) override `swarm` config, which environment variables override in turn.

**Execution and conflicts.** Agents execute only through the Phase 2 verified patch loop: isolated worktree, diff-only patches, reproduce first, verify after, per-agent receipts, approval tiers. The swarm never writes to your tree directly. Verified proposals whose changed lines overlap on the same file are marked conflict and never merged blindly; the lower-ranked one must be re-run after the other lands. In `--apply` mode, an agent whose target file was already modified by an earlier applied agent is skipped with a conflict reason. A proposal that resolves only some of its targeted finding groups is labelled partial in the receipt.

**Reviewer.** Every verified proposal passes deterministic reviewer checks before the approval tiers: the diff touches only targeted files, targeted findings resolved, no new critical/high findings, verification held against baseline, blast radius within cap, and added lines introduce no new secret or dangerous-pattern sink. Optional LLM review (`--review-llm`, or `swarm.reviewLlm`) runs on top and is fail-closed: a veto, an unparseable reply, or a reviewer failure rejects the proposal with recorded reasons. There are no consensus scores; each check passes or fails with a detail line. `reflex eval` stage 3 points here instead of simulating reviewers.

**Receipts and exit codes.** One run writes `.reflex/swarm-<id>.json` and a markdown summary: routing plan, dropped and duplicate findings, governor log, per-agent outcome with model tier and model name or codemod source, review verdict, totals, all secret-redacted. Per-agent patch receipts and diffs land alongside. Exit codes match check and patch: `0` when the run completed with every executed agent verified (or nothing to do, or policy skips only), `1` when an agent was rejected, vetoed, in conflict, or skipped because its LLM was unavailable or failed, `2` for usage errors.

```bash
reflex swarm ./my-app                              # propose per specialist
reflex swarm ./my-app --category security --budget 4
reflex swarm ./my-app --codemods-only              # no model needed
reflex swarm ./my-app --apply                      # critical/high also need --allow-critical-apply
```

Outcome learning across runs arrived in Phase 4, below. LLM specialists need a provider chosen in `reflex setup` and reachable; when it is down, those agents degrade to skipped-with-reason and write nothing, while codemod categories still propose. The tests specialist cannot create new test files, because Phase 2 patches reject file creation; it unskips or fills in existing test files, and missing-test findings stay partial until a test file exists.

### Memory and learning (Phase 4)

Reflex remembers outcomes per project and gets sharper: it stops re-flagging known false positives, prioritizes what historically mattered, and feeds specialists relevant history. Everything is local files you can inspect and delete.

**Store format, and why it is a hybrid.** Events are JSONL because append, parse, and dedupe want a log; decisions are markdown because humans author and review them; the digest is generated. `.reflex/memory/outcomes.jsonl` is an append-only log, one JSON object per line, with a derived `.reflex/memory/index.json` that can be rebuilt from the log and a generated `.reflex/memory/MEMORY.md` digest (below). Add `.reflex/` to your project's `.gitignore` (this repo does). Records carry finding ids, rules, files, lines, and severities; evidence is stored only in redacted form and secret values are never written. Outcome kinds: `seen`, `proposed`, `applied`, `rejected` (with a reason class: regression, reviewer veto, conflict, user declined, LLM unavailable, verification, other), `verified-resolved`, `reappeared`, `suppressed`, `unsuppressed`. Sources are check runs and patch/swarm receipts; existing receipts in `.reflex/` are ingested automatically on read, idempotent by receipt id, or explicitly with `reflex memory ingest`. A corrupt line is skipped with a warning count and never crashes a run. Retention compacts the log to the most recent `retentionMaxRecords` outcomes (default 5000), always keeping suppressions and ingested-receipt markers.

**Generated digest.** `.reflex/memory/MEMORY.md` is rewritten whenever outcomes change (check, patch, and swarm recording, suppress, unsuppress, decline, ingest) and on demand with `reflex memory digest` (`--stdout` prints instead of writing). It is clearly marked generated and do-not-hand-edit; edits are overwritten and it is never read back as input. Contents: store stats with outcome counts by kind and date range, active suppressions with source, reason, and expiry, the auto-suppression watchlist (rule and file rejection counts against the threshold), a per-rule learning table with ranking adjustments, the last 20 outcomes, and corrupt-line or suppressions.md parse warnings when present. An empty store produces an honest empty digest, and a digest write failure warns without ever failing a check or swarm run.

**suppressions.md: decisions in review.** Human suppression decisions can live in `suppressions.md` at the project root (configurable, see Config), deliberately not under gitignored `.reflex/`, so they are committable and reviewable in PRs. One entry per section:

```markdown
## dangerous-eval in the sandbox harness
- rule: dangerous-eval
- file: src/sandbox.ts
- reason: Reviewed sandbox harness; input is a fixed fixture.
- expires: 2027-01-01
- author: Your Name
```

Fields: `rule` or `finding` (exactly one), `reason` (required), `file` (optional scope), `expires` (optional `YYYY-MM-DD`, end of that date UTC), `author` (optional). Free prose outside entries is ignored, as are HTML comments and fenced code blocks. Parsing is strict per entry: a missing reason, unknown field, malformed date, or duplicate entry is reported with the entry and line, that entry is not applied, and valid entries still apply; check output surfaces the parse warning count. Removing an entry removes the suppression on the next run. File entries merge with store suppressions and are labelled by source everywhere (`file`, `explicit`, `auto`): check human and JSON output, `reflex memory list`, the digest, swarm receipts, and the PR comment count. A reasoned file entry is explicit human action, so it may suppress even a critical security finding; without a reason it is malformed and never applies. `reflex memory suppress ... --to-file` appends a well-formed entry (creating the file with a format header when absent, refusing duplicates) instead of writing to the store; plain `suppress` keeps writing to the store and never rewrites the human file.

**Suppression with accountability.** A finding leaves the gate only three ways. Explicitly, by you, with a reason: `reflex memory suppress <finding-id|rule> --reason "..."` (optionally `--file <path>` and `--expires-days <n>`), reversed with `reflex memory unsuppress <id|rule>`. By a reasoned `suppressions.md` entry, reversed by removing the entry. Or by the repeated-rejection rule: the same rule in the same file rejected by the reviewer or declined by you (`reflex memory decline <finding-id>`) at least `autoSuppressThreshold` times (default 3) creates an auto-suppression that expires after `suppressionReviewDays` (default 90) and then needs fresh rejections to re-trigger. Critical security findings can never be auto-suppressed, only suppressed explicitly with a reason, in the store or in suppressions.md. Suppressed findings are excluded from the gate exit code, the score, prescribe, and swarm routing, but they are always counted and listed with their reason in `reflex check` output and `--json`. `--no-suppress` shows everything; `--no-memory` disables memory entirely, suppressions.md included, and reproduces Phase 3 behavior exactly.

**Prioritization learning.** Swarm bus and prescribe ranking add a bounded history adjustment. For a finding, same rule in the same file counts fully and the same rule elsewhere counts half:

```
raw = 1.5 * min(verifiedResolved, 2)
    + 1.0 * min(reappeared, 2)
    + 0.5 * min(applied, 2)
    - 1.5 * min(reviewerVetoOrUserDeclined, 3)
    - 0.5 * min(otherRejected, 2)
adjustment = clamp(raw, -rankingInfluence, +rankingInfluence)   # default 2, max 5
```

The bound keeps severity dominant: history can reorder peers, never bury a critical under a low. Specialist prompts include a bounded, redacted history digest for their category (past outcomes for those rules and files), counted against the existing context budget. Check and swarm summaries note suppressed counts and history-informed ranking only when memory actually did something.

**Memory CLI.**

```bash
reflex memory status                 # store location, counts, suppressions
reflex memory list                   # active suppressions, recent outcomes
reflex memory suppress <id|rule> --reason "reviewed fixture"
reflex memory suppress <rule> --reason "reviewed" --to-file --author "Your Name"
reflex memory digest                 # regenerate .reflex/memory/MEMORY.md
reflex memory digest --stdout        # print the digest instead
reflex memory unsuppress <id|rule>   # store suppressions; file entries are edited out
reflex memory decline <finding-id>   # record a user decline
reflex memory ingest                 # backfill from existing receipts
reflex memory export --out memory.json
reflex memory forget --yes           # delete the store
reflex memory contribute             # backfill aggregates (opt-in, Phase 5)
reflex memory suggestions            # advisory suggestions from other projects
reflex memory global status          # global aggregate store
```

**Config.** The `memory` section of `reflex.config.ts` sets `enabled`, `storePath`, `suppressionsPath` (default `suppressions.md` at the project root), `autoSuppressThreshold`, `rankingInfluence`, `retentionMaxRecords`, `suppressionReviewDays`, and the Phase 5 cross-project keys below. Environment overrides follow the existing pattern: `REFLEX_MEMORY_ENABLED`, `REFLEX_MEMORY_PATH`, `REFLEX_MEMORY_SUPPRESSIONS_PATH`, `REFLEX_MEMORY_AUTO_SUPPRESS_THRESHOLD`, `REFLEX_MEMORY_RANKING_INFLUENCE`, `REFLEX_MEMORY_RETENTION_MAX_RECORDS`, `REFLEX_MEMORY_SUPPRESSION_REVIEW_DAYS`. No secrets in config. Memory disabled means behavior identical to Phase 3.

**Local PR bot.** The webhook handler in `github-app/` runs the Phase 1 sensing engine over the PR's changed lines when `REFLEX_GITHUB_TOKEN` is configured on your local server, and posts a findings-based comment: severity table, top findings with file:line, suppressed count, and the score with its formula. It updates its previous comment (found by an embedded marker) instead of posting a new one per push. Without a token it falls back to payload-only reviewability analysis, labelled as such. Set `REFLEX_MEMORY_PROJECT` to a local checkout to apply that project's suppressions read-only, suppressions.md included; the comment labels the suppressed count by source (`file`, `explicit`, `auto`) and notes any suppressions.md parse errors. Signature verification is fail-closed: unsigned or badly signed requests get 401, and there is no fallback secret. The webhook only comments; it never patches or applies.

**Privacy.** Local only, redacted, deletable. The store never leaves your machine, holds no secret values, and `reflex memory forget --yes` (or deleting `.reflex/memory/`) removes it completely, generated digest included. `suppressions.md` is a human-owned project file and is never deleted by forget. Empty memory prints empty, honestly.

What is still not true: no CVE database (dependency risk stays a local heuristic), and LLM specialists still need a provider chosen in `reflex setup` and reachable. Changed-line PR sensing covers line detectors only; type errors and dependency risk need a checkout and are unmeasured in the PR comment. Cross-project learning arrived in Phase 5, below, and is opt-in.

### Cross-project learning (Phase 5)

A rule proven in one repo should not start from zero in the next, and a false positive you declined in three repos should not nag you in the fourth. Phase 5 adds a local global aggregate store that opted-in projects contribute to and read from. It is **off by default per project**: set `memory.crossProject: true` in `reflex.config.ts`, `REFLEX_MEMORY_CROSS_PROJECT=1`, or pass `--cross-project` to `reflex check`, `reflex swarm`, `reflex prescribe`, or `reflex memory` (`--no-cross-project` forces it off for one run). When off, the global store is neither read nor written and behavior is exactly Phase 4. `reflex memory status` shows whether this project contributes and reads. `--no-memory` still reproduces Phase 3 exactly.

**What crosses the boundary, and what never does.** The global store (default `~/.reflex/memory/`, config `memory.globalPath`, env `REFLEX_MEMORY_GLOBAL_PATH`) holds `aggregates.jsonl`, a generated `MEMORY.md` digest, and a `salt` file. Aggregate records are constructed field by field through a schema allowlist in code, never by copying local records. What crosses: rule id, category, severity band, outcome kind, rejection reason class, codemod vs LLM source, model tier, blast-radius buckets, a day-bucketed timestamp, and a salted project key. What never crosses: file paths, repo names, remote URLs, code, evidence, secret values, finding ids, suppression reasons, author names, model names. The allowlist is also enforced on load, so a hand-edited aggregates file cannot smuggle identifying fields back in. Leakage fixtures in the test suite plant a distinctive path, repo name, credential, secret, reasons, and author, then assert none of them appear in any global file, the digest, or the export.

**Project identity without leakage.** A project's key is SHA-256 of a salt plus its identity: the normalized origin remote URL when the project is a git checkout with one (credentials stripped, scp-style and URL forms unified, host and path lowercased, trailing `.git` dropped), else the canonical project path. The salt is generated on first opt-in write, stored in the global store directory with mode 0600 where the platform supports it, and never exported, so keys are not reversible by dictionary attack on repo names. Two clones of the same repo share a key; different repos do not. Deleting the global store deletes the salt with it, and project keys from a previous store become unlinkable to new ones.

**Contribution.** When a project has cross-project on, its new local outcomes append aggregate records as they happen, and explicit or suppressions.md rule suppressions contribute a suppression signal (rule only). Contribution is idempotent by deterministic aggregate id (hash of project key plus local outcome id), so re-ingestion never double-counts. `reflex memory contribute` backfills existing local history once, idempotently. A contribution failure warns and never fails check or swarm. Auto-suppressions do not contribute a suppression signal; only human decisions and outcomes do.

**Bounded transfer.** Swarm and prescribe ranking add a cross-project adjustment through the same clamp as local learning, with local evidence always dominating:

```
raw = local-learning coefficients over decay-weighted counts
      for the rule in other projects (own contributions excluded)
decay: age <= globalDecayDays (default 180) weighs 1,
       age <= 2 * globalDecayDays weighs 0.5, older weighs 0
conflict shrink: if weighted resolved+reappeared (P) and weighted
      vetoed/declined (N) are both >= 2, multiply by
      1 - min(P, N) / max(P, N), so evenly split projects cancel
      instead of picking a winner
local dominance: multiply by 1 / (1 + localSignal), where
      localSignal is this project's relevant outcome count for
      the rule
globalAdjustment = clamp(raw * shrink * dominance, -cap, +cap),
      cap = min(globalInfluence, rankingInfluence / 2)
total adjustment = clamp(local + globalAdjustment,
      -rankingInfluence, +rankingInfluence)
```

Specialist prompts may include one bounded line of cross-project context per category (rule precision across N other projects), inside the existing context budget, with no project-identifying detail. The local MEMORY.md digest gains a cross-project section only when the project opted in.

**Suppression suggestions, never silent.** When a rule was declined or explicitly suppressed in at least `memory.suggestionThreshold` other projects (default 3), has no local suppression, and is not a critical security rule, check and swarm output, the digest, and `reflex memory suggestions` show a suggestion with the project count and the exact local command, for example `reflex memory suppress reliability-empty-catch --reason "..."`. Suggestions never suppress, never affect the gate, score, or routing, and never appear for critical security rules. `reflex memory suggestions dismiss <rule>` records a local dismissal that silences the suggestion for `memory.suggestionDismissDays` (default 90).

**Global surfaces.** `reflex memory global status` shows aggregate counts, contributing projects, and per-rule precision (verified-resolved over verified-resolved plus vetoed/declined). `reflex memory global export [--out <file>]` exports aggregates; the salt is never exported. `reflex memory global forget-project` removes only this project's contributions by key. `reflex memory global forget --yes` deletes the whole global store, salt included. The generated global `MEMORY.md` digest carries the per-rule precision table and decay notes under the same do-not-hand-edit discipline. A corrupt global line is skipped with a warning count, never a crash.

**Config.** Phase 5 keys in the `memory` section: `crossProject` (default false), `globalPath` (default `~/.reflex/memory`), `globalInfluence` (default 1, effective cap also at most half of `rankingInfluence`), `globalDecayDays` (default 180), `suggestionThreshold` (default 3), `suggestionDismissDays` (default 90). Environment overrides: `REFLEX_MEMORY_CROSS_PROJECT`, `REFLEX_MEMORY_GLOBAL_PATH`, `REFLEX_MEMORY_GLOBAL_INFLUENCE`, `REFLEX_MEMORY_GLOBAL_DECAY_DAYS`, `REFLEX_MEMORY_SUGGESTION_THRESHOLD`, `REFLEX_MEMORY_SUGGESTION_DISMISS_DAYS`. No secrets in config; the salt is generated locally and lives only in the global store directory.

**Privacy model.** Everything stays on your machine: there is no sync between machines, no server, and no network in cross-project learning. The global store is inspectable and deletable like the project store. Opting a project out stops future contribution and reading immediately; past aggregates remain until `global forget-project` or `global forget` removes them, and they contain nothing that identifies the project beyond its salted key.

What is still not true: no sync between machines (the global store is one machine's file), no CVE database, and live Ollama specialist runs remain unverified on machines without Ollama running; codemod and fake-LLM paths are fully tested and LLM failure degrades to skipped-with-reason. The tests specialist still cannot create new test files.

### Audit status

The original deep audit (5 critical, 12 high, 12 medium, 8 low) drove the phase plan. The criticals, and where each landed:

| Original critical | Fixed in |
|---|---|
| Webhook accepted unsigned requests, hardcoded fallback secret, random PR scores, hosted Zo endpoint | Local-first strip (local server, fail-closed HMAC, deterministic analysis), Phase 4 (real findings over changed lines, comment update) |
| Evolve overwrote files with raw LLM output and shell-ran a metric command from unvalidated JSON | Phase 0 (dry-run proposal, allowlisted metrics, no shell from data), Phase 2 (verified diff-only loop) |
| Introspect cloned via interpolated shell strings and executed target tooling | Phase 0 (argument-array runner, validated refs, read-only sensing), Phase 1 (real detectors, no target execution) |
| Beginner fix-it ran destructive package and formatter commands with no backup | Phase 0 (report-only fix-it) |
| Autofix shell-ran a bash block from markdown, no containment, whole-file LLM writes | Phase 0 (contained, dry-run, bash ignored), Phase 2 (diff-only verified patches, unparseable output aborts) |

### Safety Rules (Phase 0, still in force)

1. **Propose-only by default** - `fix` is report-only, `patch`, `evolve`, and `loop` propose verified diffs, `--apply` writes under the approval tiers
2. **Blast radius limit** - Max 5 files per cycle by default
3. **Path containment** - Writes only inside the project, only to prescribed files
4. **No shell from data** - Commands run as argument arrays; metric commands come from a fixed allowlist, never from JSON or markdown
5. **Read-only analysis** - Target build, audit, and test scripts are never executed during sensing; clones land in fresh temp directories
6. **Secrets stay out** - Commands against a target project run with a scrubbed environment, and finding evidence redacts secret values

---

## Provider setup

No provider is forced on you, and none is a default. Run setup and
pick from every option; an empty answer never chooses for you:

```bash
reflex setup
```

| Option | What it is | Requirements |
|---|---|---|
| `ollama` | Local models on your own machine | No API key; Ollama running, a model pulled |
| `openai` | OpenAI chat completions API | API key in the environment |
| `anthropic` | Anthropic Messages API | API key in the environment |
| `openai-compatible` | Any chat-completions-shaped server: LM Studio, vLLM, OpenRouter, Ollama /v1 | Base URL; key optional |
| `none` | Deterministic sensing and mechanical codemods only | Nothing |

Setup asks for a model (a suggestion is shown, accept or replace it)
and an endpoint (the standard one is prefilled, editable). The
non-secret choice persists to `~/.reflex/config.json`
(`$REFLEX_USER_CONFIG` overrides the path). API keys are never asked
for and never stored: export the provider's key variable yourself.

For scripts:

```bash
reflex setup --provider ollama --yes
reflex setup --provider openai-compatible --endpoint http://localhost:1234/v1 --model local-model
reflex setup --provider none
reflex setup --show   # effective choice, and where it came from
```

`--quick` requires `--provider`; it never picks one for you.

Precedence, highest first: environment (`REFLEX_LLM_PROVIDER`,
`REFLEX_LLM_MODEL`, `REFLEX_LLM_ENDPOINT`, keys), then the user
config written by setup, then the install `reflex.config.ts`, then
unset.

```bash
# Environment equivalents, if you prefer them to setup
export REFLEX_LLM_PROVIDER=openai        # or anthropic, ollama, openai-compatible, none
export OPENAI_API_KEY=...                # or ANTHROPIC_API_KEY / REFLEX_LLM_API_KEY
export REFLEX_LLM_MODEL=gpt-4o
export REFLEX_LLM_ENDPOINT=https://api.openai.com/v1

# Swarm specialist tiers (optional; fall back to REFLEX_LLM_MODEL)
export REFLEX_SWARM_MODEL_SMALL=qwen2.5:3b
export REFLEX_SWARM_MODEL_LARGE=qwen2.5:14b
```

With no provider configured (unset, or `none`), `reflex check`,
prescribe, memory, webhook sensing, and mechanical codemods work
fully. Swarm and patch LLM specialists are skipped with a reason
naming `reflex setup`, and exit codes are unchanged. Nothing
auto-starts or assumes a local model server.

---

## Commands

```bash
# === SETUP ===
reflex setup                      # Choose an LLM provider (all options, no default)
reflex setup --show               # Show effective provider and its source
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
reflex swarm [path]               # Specialist agents under one governor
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
- **LLM** (optional; choose a provider with `reflex setup`, or none)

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
