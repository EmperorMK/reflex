import type { Category, Severity } from "./findings.ts";
import type { ProviderChoice } from "./provider.ts";

export type { LlmProvider, ProviderChoice } from "./provider.ts";

/**
 * Reflex configuration: one typed format.
 *
 * `reflex.config.ts` at the Reflex install root may export a default
 * config created with defineConfig(). The CLI loads only that file from
 * its own install root, never a config from a target project, because
 * importing a target project's config would execute its code.
 * Environment variables always win over config file values.
 *
 * Provider precedence: environment, then the user config written by
 * `reflex setup` (~/.reflex/config.json), then this install config,
 * then unset. No provider is a default: unset means deterministic
 * sensing and codemods only until the user chooses.
 */

export interface ReflexConfig {
  llm: {
    /**
     * Explicit provider choice. Unset (the shipped state) forces
     * nothing: run `reflex setup` to choose, or set
     * REFLEX_LLM_PROVIDER. "none" records a deliberate no-LLM choice.
     */
    provider?: ProviderChoice;
    model?: string;
    endpoint?: string;
  };
  safety: {
    /** Maximum files a single autonomous cycle may touch. */
    maxFilesPerCycle: number;
    /** Writes require an explicit CLI flag. Config can never grant approval. */
    requireExplicitApproval: true;
  };
  webhook: {
    host: string;
    port: number;
  };
  patch: {
    /** Maximum patch attempts per prescription. */
    maxAttempts: number;
    /** Maximum changed lines in one verified patch. */
    maxChangedLines: number;
    /** Total patch-loop time budget in milliseconds. */
    timeBudgetMs: number;
    /**
     * Auto-apply verified mechanical codemod patches at low/medium
     * severity without --apply. Critical/high are always propose-only
     * unless an explicit CLI flag says otherwise.
     */
    autoApplyMechanical: boolean;
  };
  swarm: {
    /** Specialist roles enabled, one per finding category. */
    enabledRoles: Category[];
    /** Model names per specialist tier for the chosen provider. No secrets here. */
    models: { small?: string; large?: string };
    /** Parallel specialist agents (same-file agents always serialize). */
    concurrency: number;
    /** Governor caps for one swarm run. */
    maxAgents: number;
    maxLlmCalls: number;
    maxAttempts: number;
    timeBudgetMs: number;
    /** Whole-run blast radius across all agents. */
    maxFiles: number;
    maxChangedLines: number;
    /** Findings below this severity are not routed to specialists. */
    severityFloor: Severity;
    /** Optional LLM review on top of deterministic reviewer checks. */
    reviewLlm: boolean;
  };
  memory: {
    /** Outcome learning (Phase 4). Disabled means Phase 3 behavior. */
    enabled: boolean;
    /**
     * Outcome store directory. Relative paths resolve inside the
     * target project. The store is local, inspectable, deletable.
     */
    storePath: string;
    /**
     * Human-authored suppressions file. Relative paths resolve
     * inside the target project. Default is the project root,
     * deliberately committable and reviewable in PRs, not under
     * gitignored .reflex/.
     */
    suppressionsPath: string;
    /**
     * Reviewer-veto or user-declined rejections of the same rule in
     * the same file before an auto-suppression is created. Critical
     * security findings are never auto-suppressed.
     */
    autoSuppressThreshold: number;
    /** Maximum absolute ranking adjustment from history. */
    rankingInfluence: number;
    /** Compaction cap on stored outcome records. */
    retentionMaxRecords: number;
    /** Days before an auto-suppression expires and is reviewed again. */
    suppressionReviewDays: number;
    /**
     * Cross-project learning (Phase 5), opt-in per project and off
     * by default. When on, this project contributes aggregate-only
     * records to the global store and reads bounded ranking transfer
     * and suppression suggestions from other projects. When off, the
     * global store is neither read nor written and behavior is
     * exactly Phase 4.
     */
    crossProject: boolean;
    /**
     * Global aggregate store directory. A leading ~ expands to the
     * home directory. Holds aggregates.jsonl, a generated MEMORY.md
     * digest, and the salt file that keys project identities.
     */
    globalPath: string;
    /**
     * Maximum absolute ranking adjustment from other projects. The
     * effective cap is also at most half of rankingInfluence, so
     * local history always outweighs transferred history.
     */
    globalInfluence: number;
    /**
     * Decay window for transferred history: records up to this old
     * weigh fully, up to twice this weigh half, older weigh zero.
     */
    globalDecayDays: number;
    /**
     * Other projects that must have declined or explicitly
     * suppressed a rule before a suppression suggestion is shown.
     * Suggestions never suppress and never appear for critical
     * security rules.
     */
    suggestionThreshold: number;
    /** Days a dismissed suppression suggestion stays dismissed. */
    suggestionDismissDays: number;
  };
}

export const DEFAULT_CONFIG: ReflexConfig = {
  llm: {},
  safety: { maxFilesPerCycle: 5, requireExplicitApproval: true },
  webhook: { host: "127.0.0.1", port: 8787 },
  patch: {
    maxAttempts: 3,
    maxChangedLines: 400,
    timeBudgetMs: 600_000,
    autoApplyMechanical: false,
  },
  swarm: {
    enabledRoles: [
      "security", "correctness", "dependencies",
      "reliability", "tests", "maintainability",
    ],
    models: {},
    concurrency: 2,
    maxAgents: 6,
    maxLlmCalls: 12,
    maxAttempts: 12,
    timeBudgetMs: 900_000,
    maxFiles: 10,
    maxChangedLines: 800,
    severityFloor: "low",
    reviewLlm: false,
  },
  memory: {
    enabled: true,
    storePath: ".reflex/memory",
    suppressionsPath: "suppressions.md",
    autoSuppressThreshold: 3,
    rankingInfluence: 2,
    retentionMaxRecords: 5000,
    suppressionReviewDays: 90,
    crossProject: false,
    globalPath: "~/.reflex/memory",
    globalInfluence: 1,
    globalDecayDays: 180,
    suggestionThreshold: 3,
    suggestionDismissDays: 90,
  },
};

