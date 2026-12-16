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
};

export function defineConfig(config: Partial<ReflexConfig>): ReflexConfig {
  return {
    llm: { ...DEFAULT_CONFIG.llm, ...config.llm },
    safety: { ...DEFAULT_CONFIG.safety, ...config.safety, requireExplicitApproval: true },
    webhook: { ...DEFAULT_CONFIG.webhook, ...config.webhook },
    patch: { ...DEFAULT_CONFIG.patch, ...config.patch },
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
  process.env.HOST ??= config.webhook.host;
  process.env.PORT ??= String(config.webhook.port);
}
