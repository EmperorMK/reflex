---
name: reflex-introspect
description: Deterministic local sensing. Structured findings across security, correctness, reliability, maintainability, dependencies, and tests, with measured and unmeasured categories listed honestly.
---

# Reflex Introspect / Check

Read-only, offline, deterministic. Target code is never executed; the
only subprocess is `tsc --noEmit` when the target has a tsconfig and
typescript is available locally, with a secret-scrubbed environment.

## Usage

```bash
reflex check ./my-app              # gate: exit 1 on critical/high findings
reflex check ./my-app --json       # { findings, summary, measured, unmeasured, score }
reflex introspect --project ./my-app
reflex introspect --category security --project ./my-app
reflex introspect --json > scorecard.json
```

Exit codes: check/security 0 ok, 1 critical/high findings, 2 usage
error. Introspect is the report surface: 0 unless usage error.

## Categories and detectors

| Category | Detectors |
|----------|-----------|
| security | Secrets (redacted evidence), dangerous code patterns |
| correctness | TypeScript compiler diagnostics, strict-mode signals, any-density heuristic |
| reliability | Empty catch blocks, branch-density heuristic |
| maintainability | TODO/FIXME/HACK markers, long files, deep nesting heuristic |
| dependencies | Offline risk only: lockfile, unpinned ranges, remote URLs, install scripts |
| tests | Untested source files by name pairing, empty test files, skipped tests |

## Scoring

Score is 100 minus capped severity deductions (critical 25, high 10,
medium 4, low 1, info 0; per-category cap 40), over measured
categories only. Unmeasured categories are listed with reasons. No
CVE database, no runtime analysis, no lint or coverage execution:
those are reported unmeasured, never invented.
