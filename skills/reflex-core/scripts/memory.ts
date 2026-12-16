/**
 * Reflex outcome memory (Phase 4): the swarm mind remembers.
 *
 * Specialist routing, ranking, suppression, and prompts consult a
 * project-local outcome store (.reflex/memory/outcomes.jsonl) built
 * from check runs and patch/swarm receipts, with a generated
 * MEMORY.md digest and human-authored suppressions.md at the
 * project root. Learning is bounded and
 * accountable: suppressions are explicit or threshold-based with
 * expiry, critical security findings are never auto-suppressed,
 * ranking influence is capped, and --no-memory or memory.enabled
 * false reproduces Phase 3 behavior exactly.
 */
import {
  computeScore,
  exitCodeForFindings,
  summarizeFindings,
  type Finding,
} from "./findings.ts";
import type { SensingResult } from "./sensing/types.ts";
import { MemoryStore, type SuppressedFinding } from "./memory/store.ts";
import type {
  MemoryConfigOverrides,
  SuppressionSuggestion,
} from "./memory/types.ts";

export * from "./memory/types.ts";
export * from "./memory/learning.ts";
export {
  appendSuppressionToFile,
  formatSuppressionEntry,
  parseSuppressionsMarkdown,
  renderMemoryDigest,
  SUPPRESSIONS_FILE_HEADER,
  type SuppressionFileEntryInput,
  type SuppressionFileError,
  type SuppressionFileParse,
} from "./memory/markdown.ts";
export {
  MemoryStore,
  openMemory,
  classifyRejection,
  type OpenMemoryOptions,
  type PartitionResult,
  type SuppressedFinding,
} from "./memory/store.ts";
export {
  aggregateFromOutcome,
  aggregateFromSuppression,
  decayWeight,
  expandGlobalPath,
  globalHistoryLine,
  globalRankingAdjustment,
  globalRuleStats,
  GlobalMemoryStore,
  normalizeRemoteUrl,
  projectIdentity,
  sanitizeGlobalRecord,
  suppressionSuggestions,
  type GlobalRecord,
  type GlobalRuleStats,
} from "./memory/global.ts";

export interface MemoryReport {
  enabled: boolean;
  suppressed: number;
  autoSuppressed: number;
  corruptLines: number;
  /** suppressions.md parse errors; those entries were not applied. */
  suppressionFileErrors: number;
  suppressionFileWarnings: string[];
  /** Digest write failure warning, when MEMORY.md could not be written. */
  digestWarning?: string;
  /** True when outcome history exists for the current findings. */
  historyInformed: boolean;
  recorded: { seen: number; reappeared: number; resolved: number };
  /** Cross-project learning state (Phase 5, opt-in). */
  crossProject: {
    enabled: boolean;
    globalCorruptLines: number;
    contributionWarning?: string;
  };
  /**
   * Advisory suppression suggestions from other projects. They
   * never suppress and never affect the gate or score.
   */
  suggestions: SuppressionSuggestion[];
}

export interface MemoryAwareResult extends SensingResult {
  suppressed: SuppressedFinding[];
  memory: MemoryReport;
}

export interface ApplyMemoryOptions {
  /** Skip suppression partitioning, show everything. */
  noSuppress?: boolean;
  /** Record seen/reappeared/resolved outcomes. Default true. */
  record?: boolean;
  /** Only record resolved when the scan covered these categories. */
  recordResolved?: boolean;
  config?: MemoryConfigOverrides;
  artifactDir?: string;
}

/**
 * Apply memory to a sensing result: partition suppressed findings
 * out of the gate and score, record check outcomes, and report what
 * memory did. With memory disabled the result is Phase 3 identical
 * apart from the added empty memory fields.
 */
