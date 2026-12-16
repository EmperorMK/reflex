# Sensing Reference (Phase 1)

Reflex no longer scores invented metrics. Sensing produces structured
findings from deterministic local detectors, and the score is derived
transparently from those findings.

## Finding shape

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

Categories: security, correctness, reliability, maintainability,
dependencies, tests. Severities: critical, high, medium, low, info.

## Score formula

```
score = max(0, 100 - totalDeduction)
totalDeduction = sum over measured categories of min(categoryDeduction, 40)
categoryDeduction = sum of severity weights in that category
weights: critical 25, high 10, medium 4, low 1, info 0
```

Unmeasured categories are excluded and listed with reasons. If
nothing was measured, the score is null.

## Measured and unmeasured

- Security, reliability, maintainability: measured whenever code
  files are scanned. Reliability and maintainability signals are
  labelled heuristics with low or medium confidence.
- Correctness: measured only when tsc runs and produces diagnostics
  or a clean result. No tsconfig or no local typescript package
  means unmeasured, with the reason stated.
- Dependencies: offline risk only (lockfile, ranges, URLs, install
  scripts). Known-vulnerability (CVE) coverage is always unmeasured;
  no database is consulted and no network call is made.
- Tests: name-pairing heuristic plus empty and skipped test signals.
  Coverage is not measured; tests are never executed during sensing.
- Runtime behavior, lint results, and build performance are not
  measured in Phase 1.
