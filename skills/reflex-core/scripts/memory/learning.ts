/**
 * Learning rules over outcome history (Phase 4).
 *
 * Ranking influence is deterministic and bounded so severity still
 * dominates. For a finding, history for the same rule in the same
 * file counts fully and history for the same rule elsewhere counts
 * half:
 *
 *   raw = 1.5 * min(verifiedResolved, 2)
 *       + 1.0 * min(reappeared, 2)
 *       + 0.5 * min(applied, 2)
 *       - 1.5 * min(reviewerVetoOrUserDeclined, 3)
 *       - 0.5 * min(otherRejected, 2)
 *   adjustment = clamp(raw, -rankingInfluence, +rankingInfluence)
 *
 * rankingInfluence defaults to 2 and is capped at 5 by config
 * resolution. With no history, or with --no-memory, the adjustment
 * is 0 and Phase 3 ranking is reproduced exactly.
 */
import { redactSecretsInText, type Category, type Finding } from "../findings.ts";
import type { MemoryConfig, OutcomeRecord } from "./types.ts";

export interface HistoryStats {
  seen: number;
  proposed: number;
  applied: number;
  rejected: number;
  vetoOrDeclined: number;
  otherRejected: number;
  verifiedResolved: number;
  reappeared: number;
  lastKind: string | null;
  lastTs: string | null;
}

export function emptyStats(): HistoryStats {
  return {
    seen: 0,
    proposed: 0,
    applied: 0,
    rejected: 0,
    vetoOrDeclined: 0,
    otherRejected: 0,
    verifiedResolved: 0,
    reappeared: 0,
    lastKind: null,
    lastTs: null,
  };
}

function addTo(stats: HistoryStats, record: OutcomeRecord): void {
  if (record.kind === "seen") stats.seen += 1;
  else if (record.kind === "proposed") stats.proposed += 1;
  else if (record.kind === "applied") stats.applied += 1;
  else if (record.kind === "verified-resolved") stats.verifiedResolved += 1;
  else if (record.kind === "reappeared") stats.reappeared += 1;
  else if (record.kind === "rejected") {
    stats.rejected += 1;
    if (record.reasonClass === "reviewer-veto" || record.reasonClass === "user-declined") {
      stats.vetoOrDeclined += 1;
    } else {
      stats.otherRejected += 1;
    }
  }
  if (stats.lastTs === null || record.ts >= stats.lastTs) {
    stats.lastTs = record.ts;
    stats.lastKind = record.kind;
  }
}

export function statsFor(
  outcomes: OutcomeRecord[],
  rule: string,
  file?: string,
): HistoryStats {
  const stats = emptyStats();
  for (const record of outcomes) {
    if (record.rule !== rule) continue;
    if (file !== undefined && record.file !== file) continue;
    addTo(stats, record);
  }
  return stats;
}

function rawAdjustment(stats: HistoryStats): number {
  return (
    1.5 * Math.min(stats.verifiedResolved, 2) +
    1.0 * Math.min(stats.reappeared, 2) +
    0.5 * Math.min(stats.applied, 2) -
    1.5 * Math.min(stats.vetoOrDeclined, 3) -
    0.5 * Math.min(stats.otherRejected, 2)
  );
}

/** Bounded history adjustment for one finding. 0 with no history. */
export function rankingAdjustment(
  outcomes: OutcomeRecord[],
  finding: Finding,
  config: MemoryConfig,
): number {
  if (!config.enabled || config.rankingInfluence <= 0 || outcomes.length === 0) return 0;
  const sameFile = statsFor(outcomes, finding.rule, finding.file);
  const sameRule = statsFor(outcomes, finding.rule);
  // Rule-wide history beyond this file counts half.
  const elsewhere: HistoryStats = {
    seen: sameRule.seen - sameFile.seen,
    proposed: sameRule.proposed - sameFile.proposed,
    applied: sameRule.applied - sameFile.applied,
    rejected: sameRule.rejected - sameFile.rejected,
    vetoOrDeclined: sameRule.vetoOrDeclined - sameFile.vetoOrDeclined,
    otherRejected: sameRule.otherRejected - sameFile.otherRejected,
    verifiedResolved: sameRule.verifiedResolved - sameFile.verifiedResolved,
    reappeared: sameRule.reappeared - sameFile.reappeared,
    lastKind: null,
    lastTs: null,
  };
  const raw = rawAdjustment(sameFile) + 0.5 * rawAdjustment(elsewhere);
  const bound = config.rankingInfluence;
  return Math.max(-bound, Math.min(bound, raw));
}

/**
 * Rule-level ranking adjustment for reporting (the digest table).
 * Per-finding ranking weights same-file history fully and the rest
 * half; this is the whole-rule figure, clamped to the same bound.
 */
export function ruleRankingAdjustment(
  outcomes: OutcomeRecord[],
  rule: string,
  config: MemoryConfig,
): number {
  if (!config.enabled || config.rankingInfluence <= 0) return 0;
  const raw = rawAdjustment(statsFor(outcomes, rule));
  const bound = config.rankingInfluence;
  return Math.max(-bound, Math.min(bound, raw));
}

export function hasHistory(outcomes: OutcomeRecord[], findings: Finding[]): boolean {
  if (outcomes.length === 0 || findings.length === 0) return false;
  const rules = new Set(findings.map((f) => f.rule));
  return outcomes.some((record) => rules.has(record.rule));
}

/**
 * Bounded, redacted history digest for a specialist prompt. Empty
 * string when there is no relevant history, so prompts are unchanged
 * for projects Reflex has never seen.
 */
export function historyDigest(
  outcomes: OutcomeRecord[],
  category: Category,
  findings: Finding[],
  budgetChars = 1200,
): string {
  if (budgetChars <= 0 || outcomes.length === 0) return "";
  const relevant = findings.filter((f) => f.category === category);
  if (relevant.length === 0) return "";
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const finding of relevant) {
    const key = `${finding.rule}|${finding.file}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const stats = statsFor(outcomes, finding.rule, finding.file);
    const total =
      stats.seen + stats.proposed + stats.applied + stats.rejected +
      stats.verifiedResolved + stats.reappeared;
    if (total === 0) continue;
    lines.push(
      `- ${finding.rule} in ${finding.file}: seen ${stats.seen}, ` +
        `proposed ${stats.proposed}, applied ${stats.applied}, ` +
        `verified-resolved ${stats.verifiedResolved}, reappeared ${stats.reappeared}, ` +
        `rejected ${stats.rejected} (veto/declined ${stats.vetoOrDeclined})` +
        (stats.lastKind ? `, last outcome ${stats.lastKind}` : ""),
    );
  }
  if (lines.length === 0) return "";
  const header =
    "History for these rules in this project (local outcome memory, " +
    "redacted). Prefer approaches that verified before; do not repeat " +
    "approaches that were vetoed or regressed:";
  const digest = redactSecretsInText([header, ...lines].join("\n"));
  return digest.length <= budgetChars ? digest : `${digest.slice(0, budgetChars - 3)}...`;
}

/**
 * Count reviewer-veto and user-declined rejections for one rule in
 * one file after a timestamp. This is the only signal that can
 * create an auto-suppression.
 */
export function vetoDeclineCount(
  outcomes: OutcomeRecord[],
  rule: string,
  file: string,
  afterTs: string | null,
): number {
  return outcomes.filter(
    (record) =>
      record.kind === "rejected" &&
      (record.reasonClass === "reviewer-veto" || record.reasonClass === "user-declined") &&
      record.rule === rule &&
      record.file === file &&
      (afterTs === null || record.ts > afterTs),
  ).length;
}
