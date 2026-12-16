/**
 * Shared sensing types (Phase 1).
 *
 * One Finding shape flows through introspect, check, security scan,
 * prescribe input, and CLI JSON. Findings are deterministic: the same
 * project content produces the same findings, in the same order, with
 * the same ids and score. No timestamps, no randomness.
 */

import { createHash } from "node:crypto";

export type Category =
  | "security"
  | "correctness"
  | "reliability"
  | "maintainability"
  | "dependencies"
  | "tests";

export type Severity = "critical" | "high" | "medium" | "low" | "info";
export type Confidence = "high" | "medium" | "low";

export interface Finding {
  /** Stable hash of rule + file + line + column. */
  id: string;
  rule: string;
  category: Category;
  severity: Severity;
  /** Project-relative path, POSIX separators. */
  file: string;
  line: number;
  column?: number;
  message: string;
  /** Short evidence snippet. Secrets are always redacted. */
  evidence: string;
  confidence: Confidence;
  /** Detector name, for example "secrets", "dangerous-patterns", "typescript". */
  source: string;
  fixHint?: string;
}

export const CATEGORIES: Category[] = [
  "security",
  "correctness",
  "reliability",
  "maintainability",
  "dependencies",
  "tests",
];

export const SEVERITIES: Severity[] = ["critical", "high", "medium", "low", "info"];

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

/**
 * Score formula (also documented in README):
 *   score = max(0, 100 - totalDeduction)
 *   totalDeduction = sum over categories of min(categoryDeduction, 40)
 *   categoryDeduction = sum of severity weights in that category
 *   weights: critical 25, high 10, medium 4, low 1, info 0
 * Only measured categories contribute. If nothing was measured the
 * score is null, never a default number.
 */
export const SEVERITY_WEIGHTS: Record<Severity, number> = {
  critical: 25,
  high: 10,
  medium: 4,
  low: 1,
  info: 0,
};
export const CATEGORY_DEDUCTION_CAP = 40;

export function findingId(rule: string, file: string, line: number, column = 0): string {
  return createHash("sha256")
    .update(`${rule}|${file}|${line}|${column}`)
    .digest("hex")
    .slice(0, 12);
}

export type FindingInput = Omit<Finding, "id">;

export function makeFinding(input: FindingInput): Finding {
  return {
    ...input,
    id: findingId(input.rule, input.file, input.line, input.column ?? 0),
    evidence: redactSecretsInText(input.evidence).slice(0, 160),
  };
}

/** Deterministic order: severity, then category, file, line, rule. */
export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    const bySeverity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (bySeverity !== 0) return bySeverity;
    if (a.category !== b.category) return a.category < b.category ? -1 : 1;
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    if (a.line !== b.line) return a.line - b.line;
    if (a.rule !== b.rule) return a.rule < b.rule ? -1 : 1;
    return (a.column ?? 0) - (b.column ?? 0);
  });
}

export function dedupeFindings(findings: Finding[]): Finding[] {
  const seen = new Set<string>();
  const out: Finding[] = [];
  for (const finding of findings) {
    if (seen.has(finding.id)) continue;
    seen.add(finding.id);
    out.push(finding);
  }
  return out;
}

export function computeScore(findings: Finding[], measured: Category[]): number | null {
  if (measured.length === 0) return null;
  const measuredSet = new Set(measured);
  const perCategory = new Map<Category, number>();
  for (const finding of findings) {
    if (!measuredSet.has(finding.category)) continue;
    perCategory.set(
      finding.category,
      (perCategory.get(finding.category) ?? 0) + SEVERITY_WEIGHTS[finding.severity],
    );
  }
  let deduction = 0;
  for (const value of perCategory.values()) {
    deduction += Math.min(value, CATEGORY_DEDUCTION_CAP);
  }
  return Math.max(0, 100 - deduction);
}

export interface FindingsSummary {
  total: number;
  bySeverity: Record<Severity, number>;
  byCategory: Record<Category, number>;
}

export function summarizeFindings(findings: Finding[]): FindingsSummary {
  const bySeverity = Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as Record<Severity, number>;
  const byCategory = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Category, number>;
  for (const finding of findings) {
    bySeverity[finding.severity] += 1;
    byCategory[finding.category] += 1;
  }
  return { total: findings.length, bySeverity, byCategory };
}

/** Gate exit code: 1 when critical or high findings exist, else 0. Usage errors use 2. */
export function exitCodeForFindings(findings: Finding[]): 0 | 1 {
  return findings.some((f) => f.severity === "critical" || f.severity === "high") ? 1 : 0;
}

export function downgradeSeverity(severity: Severity, steps: number): Severity {
  const index = Math.min(SEVERITIES.length - 1, SEVERITY_RANK[severity] + steps);
  return SEVERITIES[index];
}

