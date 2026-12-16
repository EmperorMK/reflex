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
    // No provider is forced. Run `reflex setup` to choose one; the
    // choice is stored in ~/.reflex/config.json and outranks this
    // file. Environment variables outrank both. Options: "ollama"
    // (local, no key), "openai" (chat completions, key in env),
    // "anthropic" (Messages API, key in env), "openai-compatible"
    // (custom base URL, key optional), "none" (sensing and codemods
    // only). Setting a provider here is an explicit install-level
    // choice; API keys still belong in the environment, never here.
    // provider: "ollama",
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
    // Unset tiers fall back to REFLEX_LLM_MODEL, then the chosen
    // provider's suggested model. Governor caps bound one swarm run.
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
    // Cross-project learning is opt-in per project and off by
    // default. When on, this project contributes aggregate-only
    // records (rule, category, severity, outcome kind, day, salted
    // project key) to the global store and reads bounded transfer
    // plus advisory suppression suggestions. No paths, repo names,
    // code, evidence, reasons, or authors ever cross.
    crossProject: false,
    globalPath: "~/.reflex/memory",
    // Transfer cap, also at most half of rankingInfluence.
    globalInfluence: 1,
    // Decay: full weight to 180 days, half to 360, zero after.
    globalDecayDays: 180,
    // Other projects declining/suppressing a rule before a
    // suggestion is shown. Suggestions never suppress.
    suggestionThreshold: 3,
    suggestionDismissDays: 90,
  },
});
