/**
 * Markdown surfaces for outcome memory (Phase 4 hybrid).
 *
 * Events stay in outcomes.jsonl because an append-only log is what
 * append, parse, and dedupe want. Decisions are markdown because
 * humans author and review them: suppressions.md lives at the
 * project root, committable and reviewable in PRs, deliberately not
 * under gitignored .reflex/. MEMORY.md is a generated digest of the
 * store, rewritten whenever outcomes change; it is never edited by
 * hand and never read back as input.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { redactSecretsInText } from "../findings.ts";
import { ruleRankingAdjustment, statsFor, vetoDeclineCount } from "./learning.ts";
import type {
  MemoryConfig,
  OutcomeRecord,
  Suppression,
  SuppressionSuggestion,
} from "./types.ts";
import type { GlobalRuleStats } from "./global.ts";

export interface SuppressionFileError {
  /** 1-based line number in suppressions.md. */
  line: number;
  /** Heading of the offending entry, or "" when unknown. */
  entry: string;
  message: string;
}

export interface SuppressionFileParse {
  suppressions: Suppression[];
  errors: SuppressionFileError[];
}

const KNOWN_FIELDS = new Set(["rule", "finding", "file", "reason", "expires", "author"]);

function hashId(parts: string[]): string {
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 16);
}

function cleanValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length > 1) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseExpiresDate(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const [, y, m, d] = match;
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  if (
    date.getUTCFullYear() !== Number(y) ||
    date.getUTCMonth() !== Number(m) - 1 ||
    date.getUTCDate() !== Number(d)
  ) {
    return null;
  }
  // Expires at the end of that date, UTC.
  return new Date(date.getTime() + 86_400_000 - 1).toISOString();
}

interface RawEntry {
  heading: string;
  headingLine: number;
  fields: Map<string, { value: string; line: number }>;
  errors: SuppressionFileError[];
}

/**
 * Parse suppressions.md. One entry per `##` section with bullet
 * fields; free prose outside entries (and non-bullet prose inside
 * one) is ignored. Parsing is strict per entry: a missing reason,
 * unknown field, malformed date, or duplicate entry is an error
 * naming the entry and line, that entry is not applied, and valid
 * entries still apply. A malformed suppression is never silently
 * applied.
 */