/** Redact a secret value to at most its first 4 characters. */
export function redactSecretValue(value: string): string {
  if (value.length <= 4) return "****";
  return `${value.slice(0, 4)}...`;
}

const SECRET_TEXT_PATTERNS: Array<{ pattern: RegExp; replacement: (match: string, ...groups: string[]) => string }> = [
  {
    pattern: /\b(AKIA[0-9A-Z]{16})\b/g,
    replacement: (_m, v: string) => redactSecretValue(v),
  },
  {
    pattern: /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: (_m, v: string) => redactSecretValue(v),
  },
  {
    pattern: /\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    replacement: (_m, v: string) => redactSecretValue(v),
  },
  {
    pattern: /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{12,})/g,
    replacement: (_m, prefix: string, v: string) => `${prefix}${redactSecretValue(v)}`,
  },
  {
    pattern: /(\b(?:api[_-]?key|secret|password|passwd|token|auth)\b\s*[:=]\s*["'`])([^"'`\s]{4,})(["'`])/gi,
    replacement: (_m, prefix: string, v: string, suffix: string) =>
      `${prefix}${redactSecretValue(v)}${suffix}`,
  },
  {
    pattern: /(\b[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY)[A-Z0-9_]*\s*=\s*)([^\s"']{4,})/g,
    replacement: (_m, prefix: string, v: string) => `${prefix}${redactSecretValue(v)}`,
  },
  {
    // Env fallback literals: process.env.API_SECRET || "literal"
    pattern: /((?:process\.env\.[A-Za-z0-9_]+|[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE|AUTH)[A-Za-z0-9_]*)\s*(?:\|\||\?\?)\s*["'`])([^"'`]{4,})(["'`])/gi,
    replacement: (_m, prefix: string, v: string, suffix: string) =>
      `${prefix}${redactSecretValue(v)}${suffix}`,
  },
  {
    pattern: /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^@\s/]{4,})(@)/gi,
    replacement: (_m, prefix: string, v: string, suffix: string) =>
      `${prefix}${redactSecretValue(v)}${suffix}`,
  },
];

/** Scrub secret-looking values out of any evidence or message text. */
export function redactSecretsInText(text: string): string {
  let out = text;
  for (const { pattern, replacement } of SECRET_TEXT_PATTERNS) {
    out = out.replace(pattern, replacement as (substring: string, ...args: unknown[]) => string);
  }
  return out;
}

export interface ReportShape {
  findings: Finding[];
  summary: FindingsSummary & { scannedFiles?: number };
  measured: Category[];
  unmeasured: Array<{ category: Category; detector: string; reason: string }>;
  score: number | null;
}

/** Human report grouped by severity. Deterministic for a given result. */
export function formatFindingsReport(title: string, result: ReportShape, verbose = false): string {
  const lines: string[] = [];
  lines.push("");
  lines.push("========================================");
  lines.push(`  ${title}`);
  lines.push("========================================");
  const counts = SEVERITIES.map((s) => `${s} ${result.summary.bySeverity[s]}`).join(", ");
  lines.push(`  Findings: ${result.summary.total} (${counts})`);
  if (result.summary.scannedFiles !== undefined) {
    lines.push(`  Scanned files: ${result.summary.scannedFiles}`);
  }
  lines.push(`  Score: ${result.score === null ? "not measured" : `${result.score}/100`}`);
  lines.push(`  Measured: ${result.measured.join(", ") || "none"}`);
  for (const entry of result.unmeasured) {
    lines.push(`  Unmeasured: ${entry.category} (${entry.detector}): ${entry.reason}`);
  }
  lines.push("----------------------------------------");

  const limit = verbose ? result.findings.length : 20;
  let shown = 0;
  for (const severity of SEVERITIES) {
    const group = result.findings.filter((f) => f.severity === severity);
    if (group.length === 0) continue;
    lines.push(`  ${severity.toUpperCase()} (${group.length})`);
    for (const finding of group) {
      if (shown >= limit) break;
      shown += 1;
      lines.push(`    [${finding.rule}] ${finding.file}:${finding.line} (${finding.category}, confidence ${finding.confidence})`);
      lines.push(`      ${finding.message}`);
      if (verbose && finding.fixHint) lines.push(`      Fix: ${finding.fixHint}`);
    }
    if (shown >= limit) break;
  }
  if (result.findings.length > shown) {
    lines.push(`  ... and ${result.findings.length - shown} more (use --verbose or --json)`);
  }
  if (result.findings.length === 0) {
    lines.push("  No findings from the measured detectors.");
  }
  lines.push("========================================");
  lines.push("");
  return lines.join("\n");
}
