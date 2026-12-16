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

export type StoreLine =
  | { type: "outcome"; record: OutcomeRecord }
  | { type: "suppression"; suppression: Suppression }
  | { type: "ingested"; receiptId: string; ts: string };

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
  };
}