export function applyMemoryToResult(
  project: string,
  result: SensingResult,
  options: ApplyMemoryOptions = {},
): MemoryAwareResult {
  const store = MemoryStore.open(project, {
    config: options.config,
    artifactDir: options.artifactDir,
  });
  const empty: MemoryReport = {
    enabled: store.enabled,
    suppressed: 0,
    autoSuppressed: 0,
    corruptLines: store.corruptLines,
    suppressionFileErrors: store.enabled ? store.suppressionFileErrors.length : 0,
    suppressionFileWarnings: store.enabled
      ? store.suppressionFileErrors.map(
          (e) => `suppressions.md line ${e.line} (${e.entry}): ${e.message}`,
        )
      : [],
    historyInformed: false,
    recorded: { seen: 0, reappeared: 0, resolved: 0 },
    crossProject: {
      enabled: store.crossProjectEnabled,
      globalCorruptLines: store.crossProjectStatus().globalCorruptLines,
    },
    suggestions: [],
  };
  if (!store.enabled) {
    return { ...result, suppressed: [], memory: empty };
  }
  const recorded =
    options.record === false
      ? { seen: 0, reappeared: 0, resolved: 0 }
      : store.recordCheck(
          result.findings,
          options.recordResolved === false ? null : result.measured,
        );
  const partition = options.noSuppress
    ? {
        active: result.findings,
        suppressed: [] as SuppressedFinding[],
        autoCreated: [],
        suppressionFileErrors: store.suppressionFileErrors,
      }
    : store.partition(result.findings);
  store.refreshDigest();
  const active = partition.active;
  const score = computeScore(active, result.measured);
  const counts = summarizeFindings(active);
  const summary = {
    ...result.summary,
    total: counts.total,
    bySeverity: counts.bySeverity,
    byCategory: counts.byCategory,
    suppressed: partition.suppressed.length,
  };
  const metrics = result.metrics.map((metric) => {
    const inCategory = active.filter((f) => f.category === metric.name);
    return {
      ...metric,
      value: inCategory.length,
      score: metric.measured ? (computeScore(inCategory, [metric.name]) ?? 0) : 0,
      status: !metric.measured
        ? "unmeasured"
        : inCategory.some((f) => f.severity === "critical" || f.severity === "high")
          ? "critical"
          : inCategory.length > 0
            ? "warning"
            : "healthy",
      details: metric.measured
        ? `${inCategory.length} active findings in ${metric.name}` +
          (partition.suppressed.some((s) => s.finding.category === metric.name)
            ? `, ${partition.suppressed.filter((s) => s.finding.category === metric.name).length} suppressed`
            : "")
        : metric.details,
    };
  });
  const measuredMetrics = metrics.filter((m) => m.measured);
  const weakest = measuredMetrics.reduce<(typeof metrics)[number] | null>(
    (min, m) => (min === null || m.score < min.score ? m : min),
    null,
  );
  const rules = new Set(result.findings.map((f) => f.rule));
  return {
    ...result,
    findings: active,
    summary,
    score,
    compositeScore: score ?? 0,
    metrics,
    weakestMetric: weakest?.name ?? "none",
    suppressed: partition.suppressed,
    memory: {
      enabled: true,
      suppressed: partition.suppressed.length,
      autoSuppressed: partition.autoCreated.length,
      corruptLines: store.corruptLines,
      suppressionFileErrors: store.suppressionFileErrors.length,
      suppressionFileWarnings: store.suppressionFileErrors.map(
        (e) => `suppressions.md line ${e.line} (${e.entry}): ${e.message}`,
      ),
      ...(store.digestWarning ? { digestWarning: store.digestWarning } : {}),
      historyInformed: store.outcomes.some((record) => rules.has(record.rule)),
      recorded,
      crossProject: {
        enabled: store.crossProjectEnabled,
        globalCorruptLines: store.crossProjectStatus().globalCorruptLines,
        ...(store.contributionWarning
          ? { contributionWarning: store.contributionWarning }
          : {}),
      },
      suggestions: store.suggestions(active),
    },
  };
}

/** Gate exit code over active findings only. */
export function memoryGateExitCode(result: MemoryAwareResult): 0 | 1 {
  return exitCodeForFindings(result.findings);
}

export type { Finding };
