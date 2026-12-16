/**
 * Outcome memory types (Phase 4).
 *
 * The store is project-local and append-only: one JSON object per
 * line in .reflex/memory/outcomes.jsonl, plus a derived index.json
 * that can be rebuilt from the log at any time. Records carry
 * finding ids, rules, files, and severities. Evidence is stored only
 * in redacted form; secret values are never written.
 */
import { DEFAULT_CONFIG, type ReflexConfig } from "../config.ts";
import type { Category, Severity } from "../findings.ts";

export type MemoryConfig = ReflexConfig["memory"];

export type OutcomeKind =
  | "seen"
  | "proposed"
  | "applied"
  | "rejected"
  | "verified-resolved"
  | "reappeared"
  | "suppressed"
  | "unsuppressed";

export type ReasonClass =
  | "regression"
  | "reviewer-veto"
  | "conflict"
  | "user-declined"
  | "llm-unavailable"
  | "verification"
  | "other";

export type OutcomeSource =
  | "check"
  | "patch"
  | "swarm"
  | "memory-cli"
  | "receipt-ingest"
  | "webhook";

export interface OutcomeRecord {
  v: 1;
  /** Deterministic for receipt-sourced records, so ingest is idempotent. */
  id: string;
  ts: string;
  kind: OutcomeKind;
  source: OutcomeSource;
  receiptId?: string;
  findingId: string;
  rule: string;
  category: Category;
  severity: Severity;
  file: string;
  line: number;
  reason?: string;
  reasonClass?: ReasonClass;
  /** Redacted evidence only, never a secret value. */
  evidence?: string;
  /**
   * Patch provenance for proposed/applied/rejected outcomes, when
   * known. Feeds cross-project aggregates (codemod vs LLM success,
   * model tier success, blast-radius buckets) without any code,
   * path, or model name leaving the project.
   */
  patchSource?: "codemod" | "llm" | "other";
  modelTier?: "small" | "large";
  blastFiles?: number;
  blastLines?: number;
}

export interface Suppression {
  id: string;
  targetType: "finding" | "rule";
  /** Finding id, or rule name when targetType is rule. */
  target: string;
  /** Optional file scope for rule suppressions. */
  file?: string;
  category?: Category;
  severity?: Severity;
  reason: string;
  /**
   * file: human-authored in suppressions.md (committable).
   * explicit: reflex memory suppress, stored in the outcome log.
   * auto: repeated-rejection rule, expiring. Legacy stores wrote
   * "user" for explicit; loading normalizes it.
   */
  source: "file" | "explicit" | "auto";
  /** Optional author, from suppressions.md entries. */
  author?: string;
  createdAt: string;
  /** ISO timestamp, or null for no expiry (explicit user choice). */
  expiresAt: string | null;
  active: boolean;
}

/** A dismissed cross-project suppression suggestion (Phase 5). */
export interface SuggestionDismissal {
  rule: string;
  dismissedAt: string;
  /** ISO timestamp; the suggestion may reappear after this. */
  expiresAt: string;
}

export type StoreLine =
  | { type: "outcome"; record: OutcomeRecord }
  | { type: "suppression"; suppression: Suppression }
  | { type: "ingested"; receiptId: string; ts: string }
  | { type: "suggestion-dismissal"; dismissal: SuggestionDismissal };

/**
 * A cross-project suppression suggestion: other projects declined or
 * explicitly suppressed this rule. A suggestion never suppresses,
 * never affects the gate or score, and never appears for critical
 * security rules.
 */
export interface SuppressionSuggestion {
  rule: string;
  category: Category;
  /** Distinct other projects with a decline or explicit suppression. */
  projects: number;
  declinedProjects: number;
  suppressedProjects: number;
  /** Exact local command that would suppress the rule here. */
  command: string;
}

export interface MemoryIndex {
  version: 1;
  updatedAt: string;
  outcomes: number;
  suppressions: number;
  activeSuppressions: number;
  ingestedReceipts: number;
  corruptLines: number;
  byKind: Record<string, number>;
}

export interface MemoryConfigOverrides extends Partial<MemoryConfig> {}

function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Resolve memory config: defaults, then environment, then explicit
 * overrides (CLI flags). Config file values reach here through
 * applyConfigDefaults, which never overwrites real environment.
 */
export function resolveMemoryConfig(
  overrides: MemoryConfigOverrides = {},
  env: NodeJS.ProcessEnv = process.env,
): MemoryConfig {
  const base = DEFAULT_CONFIG.memory;
  const enabledFromEnv = env.REFLEX_MEMORY_ENABLED;
  const crossFromEnv = env.REFLEX_MEMORY_CROSS_PROJECT;
  return {
    enabled:
      overrides.enabled ??
      (enabledFromEnv === undefined ? base.enabled : enabledFromEnv !== "0"),
    storePath: overrides.storePath ?? env.REFLEX_MEMORY_PATH ?? base.storePath,
    suppressionsPath:
      overrides.suppressionsPath ??
      env.REFLEX_MEMORY_SUPPRESSIONS_PATH ??
      base.suppressionsPath,
    autoSuppressThreshold: Math.max(
      1,
      Math.floor(
        overrides.autoSuppressThreshold ??
          envInt(env, "REFLEX_MEMORY_AUTO_SUPPRESS_THRESHOLD", base.autoSuppressThreshold),
      ),
    ),
    rankingInfluence: Math.min(
      5,
      Math.max(
        0,
        overrides.rankingInfluence ??
          envInt(env, "REFLEX_MEMORY_RANKING_INFLUENCE", base.rankingInfluence),
      ),
    ),
    retentionMaxRecords: Math.max(
      100,
      Math.floor(
        overrides.retentionMaxRecords ??
          envInt(env, "REFLEX_MEMORY_RETENTION_MAX_RECORDS", base.retentionMaxRecords),
      ),
    ),
    suppressionReviewDays: Math.max(
      1,
      Math.floor(
        overrides.suppressionReviewDays ??
          envInt(env, "REFLEX_MEMORY_SUPPRESSION_REVIEW_DAYS", base.suppressionReviewDays),
      ),
    ),
    crossProject:
      overrides.crossProject ??
      (crossFromEnv === undefined ? base.crossProject : crossFromEnv !== "0"),
    globalPath: overrides.globalPath ?? env.REFLEX_MEMORY_GLOBAL_PATH ?? base.globalPath,
    globalInfluence: Math.min(
      2.5,
      Math.max(
        0,
        overrides.globalInfluence ??
          envInt(env, "REFLEX_MEMORY_GLOBAL_INFLUENCE", base.globalInfluence),
      ),
    ),
    globalDecayDays: Math.max(
      1,
      Math.floor(
        overrides.globalDecayDays ??
          envInt(env, "REFLEX_MEMORY_GLOBAL_DECAY_DAYS", base.globalDecayDays),
      ),
    ),
    suggestionThreshold: Math.max(
      1,
      Math.floor(
        overrides.suggestionThreshold ??
          envInt(env, "REFLEX_MEMORY_SUGGESTION_THRESHOLD", base.suggestionThreshold),
      ),
    ),
    suggestionDismissDays: Math.max(
      1,
      Math.floor(
        overrides.suggestionDismissDays ??
          envInt(env, "REFLEX_MEMORY_SUGGESTION_DISMISS_DAYS", base.suggestionDismissDays),
      ),
    ),
  };
}