export function parseSuppressionsMarkdown(
  text: string,
  options: { createdAt?: string } = {},
): SuppressionFileParse {
  const entries: RawEntry[] = [];
  let current: RawEntry | null = null;
  let inComment = false;
  let inFence = false;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;
    // HTML comments and fenced code blocks never define entries, so
    // the format example in the generated header stays inert.
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      continue;
    }
    if (line.trimStart().startsWith("<!--")) {
      if (!line.includes("-->")) inComment = true;
      continue;
    }
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      current = { heading: heading[1], headingLine: lineNo, fields: new Map(), errors: [] };
      entries.push(current);
      continue;
    }
    if (/^#\s/.test(line)) {
      current = null;
      continue;
    }
    if (!current) continue;
    if (!/^\s*-\s/.test(line)) continue;
    const field = /^\s*-\s+([A-Za-z][A-Za-z-]*)\s*:\s*(.*)$/.exec(line);
    if (!field) {
      current.errors.push({
        line: lineNo,
        entry: current.heading,
        message: `malformed field line (expected "- name: value"): ${line.trim()}`,
      });
      continue;
    }
    const name = field[1].toLowerCase();
    const value = cleanValue(field[2]);
    if (!KNOWN_FIELDS.has(name)) {
      current.errors.push({
        line: lineNo,
        entry: current.heading,
        message: `unknown field "${name}" (known: rule, finding, file, reason, expires, author)`,
      });
      continue;
    }
    if (current.fields.has(name)) {
      current.errors.push({
        line: lineNo,
        entry: current.heading,
        message: `duplicate field "${name}"`,
      });
      continue;
    }
    if (value === "") {
      current.errors.push({
        line: lineNo,
        entry: current.heading,
        message: `field "${name}" has no value`,
      });
      continue;
    }
    current.fields.set(name, { value, line: lineNo });
  }

  const suppressions: Suppression[] = [];
  const errors: SuppressionFileError[] = [];
  const seenKeys = new Map<string, string>();
  for (const entry of entries) {
    const entryErrors = [...entry.errors];
    const rule = entry.fields.get("rule");
    const finding = entry.fields.get("finding");
    const reason = entry.fields.get("reason");
    const expires = entry.fields.get("expires");
    if (rule && finding) {
      entryErrors.push({
        line: finding.line,
        entry: entry.heading,
        message: "entry has both rule and finding; keep exactly one",
      });
    } else if (!rule && !finding) {
      entryErrors.push({
        line: entry.headingLine,
        entry: entry.heading,
        message: "entry needs a rule or finding field",
      });
    }
    if (!reason) {
      entryErrors.push({
        line: entry.headingLine,
        entry: entry.heading,
        message: "entry is missing the required reason field",
      });
    }
    let expiresAt: string | null = null;
    if (expires) {
      expiresAt = parseExpiresDate(expires.value);
      if (expiresAt === null) {
        entryErrors.push({
          line: expires.line,
          entry: entry.heading,
          message: `malformed expires date "${expires.value}" (expected YYYY-MM-DD)`,
        });
      }
    }
    if (entryErrors.length > 0) {
      errors.push(...entryErrors);
      continue;
    }
    const targetType = finding ? "finding" : "rule";
    const target = (finding ?? rule)!.value;
    const file = entry.fields.get("file")?.value;
    const key = `${targetType}|${target}|${file ?? ""}`;
    const prior = seenKeys.get(key);
    if (prior !== undefined) {
      errors.push({
        line: entry.headingLine,
        entry: entry.heading,
        message:
          `duplicate entry for ${targetType} ${target}` +
          (file ? ` in ${file}` : "") +
          ` (first defined by "${prior}"); this entry is not applied`,
      });
      continue;
    }
    seenKeys.set(key, entry.heading);
    suppressions.push({
      id: hashId(["file", targetType, target, file ?? ""]),
      targetType,
      target,
      file,
      reason: redactSecretsInText(reason!.value).slice(0, 300),
      source: "file",
      author: entry.fields.get("author")
        ? redactSecretsInText(entry.fields.get("author")!.value).slice(0, 80)
        : undefined,
      createdAt: options.createdAt ?? new Date(0).toISOString(),
      expiresAt,
      active: true,
    });
  }
  errors.sort((a, b) => a.line - b.line);
  return { suppressions, errors };
}

export const SUPPRESSIONS_FILE_HEADER = `# Reflex suppressions

Human-authored finding suppressions for this project. This file is
deliberately committable: suppression decisions belong in code
review, not in gitignored local state. Removing an entry removes
the suppression on the next run.

One entry per section. Fields: rule or finding (exactly one),
reason (required), file (optional scope), expires (optional
YYYY-MM-DD, end of that date UTC), author (optional). A reasoned
entry here is explicit human action, so it may suppress even a
critical security finding. Malformed entries are reported and not
applied; valid entries still apply.

Example (inside an HTML comment, so it does not apply):

<!--
## dangerous-eval in the sandbox harness
- rule: dangerous-eval
- file: src/sandbox.ts
- reason: Reviewed sandbox harness; input is a fixed fixture.
- expires: 2027-01-01
- author: Your Name
-->
`;

export interface SuppressionFileEntryInput {
  targetType: "finding" | "rule";
  target: string;
  file?: string;
  reason: string;
  /** ISO date YYYY-MM-DD. */
  expires?: string;
  author?: string;
}

export function formatSuppressionEntry(input: SuppressionFileEntryInput): string {
  const lines = [
    `## ${input.target}${input.file ? ` in ${input.file}` : ""}`,
    `- ${input.targetType === "finding" ? "finding" : "rule"}: ${input.target}`,
  ];
  if (input.file) lines.push(`- file: ${input.file}`);
  lines.push(`- reason: ${input.reason.replace(/\s*\n\s*/g, " ").trim()}`);
  if (input.expires) lines.push(`- expires: ${input.expires}`);
  if (input.author) lines.push(`- author: ${input.author}`);
  return `${lines.join("\n")}\n`;
}

