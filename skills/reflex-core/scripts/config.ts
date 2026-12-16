import type { Category, Severity } from "./findings.ts";

/**
 * Reflex configuration: one typed format.
 *
 * `reflex.config.ts` at the Reflex install root may export a default
 * config created with defineConfig(). The CLI loads only that file from
 * its own install root, never a config from a target project, because
 * importing a target project's config would execute its code.
 * Environment variables always win over config file values.
 */

export interface ReflexConfig {
  llm: {
    /** ollama runs fully locally and is the default. */
    provider: "ollama" | "openai" | "anthropic";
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
    /** Ollama (or provider) model names per tier. No secrets here. */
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
}

export const DEFAULT_CONFIG: ReflexConfig = {
  llm: { provider: "ollama" },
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
  };
}

/**
 * Apply config values as environment defaults. Existing environment
 * variables are never overwritten, and no secret is ever read from config.
 */
export function applyConfigDefaults(config: ReflexConfig): void {
  process.env.REFLEX_LLM_PROVIDER ??= config.llm.provider;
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
  process.env.HOST ??= config.webhook.host;
  process.env.PORT ??= String(config.webhook.port);
}
