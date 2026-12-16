import { defineConfig } from "./skills/reflex-core/scripts/config.ts";

/**
 * Reflex configuration.
 *
 * Loaded by the CLI from the Reflex install root only. Environment
 * variables (REFLEX_LLM_PROVIDER, REFLEX_LLM_MODEL, REFLEX_LLM_ENDPOINT,
 * HOST, PORT) always override these values. API keys belong in the
 * environment, never in this file.
 */
export default defineConfig({
  llm: {
    // Fully local by default. Set to "openai" or "anthropic" plus
    // REFLEX_LLM_API_KEY in the environment to use a cloud provider.
    provider: "ollama",
  },
  safety: {
    maxFilesPerCycle: 5,
    requireExplicitApproval: true,
  },
  webhook: {
    host: "127.0.0.1",
    port: 8787,
  },
  patch: {
    maxAttempts: 3,
    maxChangedLines: 400,
    timeBudgetMs: 600_000,
    // Verified low/medium codemod patches still need --apply unless
    // this is turned on. Critical/high are always propose-only
    // without an explicit CLI flag.
    autoApplyMechanical: false,
  },
});
