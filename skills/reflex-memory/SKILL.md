---
name: reflex-memory
description: Phase 4 outcome memory and Phase 5 opt-in cross-project learning. Hybrid store: append-only JSONL outcome log in .reflex/memory/ with a generated MEMORY.md digest, plus human-authored suppressions.md at the project root. Accountable suppression, bounded ranking influence, specialist history digests. Opted-in projects share aggregate-only records through a local global store with bounded transfer and advisory suppression suggestions. Local, redacted, deletable.
---

# Reflex Memory

Reflex remembers outcomes per project and gets sharper: known false
positives stop re-flagging, historically proven rules rank up,
repeatedly vetoed ones rank down, and specialists get a bounded
history digest. Everything is local files you can inspect and
delete. Empty memory prints empty, honestly.

## Store

Events are JSONL because append, parse, and dedupe want a log;
decisions are markdown because humans author and review them; the
digest is generated.

- `.reflex/memory/outcomes.jsonl`: append-only log, one JSON object
  per line (outcomes, suppressions, ingested-receipt markers).
- `.reflex/memory/index.json`: derived counts, rebuilt from the log.
- `.reflex/memory/MEMORY.md`: generated digest, rewritten whenever
  outcomes change and via `reflex memory digest` (`--stdout` prints
  it). Marked do-not-hand-edit, never read back as input. Store
  stats, active suppressions by source, auto-suppression watchlist,
  per-rule learning table, last 20 outcomes, parse warnings. A
  digest write failure warns and never fails a run.
- `suppressions.md` at the project root: human-authored suppression
  decisions, committable and reviewable in PRs, deliberately not
  under gitignored `.reflex/`. Configurable via
  `memory.suppressionsPath` / `REFLEX_MEMORY_SUPPRESSIONS_PATH`.
- Records carry finding ids, rules, files, lines, severities.
  Evidence is redacted; secret values are never stored.
- Sources: check runs and patch/swarm receipts. Existing receipts
  in `.reflex/` ingest automatically on read, idempotent by receipt
  id. A corrupt line is skipped with a warning count.
- Add `.reflex/` to the project `.gitignore`. Delete the store with
  `reflex memory forget --yes` or by removing the directory.

## Usage

```bash
reflex memory status                  # store, counts, suppressions
reflex memory list                    # suppressions, recent outcomes
reflex memory suppress <id|rule> --reason "reviewed fixture"
reflex memory suppress <rule> --file src/a.ts --reason "sandboxed" --expires-days 30
reflex memory suppress <rule> --reason "reviewed" --to-file --author "Your Name"
reflex memory digest                  # regenerate MEMORY.md
reflex memory digest --stdout         # print the digest
reflex memory unsuppress <id|rule>
reflex memory decline <finding-id>    # record a user decline
reflex memory ingest                  # backfill from existing receipts
reflex memory export --out memory.json
reflex memory import memory.json
reflex memory forget --yes
reflex memory contribute               # backfill aggregates (opt-in)
reflex memory suggestions              # advisory, never applied
reflex memory suggestions dismiss <rule>
reflex memory global status
reflex memory global export --out global.json
reflex memory global forget-project    # remove this project's aggregates
reflex memory global forget --yes      # delete global store and salt
```

Legacy flags `--status`, `--search`, `--insights`, `--export`,
`--import` still work against the real store.

## Suppression rules

- Sources are labelled everywhere: `file` (suppressions.md),
  `explicit` (memory suppress, stored in the log), `auto`
  (repeated-rejection rule).
- Explicit suppression requires a reason. It can target one finding
  id or a rule, optionally scoped to a file, optionally expiring.
- suppressions.md: one `##` section per entry with bullet fields
  `rule` or `finding` (exactly one), `reason` (required), `file`,
  `expires` (YYYY-MM-DD, end of date UTC), `author`. Free prose,
  HTML comments, and fenced blocks are ignored. Strict per entry:
  missing reason, unknown field, malformed date, or duplicate entry
  is reported with entry and line and not applied; valid entries
  still apply. Removing an entry removes the suppression.
  `suppress --to-file` appends an entry, creating the file with a
  format header when absent and refusing duplicates.
- Auto-suppression: the same rule in the same file rejected by the
  reviewer or declined by the user at least
  `memory.autoSuppressThreshold` times (default 3) is suppressed
  until the review date (`memory.suppressionReviewDays`, default
  90), then needs fresh rejections to re-trigger.