/**
 * Append one entry to suppressions.md, creating it with the format
 * header when absent. Refuses duplicates of an existing valid entry.
 */
export function appendSuppressionToFile(
  path: string,
  input: SuppressionFileEntryInput,
): { created: boolean } {
  if (!input.reason.trim()) throw new Error("A suppression entry requires a reason.");
  if (input.expires && parseExpiresDate(input.expires) === null) {
    throw new Error(`Malformed expires date "${input.expires}" (expected YYYY-MM-DD).`);
  }
  const exists = existsSync(path);
  if (exists) {
    const { suppressions } = parseSuppressionsMarkdown(
      // Read through the same strict parser; duplicates are judged
      // against valid entries only.
      readFileSync(path, "utf-8"),
    );
    const duplicate = suppressions.some(
      (s) =>
        s.targetType === input.targetType &&
        s.target === input.target &&
        (s.file ?? undefined) === (input.file ?? undefined),
    );
    if (duplicate) {
      throw new Error(
        `suppressions.md already has an entry for ${input.targetType} ${input.target}` +
          (input.file ? ` in ${input.file}` : "") +
          "; refusing to add a duplicate.",
      );
    }
  }
  mkdirSync(dirname(path), { recursive: true });
  if (!exists) {
    writeFileSync(path, `${SUPPRESSIONS_FILE_HEADER}\n${formatSuppressionEntry(input)}`);
    return { created: true };
  }
  appendFileSync(path, `\n${formatSuppressionEntry(input)}`);
  return { created: false };
}

export interface DigestInput {
  outcomes: OutcomeRecord[];
  /** Active suppressions from every source (file, explicit, auto). */
  suppressions: Suppression[];
  /** All store suppressions, for auto-expiry-aware watchlist counts. */
  allSuppressions: Suppression[];
  corruptLines: number;
  ingestedReceipts: number;
  config: MemoryConfig;
  generatedAt: string;
  suppressionsFileErrors?: SuppressionFileError[];
  /** Present only when this project opted into cross-project learning. */
  crossProject?: {
    globalPath: string;
    projectKey: string | null;
    globalRecords: number;
    globalProjects: number;
    globalCorruptLines: number;
    contributionWarning: string | null;
    /** Per-rule stats from other projects only. */
    rules: GlobalRuleStats[];
    suggestions: SuppressionSuggestion[];
  };
}

function cell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
}

function signed(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return rounded > 0 ? `+${rounded}` : `${rounded}`;
}

/**
 * Render the generated MEMORY.md digest. Pure and deterministic:
 * ordering is sorted everywhere and only the generated-at timestamp
 * varies between renders of the same store.
 */
