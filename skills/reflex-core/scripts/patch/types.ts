/**
 * Verified patch loop types (Phase 2, split in Phase 3).
 */
import type { Finding, Severity } from "../findings.ts";

export const SEVERITY_RANK: Record<Severity, number> = {
  critical: 0, high: 1, medium: 2, low: 3, info: 4,
};

export type PatchDecision = "proposed" | "applied" | "rejected";

export interface VerificationRun {
  metric: string;
  status: number;
  timedOut: boolean;
  /** Parsed failure count where measurable (bun test fails, tsc errors). */
  failures: number | null;
  outputTail: string;
}

export interface AttemptRecord {
  attempt: number;
  source: string;
  outcome: "verified" | "rejected" | "error";
  reasons: string[];
  diff: string;
  filesTouched: string[];
  changedLines: number;
  verification: VerificationRun[];
  findingsBefore: number;
  findingsAfter: number | null;
  targetedResolved: number;
  /** Targeted rule|file groups resolved by this attempt (Phase 4). */
  resolvedKeys?: string[];
  newCriticalHigh: number;
  /** Reviewer verdict when a reviewer ran on this attempt (Phase 3). */
  review?: ReviewVerdict;
}

/** What the reviewer sees: a verified proposal, before approval tiers. */
export interface ReviewProposal {
  /** Secret-redacted unified diff. */
  diff: string;
  filesTouched: string[];
  changedLines: number;
  findings: Finding[];
  targetFiles: string[];
  attempt: AttemptRecord;
  baselineVerification: VerificationRun[];
}

export interface ReviewVerdict {
  verdict: "approved" | "vetoed";
  reasons: string[];
  /** Deterministic checks that ran, with pass/fail each. No scores. */
  checks: Array<{ name: string; passed: boolean; detail: string }>;
}

export interface PatchReceipt {
  id: string;
  createdAt: string;
  finishedAt: string;
  project: string;
  isolation: "git-worktree" | "temp-copy" | "none";
  branch: string | null;
  worktreePath: string | null;
  worktreeKept: boolean;
  goal: string;
  findingsTargeted: Finding[];
  baseline: {
    score: number | null;
    findings: number;
    verification: VerificationRun[];
    baselineFailed: boolean;
  };
  attempts: AttemptRecord[];
  decision: PatchDecision;
  decisionReasons: string[];
  provider: string;
  filesTouched: string[];
  diff: string;
  artifactDir: string;
  receiptPath: string;
  summaryPath: string;
  diffPath: string | null;
}

export interface PatchOptions {
  project: string;
  findings: Finding[];
  goal?: string;
  constraints?: string[];
  /** Files the LLM may touch. Defaults to the files named by findings. */
  targetFiles?: string[];
  apply?: boolean;
  allowDirty?: boolean;
  allowBaselineFailure?: boolean;
  allowCriticalApply?: boolean;
  allowSensitiveFiles?: boolean;
  keepWorktree?: boolean;
  maxAttempts?: number;
  maxFiles?: number;
  maxChangedLines?: number;
  timeBudgetMs?: number;
  artifactDir?: string;
  /** Allowlisted metric names. Defaults to project-signal selection. */
  verifyMetrics?: string[];
  /** Only mechanical codemods, never call the LLM. */
  codemodsOnly?: boolean;
  /** Skip mechanical codemods and go straight to the LLM. */
  skipCodemods?: boolean;
  /** Auto-apply verified low/medium codemod patches without --apply. */
  autoApplyMechanical?: boolean;
  /** Injected LLM for tests. Receives the prompt, returns raw output. */
  llm?: (prompt: string) => Promise<string>;
  providerLabel?: string;
  /**
   * Reviewer (Phase 3 swarm). Runs on a verified proposal before the
   * approval tiers; a veto rejects the patch with recorded reasons
   * and nothing is applied. Reviewer errors fail closed (veto).
   */
  reviewer?: (proposal: ReviewProposal) => Promise<ReviewVerdict>;
  /** Specialist role template prepended to the patch prompt. */
  promptTemplate?: string;
  /** Total character budget for file excerpts in the prompt. */
  contextBudgetChars?: number;
  /** Prompt excerpts are windows around finding lines, line-numbered. */
  excerptAroundFindings?: boolean;
  /** Bounded, redacted outcome-history digest for the prompt (Phase 4). */
  historyDigest?: string;
  /**
   * Record outcomes into project memory at finish (Phase 4).
   * Default true; the swarm disables it and records serially itself.
   */
  recordMemory?: boolean;
  /** Memory config overrides, mainly for tests and --no-memory. */
  memoryConfig?: import("../memory/types.ts").MemoryConfigOverrides;
}
