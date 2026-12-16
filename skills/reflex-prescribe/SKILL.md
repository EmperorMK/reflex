---
name: reflex-prescribe
description: Generates a prescription from Phase 1 findings, severity-ordered, targeting the real files named by top findings. Prescriptions carry no shell commands and grant no approval.
---

# Reflex Prescribe

Consumes findings from `reflex check --json` / `reflex introspect
--json`, or senses a project directly with `--project`.

## Usage

```bash
reflex introspect --json > scorecard.json
reflex prescribe --scorecard scorecard.json
reflex prescribe --project ./my-app --json
reflex prescribe --list-playbooks
```

## Behavior

- Findings are consumed in severity order; info findings do not
  trigger a prescription.
- Target files are the real files named by the top findings, capped
  at the blast-radius limit of 5.
- The prescription embeds the targeted findings with rule, file,
  line, evidence, and fix hints for the evolve proposal step.
- `autoApprove` is always false and grants nothing. Evolve is
  dry-run by default; `--apply` is the only approval.
- No actionable findings means no prescription, exit 0.

## Playbooks

Twelve playbooks: a standard and an overhaul variant per category
(correctness, tests, reliability, maintainability, dependencies,
security). The playbook follows the top finding's category and
severity.