export function renderMemoryDigest(input: DigestInput): string {
  const { outcomes, config } = input;
  const lines: string[] = [
    "# Reflex memory digest",
    "",
    "> Generated by Reflex from the local outcome store. Do not hand-edit:",
    "> edits are overwritten on the next run. The source of truth is",
    "> `outcomes.jsonl` beside this file; human suppression decisions live",
    "> in `suppressions.md` at the project root.",
    "",
    `Generated: ${input.generatedAt}`,
    "",
    "## Store",
    "",
  ];
  if (outcomes.length === 0 && input.suppressions.length === 0) {
    lines.push(
      "Memory is empty: no outcomes recorded and no active suppressions.",
      "Run `reflex check`, `reflex patch`, or `reflex swarm` to record outcomes.",
      "",
    );
  } else {
    const byKind = new Map<string, number>();
    for (const record of outcomes) byKind.set(record.kind, (byKind.get(record.kind) ?? 0) + 1);
    const stamps = outcomes.map((r) => r.ts).sort();
    lines.push(`- Outcomes: ${outcomes.length}`);
    if (stamps.length > 0) {
      lines.push(`- Date range: ${stamps[0]} to ${stamps[stamps.length - 1]}`);
    }
    for (const [kind, count] of [...byKind.entries()].sort()) {
      lines.push(`- ${kind}: ${count}`);
    }
    lines.push(`- Ingested receipts: ${input.ingestedReceipts}`);
    lines.push("");
  }
  if (input.corruptLines > 0) {
    lines.push(
      `Warning: ${input.corruptLines} corrupt store line(s) were skipped while reading outcomes.jsonl.`,
      "",
    );
  }
  const fileErrors = input.suppressionsFileErrors ?? [];
  if (fileErrors.length > 0) {
    lines.push(
      `Warning: ${fileErrors.length} suppressions.md parse error(s); those entries are not applied:`,
      "",
    );
    for (const error of fileErrors) {
      lines.push(`- line ${error.line} (${error.entry}): ${error.message}`);
    }
    lines.push("");
  }

  lines.push(`## Active suppressions (${input.suppressions.length})`, "");
  if (input.suppressions.length === 0) {
    lines.push("None.", "");
  } else {
    lines.push(
      "| Source | Target | File | Reason | Expires | Author |",
      "|---|---|---|---|---|---|",
    );
    const sorted = [...input.suppressions].sort((a, b) =>
      `${a.source}|${a.target}|${a.file ?? ""}`.localeCompare(
        `${b.source}|${b.target}|${b.file ?? ""}`,
      ),
    );
    for (const s of sorted) {
      lines.push(
        `| ${s.source} | ${cell(`${s.targetType} ${s.target}`)} | ${cell(s.file ?? "-")} | ` +
          `${cell(s.reason)} | ${s.expiresAt ? s.expiresAt.slice(0, 10) : "-"} | ${cell(s.author ?? "-")} |`,
      );
    }
    lines.push("");
  }

  lines.push("## Auto-suppression watchlist", "");
  const watchlist = buildWatchlist(input);
  if (watchlist.length === 0) {
    lines.push(
      "No rule and file pair is accumulating reviewer-veto or user-declined rejections.",
      "",
    );
  } else {
    lines.push(
      `Auto-suppression triggers at ${config.autoSuppressThreshold} reviewer-veto or ` +
        "user-declined rejections of one rule in one file. Critical security " +
        "findings are never auto-suppressed.",
      "",
      "| Rule | File | Rejections | Threshold | Note |",
      "|---|---|---|---|---|",
    );
    for (const row of watchlist) {
      lines.push(
        `| ${cell(row.rule)} | ${cell(row.file)} | ${row.count} | ${config.autoSuppressThreshold} | ${cell(row.note)} |`,
      );
    }
    lines.push("");
  }

  lines.push("## Per-rule learning", "");
  const rules = [...new Set(outcomes.map((r) => r.rule))].sort();
  if (rules.length === 0) {
    lines.push("No outcomes yet, so no rule has a history.", "");
  } else {
    lines.push(
      "Ranking adjustment is the bounded history influence for the rule as a",
      `whole, clamped to +/-${config.rankingInfluence}; severity still dominates.`,
      "",
      "| Rule | Seen | Resolved | Vetoed/declined | Reappeared | Ranking adjustment |",
      "|---|---|---|---|---|---|",
    );
    for (const rule of rules) {
      const stats = statsFor(outcomes, rule);
      lines.push(
        `| ${cell(rule)} | ${stats.seen} | ${stats.verifiedResolved} | ${stats.vetoOrDeclined} | ` +
          `${stats.reappeared} | ${signed(ruleRankingAdjustment(outcomes, rule, config))} |`,
      );
    }
    lines.push("");
  }

  if (input.crossProject) {
    const cross = input.crossProject;
    lines.push("## Cross-project learning (opt-in)", "");
    lines.push(
      "This project contributes aggregate-only records to the global store",
      `at \`${cross.globalPath}\` and reads bounded ranking transfer and`,
      "suppression suggestions from other projects. Aggregates carry rule,",
      "category, severity band, outcome kind, and day, keyed by a salted",
      "project hash; no paths, repo names, code, evidence, reasons, or",
      "authors ever cross. Suggestions are advisory: they never suppress",
      "and never affect the gate or score.",
      "",
      `- Global aggregate records: ${cross.globalRecords} from ${cross.globalProjects} project(s)`,
      `- This project's key: ${cross.projectKey ?? "not contributed yet"}`,
    );
    if (cross.globalCorruptLines > 0) {
      lines.push(`- Corrupt global lines skipped: ${cross.globalCorruptLines}`);
    }
    if (cross.contributionWarning) {
      lines.push(`- Warning: ${cell(cross.contributionWarning)}`);
    }
    lines.push("");
    if (cross.suggestions.length > 0) {
      lines.push("### Suppression suggestions from other projects", "");
      for (const suggestion of cross.suggestions) {
        lines.push(
          `- \`${suggestion.rule}\` was declined or explicitly suppressed in ` +
            `${suggestion.projects} other project(s). To suppress it here: ` +
            `\`${suggestion.command}\`. To dismiss: ` +
            `\`reflex memory suggestions dismiss ${suggestion.rule}\`.`,
        );
      }
      lines.push("");
    }
    if (cross.rules.length > 0) {
      lines.push(
        "### Other projects, per rule",
        "",
        "| Rule | Projects | Resolved | Vetoed/declined | Precision |",
        "|---|---|---|---|---|",
      );
      for (const stats of cross.rules) {
        lines.push(
          `| ${cell(stats.rule)} | ${stats.projects} | ${stats.verifiedResolved} | ` +
            `${stats.vetoOrDeclined} | ` +
            `${stats.precision === null ? "n/a" : stats.precision.toFixed(2)} |`,
        );
      }
      lines.push("");
    }
  }

  lines.push("## Recent outcomes", "");
  const recent = outcomes.slice(-20).reverse();
  if (recent.length === 0) {
    lines.push("None recorded yet.", "");
  } else {
    for (const record of recent) {
      lines.push(
        `- ${record.ts} ${record.kind} [${record.rule}] ${record.file}:${record.line}` +
          (record.reasonClass ? ` (${record.reasonClass})` : "") +
          (record.reason ? `: ${cell(record.reason)}` : ""),
      );
    }
    lines.push("");
  }
  return `${redactSecretsInText(lines.join("\n")).trimEnd()}\n`;
}