export function defineConfig(config: Partial<ReflexConfig>): ReflexConfig {
  return {
    llm: { ...DEFAULT_CONFIG.llm, ...config.llm },
    safety: { ...DEFAULT_CONFIG.safety, ...config.safety, requireExplicitApproval: true },
    webhook: { ...DEFAULT_CONFIG.webhook, ...config.webhook },
    patch: { ...DEFAULT_CONFIG.patch, ...config.patch },
    swarm: {
      ...DEFAULT_CONFIG.swarm,
      ...config.swarm,
      models: { ...DEFAULT_CONFIG.swarm.models, ...config.swarm?.models },
    },
    memory: { ...DEFAULT_CONFIG.memory, ...config.memory },
  };
}

/**
 * Apply config values as environment defaults. Existing environment
 * variables are never overwritten, and no secret is ever read from config.
 */
export function applyConfigDefaults(config: ReflexConfig): void {
  // Only an explicit install-config choice is applied, and only as a
  // default the environment and user config can outrank (the CLI
  // applies user config after this). Unset stays unset.
  if (config.llm.provider) process.env.REFLEX_LLM_PROVIDER ??= config.llm.provider;
  if (config.llm.model) process.env.REFLEX_LLM_MODEL ??= config.llm.model;
  if (config.llm.endpoint) process.env.REFLEX_LLM_ENDPOINT ??= config.llm.endpoint;
  process.env.REFLEX_MAX_FILES_PER_CYCLE ??= String(config.safety.maxFilesPerCycle);
  process.env.REFLEX_PATCH_MAX_ATTEMPTS ??= String(config.patch.maxAttempts);
  process.env.REFLEX_PATCH_MAX_CHANGED_LINES ??= String(config.patch.maxChangedLines);
  process.env.REFLEX_PATCH_TIME_BUDGET_MS ??= String(config.patch.timeBudgetMs);
  if (config.patch.autoApplyMechanical) process.env.REFLEX_PATCH_AUTO_APPLY_MECHANICAL ??= "1";
  process.env.REFLEX_SWARM_ROLES ??= config.swarm.enabledRoles.join(",");
  if (config.swarm.models.small) process.env.REFLEX_SWARM_MODEL_SMALL ??= config.swarm.models.small;
  if (config.swarm.models.large) process.env.REFLEX_SWARM_MODEL_LARGE ??= config.swarm.models.large;
  process.env.REFLEX_SWARM_CONCURRENCY ??= String(config.swarm.concurrency);
  process.env.REFLEX_SWARM_MAX_AGENTS ??= String(config.swarm.maxAgents);
  process.env.REFLEX_SWARM_MAX_LLM_CALLS ??= String(config.swarm.maxLlmCalls);
  process.env.REFLEX_SWARM_MAX_ATTEMPTS ??= String(config.swarm.maxAttempts);
  process.env.REFLEX_SWARM_TIME_BUDGET_MS ??= String(config.swarm.timeBudgetMs);
  process.env.REFLEX_SWARM_MAX_FILES ??= String(config.swarm.maxFiles);
  process.env.REFLEX_SWARM_MAX_CHANGED_LINES ??= String(config.swarm.maxChangedLines);
  process.env.REFLEX_SWARM_SEVERITY_FLOOR ??= config.swarm.severityFloor;
  if (config.swarm.reviewLlm) process.env.REFLEX_SWARM_REVIEW_LLM ??= "1";
  process.env.REFLEX_MEMORY_ENABLED ??= config.memory.enabled ? "1" : "0";
  process.env.REFLEX_MEMORY_PATH ??= config.memory.storePath;
  process.env.REFLEX_MEMORY_SUPPRESSIONS_PATH ??= config.memory.suppressionsPath;
  process.env.REFLEX_MEMORY_AUTO_SUPPRESS_THRESHOLD ??= String(config.memory.autoSuppressThreshold);
  process.env.REFLEX_MEMORY_RANKING_INFLUENCE ??= String(config.memory.rankingInfluence);
  process.env.REFLEX_MEMORY_RETENTION_MAX_RECORDS ??= String(config.memory.retentionMaxRecords);
  process.env.REFLEX_MEMORY_SUPPRESSION_REVIEW_DAYS ??= String(config.memory.suppressionReviewDays);
  process.env.REFLEX_MEMORY_CROSS_PROJECT ??= config.memory.crossProject ? "1" : "0";
  process.env.REFLEX_MEMORY_GLOBAL_PATH ??= config.memory.globalPath;
  process.env.REFLEX_MEMORY_GLOBAL_INFLUENCE ??= String(config.memory.globalInfluence);
  process.env.REFLEX_MEMORY_GLOBAL_DECAY_DAYS ??= String(config.memory.globalDecayDays);
  process.env.REFLEX_MEMORY_SUGGESTION_THRESHOLD ??= String(config.memory.suggestionThreshold);
  process.env.REFLEX_MEMORY_SUGGESTION_DISMISS_DAYS ??= String(config.memory.suggestionDismissDays);
  process.env.HOST ??= config.webhook.host;
  process.env.PORT ??= String(config.webhook.port);
}
