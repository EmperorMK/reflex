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
  swarm: {
    // Specialist agents, one per finding category. Security and
    // correctness use the large tier, the rest the small tier; set
    // model names here or via REFLEX_SWARM_MODEL_SMALL/LARGE.
    // Unset tiers fall back to REFLEX_LLM_MODEL, then the provider
    // default. Governor caps bound one whole swarm run.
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
    // Deterministic reviewer checks always run; LLM review is opt-in.
    reviewLlm: false,
  },
  memory: {
    // Project outcome memory under .reflex/memory (gitignored,
    // local only, deletable). Memory disabled means Phase 3 behavior.
    enabled: true,
    storePath: ".reflex/memory",
    // Human-authored suppressions at the project root: committable,
    // reviewable in PRs, deliberately not under gitignored .reflex/.
    suppressionsPath: "suppressions.md",
    // Reviewer-veto or user-declined rejections of one rule in one
    // file before auto-suppression. Critical security findings are
    // never auto-suppressed.
    autoSuppressThreshold: 3,
    // Bounded ranking adjustment from outcome history.
    rankingInfluence: 2,
    retentionMaxRecords: 5000,
    suppressionReviewDays: 90,
  },
});
