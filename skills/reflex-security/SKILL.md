---
name: reflex-security
description: Security-category view of the Reflex sensing engine. Deterministic local detectors for hardcoded secrets (redacted evidence) and dangerous code patterns. Exit 1 on critical or high findings.
---

# Reflex Security

The security slice of `reflex check`: same engine, same Finding shape,
filtered to the security category. Not a separate regex pile.

## Usage

```bash
reflex security ./my-app
reflex security --project ./my-app --json
reflex security --project ./my-app --verbose
```

Exit codes: 0 ok, 1 critical/high security findings, 2 usage error.

## Detectors

- Secrets: private keys, AWS/GitHub/Slack tokens, bearer tokens, URL
  credentials, hardcoded fallback secrets, generic secret assignments,
  secrets in env files. Evidence is redacted to at most 4 characters.
- Dangerous patterns: eval, Function constructor, shell-enabled or
  interpolated child processes, innerHTML sinks, SQL string
  concatenation, Math.random in security contexts, disabled TLS
  verification, prototype pollution sinks.

Findings in test and fixture files are downgraded in severity, not
hidden. No CVE database is consulted: dependency known-vulnerability
coverage is reported unmeasured, never claimed.
