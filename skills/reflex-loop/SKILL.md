---
name: reflex-loop
description: Single-file verified patch loop. Findings in one file are patched in isolation, verified against an allowlisted metric baseline, and proposed with a receipt. Propose-only by default. Provider chosen explicitly in reflex setup; none is a default.
---

# Reflex Loop

The single-file surface of the Phase 2 verified patch loop.

## Usage

```bash
# Propose a verified patch for one file
reflex loop --file src/app.ts --metric bun-test --project ./my-app

# Apply it once verified (critical/high also need the second flag)
reflex loop --file src/app.ts --metric typecheck --project ./my-app --apply

# Program file (goal, target files, constraints, allowlisted metric;
# bash blocks are ignored, never executed)
reflex loop --program program.md --project ./my-app
```

## How it works

1. **Sense** the target file for real findings.
2. **Isolate** in a git worktree (or temp copy) and record the
   baseline: findings present plus the allowlisted metric result.
3. **Patch** with a codemod where one applies, otherwise an LLM
   unified diff. Whole-file output is rejected.
4. **Verify** findings resolved, no new critical/high, metric held
   against baseline. Attempts are bounded and stop at the first
   verified patch.
5. **Propose or apply** under the approval tiers, with a
   secret-redacted receipt in `.reflex/` either way.

No provider is a default. Run `reflex setup` to choose one; with none configured, codemods still propose and LLM attempts fail with a reason naming setup.
