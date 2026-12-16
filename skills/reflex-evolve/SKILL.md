---
name: reflex-evolve
description: Runs prescriptions through the Phase 2 verified patch loop. Isolated worktree, diff-only patches, baseline and after verification, receipts in .reflex/. Propose-only by default. Provider chosen explicitly in reflex setup; none is a default.
---

# Reflex Evolve

Executes a prescription from reflex-prescribe through the verified
patch loop (`reflex patch` is the same loop without a prescription).

## Usage

```bash
# Propose a verified patch (default, writes nothing in your tree)
reflex evolve --prescription rx.json --project ./my-app

# Apply a verified patch (critical/high also need the second flag)
reflex evolve --prescription rx.json --project ./my-app --apply
reflex evolve --prescription rx.json --project ./my-app --apply --allow-critical-apply

# Mechanical codemods only, no LLM
reflex evolve --prescription rx.json --project ./my-app --codemods-only
```

## How it works

1. **Isolation**: git worktree on a `reflex/*` branch, or a temp copy
   for non-git projects. Dirty trees are refused unless `--allow-dirty`.
2. **Reproduce first**: sensing confirms the targeted findings, and
   allowlisted verification (`bun-test`, `typecheck`) records a baseline.
3. **Diff-only patch**: codemods first where they apply (fallback
   secrets, empty catch blocks), otherwise the LLM must return a
   unified diff. Whole-file output is rejected, context must match
   exactly, blast radius is capped, sensitive files are off limits.
4. **Verify**: targeted findings resolved, no new critical/high,
   verification held against baseline. Regression rejects the patch
   and your tree stays untouched.
5. **Receipt**: every attempt writes `.reflex/receipt-<id>.json`, a
   human summary, and the secret-redacted diff.

`autoApprove` and `metricCommand` inside a prescription grant and
execute nothing. Supported providers, chosen in `reflex setup` with no default:
`ollama` (local), `openai`, `anthropic`, `openai-compatible`, `none`.