interface WatchlistRow {
  rule: string;
  file: string;
  count: number;
  note: string;
}

function buildWatchlist(input: DigestInput): WatchlistRow[] {
  const groups = new Map<string, { rule: string; file: string; criticalOnly: boolean }>();
  for (const record of input.outcomes) {
    if (
      record.kind !== "rejected" ||
      (record.reasonClass !== "reviewer-veto" && record.reasonClass !== "user-declined")
    ) {
      continue;
    }
    const key = `${record.rule}|${record.file}`;
    const group = groups.get(key) ?? { rule: record.rule, file: record.file, criticalOnly: true };
    if (!(record.category === "security" && record.severity === "critical")) {
      group.criticalOnly = false;
    }
    groups.set(key, group);
  }
  const rows: WatchlistRow[] = [];
  for (const group of groups.values()) {
    const alreadySuppressed = input.suppressions.some(
      (s) =>
        s.targetType === "rule" &&
        s.target === group.rule &&
        (s.file === undefined || s.file === group.file),
    );
    if (alreadySuppressed) continue;
    const priorAuto = input.allSuppressions
      .filter(
        (s) =>
          s.source === "auto" &&
          s.targetType === "rule" &&
          s.target === group.rule &&
          s.file === group.file,
      )
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0];
    const count = vetoDeclineCount(
      input.outcomes,
      group.rule,
      group.file,
      priorAuto?.expiresAt ?? null,
    );
    if (count === 0) continue;
    const note = group.criticalOnly
      ? "critical security: never auto-suppressed"
      : count >= input.config.autoSuppressThreshold
        ? "at threshold: auto-suppresses on the next check if still present"
        : "accumulating";
    rows.push({ rule: group.rule, file: group.file, count, note });
  }
  rows.sort((a, b) => b.count - a.count || `${a.rule}|${a.file}`.localeCompare(`${b.rule}|${b.file}`));
  return rows;
}
