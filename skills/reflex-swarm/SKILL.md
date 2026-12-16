---
name: reflex-swarm
description: Phase 3 swarm orchestration with Phase 4 outcome memory and Phase 5 opt-in cross-project learning. Specialist agents per finding category (security, correctness, dependencies, reliability, tests, maintainability) under one governor policy, executing only through the Phase 2 verified patch loop, with deterministic reviewer checks and a swarm receipt in .reflex/. Propose-only by default. Provider chosen explicitly in reflex setup; none is a default.
---

# Reflex Swarm

Routes Phase 1 findings to specialist agents and runs each one
through the verified patch loop. `reflex patch` is one loop for one
finding set; `reflex swarm` is the routed, budgeted, reviewed set of
loops.

## Usage

```bash
# Propose verified patches per specialist (default, tree untouched)
reflex swarm ./my-app

# One category, capped agents and LLM budget
reflex swarm ./my-app --category security --max-agents 2 --budget 4

# Mechanical codemods only, no model needed
reflex swarm ./my-app --codemods-only

# Phase 3 behavior, no outcome memory
reflex swarm ./my-app --no-memory

# Opt into cross-project learning for this run (off by default)
reflex swarm ./my-app --cross-project

# Apply verified proposals (critical/high also need the second flag)
reflex swarm ./my-app --apply
reflex swarm ./my-app --apply --allow-critical-apply
```

## How it works

1. **Findings bus**: findings are deduped (exact ids and overlapping
   same file/line/rule-family), ranked by severity, confidence, and
   blast radius (findings sharing a file), and routed to the
   specialist for their category. Same input, same plan.
2. **Specialists**: security and correctness use the large model
   tier, the rest the small tier (`REFLEX_SWARM_MODEL_SMALL` /
   `REFLEX_SWARM_MODEL_LARGE`, or `swarm.models` in
   `reflex.config.ts`). Each specialist gets a focused prompt
   template and a bounded, secret-redacted excerpt budget, never a
   whole-repo dump. Codemod-eligible findings (fallback secrets,
   empty catch blocks) skip the LLM entirely.
3. **Governor**: one policy caps agents run, concurrency (default
   2), total LLM calls, total attempts, wall time, whole-run files
   and changed lines, and the severity floor. Decisions are logged
   in the receipt with reasons. Same-file agents always serialize;
   `--apply` serializes everything.
4. **Execution**: only through the Phase 2 loop (isolated worktree,
   diff-only, reproduce/verify, receipts, approval tiers). No
   direct writes to the user tree. Overlapping verified proposals
   are marked conflict, never merged blindly.
5. **Reviewer**: deterministic checks on every verified proposal
   (diff touches only targeted files, targeted findings resolved,
   no new critical/high, verification held, blast radius, no
   dangerous additions), plus optional fail-closed LLM review
   (`--review-llm`). A veto rejects with recorded reasons. No
   consensus scores.
6. **Memory (Phase 4)**: suppressed findings are excluded from
   routing and counted in the receipt with reasons; ranking adds a
   bounded history adjustment (severity still dominates); each
   specialist prompt carries a redacted history digest inside its
   context budget. Outcomes are recorded serially after the run.
   `--no-memory` reproduces Phase 3 routing exactly;
   `--no-suppress` routes suppressed findings too.
   Cross-project learning (Phase 5) is opt-in per project
   (`--cross-project`, `memory.crossProject`): opted-in projects
   contribute aggregate-only records to a local global store and
   ranking adds a bounded transfer adjustment (capped at half the
   local cap, decayed, conflict-shrunk, local evidence dominant).
   Advisory suppression suggestions from other projects appear in
   the receipt and summary; they never suppress or change routing,
   and never appear for critical security rules. When off, the
   global store is neither read nor written.
7. **Receipt**: one `.reflex/swarm-<id>.json` plus markdown summary:
   routing plan, governor log, per-agent outcomes with model or
   codemod source, totals, secret-redacted. Per-agent patch
   receipts land alongside it.

Exit codes: 0 completed with every executed agent verified (or
nothing to do, or policy skips only), 1 an agent was rejected,
vetoed, in conflict, or skipped because its LLM was unavailable or
failed, 2 usage error.

Not true: no sync between machines and no CVE database. LLM
specialists need a provider chosen in `reflex setup` and reachable; the
codemod path works with no model at all. The webhook never runs
the swarm; it only comments.