- Critical security findings are never auto-suppressed. Only an
  explicit suppression with a reason can hide one, in the store or
  as a reasoned suppressions.md entry.
- Suppressed findings leave the gate, score, prescribe, and swarm
  routing, but are always counted and listed with their reason in
  check output and `--json`. `--no-suppress` shows everything.
  `--no-memory` ignores suppressions.md too and reproduces Phase 3
  behavior exactly.

## Ranking influence

Bounded and deterministic: verified resolutions and reappearances
rank a rule up, reviewer vetoes and user declines rank it down,
clamped to `memory.rankingInfluence` (default 2, max 5) so severity
still dominates. The exact formula is in the README Phase 4
section. Specialist prompts carry a redacted history digest for
their category, inside the existing context budget.

## Cross-project learning (Phase 5, opt-in)

Off by default per project. Opt in with `memory.crossProject`,
`REFLEX_MEMORY_CROSS_PROJECT=1`, or `--cross-project` on check,
swarm, prescribe, or memory (`--no-cross-project` forces off).
When off, the global store is neither read nor written and
behavior is exactly Phase 4. `reflex memory status` shows whether
this project contributes and reads.

- Global store (default `~/.reflex/memory/`): `aggregates.jsonl`,
  generated `MEMORY.md` digest with per-rule precision, and a
  `salt` file (mode 0600 where supported, never exported).
- Aggregates are built field by field through a schema allowlist,
  enforced on construction and load. What crosses: rule, category,
  severity band, outcome kind, reason class, codemod vs LLM,
  model tier, blast-radius buckets, day, salted project key.
  Never: paths, repo names, remote URLs, code, evidence, secrets,
  finding ids, suppression reasons, authors, model names.
- Project key: SHA-256 of salt plus normalized origin remote URL
  (credentials stripped, forms unified) or canonical path. Clones
  of one repo share a key; the salt defeats dictionary reversal.
- Contribution: new outcomes and explicit/file rule suppressions
  append aggregates idempotently; `reflex memory contribute`
  backfills history once. Failure warns, never fails a run.
  Auto-suppressions contribute no suppression signal.
- Transfer: swarm/prescribe ranking adds a global adjustment
  capped at half the local cap, decayed (full to
  `globalDecayDays`, half to twice, zero after), shrunk toward
  zero when projects conflict, and scaled by
  `1 / (1 + localSignal)` so local evidence dominates. Own
  contributions never transfer back. Specialist prompts may carry
  one bounded cross-project precision line.
- Suggestions: a rule declined or explicitly suppressed in at
  least `suggestionThreshold` (default 3) other projects, not
  suppressed locally, never a critical security rule, is shown
  with the exact local suppress command in check/swarm output,
  the digest, and `reflex memory suggestions`. Advisory only:
  never suppresses, never affects gate, score, or routing.
  `suggestions dismiss <rule>` silences it locally for
  `suggestionDismissDays` (default 90).
- `global forget-project` removes this project's aggregates;
  `global forget --yes` deletes the store and salt. Opting out
  stops future contribution and reading; past aggregates remain
  until forgotten. No sync between machines, no network.

## Config

`memory` in `reflex.config.ts`: `enabled`, `storePath`,
`suppressionsPath`, `autoSuppressThreshold`, `rankingInfluence`,
`retentionMaxRecords`, `suppressionReviewDays`, `crossProject`
(default false), `globalPath`, `globalInfluence`,
`globalDecayDays`, `suggestionThreshold`,
`suggestionDismissDays`. Environment overrides:
`REFLEX_MEMORY_ENABLED`, `REFLEX_MEMORY_PATH`,
`REFLEX_MEMORY_SUPPRESSIONS_PATH`,
`REFLEX_MEMORY_AUTO_SUPPRESS_THRESHOLD`,
`REFLEX_MEMORY_RANKING_INFLUENCE`,
`REFLEX_MEMORY_RETENTION_MAX_RECORDS`,
`REFLEX_MEMORY_SUPPRESSION_REVIEW_DAYS`,
`REFLEX_MEMORY_CROSS_PROJECT`, `REFLEX_MEMORY_GLOBAL_PATH`,
`REFLEX_MEMORY_GLOBAL_INFLUENCE`,
`REFLEX_MEMORY_GLOBAL_DECAY_DAYS`,
`REFLEX_MEMORY_SUGGESTION_THRESHOLD`,
`REFLEX_MEMORY_SUGGESTION_DISMISS_DAYS`. No secrets in config.

Not true: no sync between machines, no CVE database. The global
store is one machine's local file.
