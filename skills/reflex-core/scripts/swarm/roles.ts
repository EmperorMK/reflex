/**
 * Swarm specialist roles and config resolution (Phase 3).
 * One specialist per finding category, with a model tier, a focused
 * prompt template, and a bounded context budget.
 */
import { DEFAULT_CONFIG, type ReflexConfig } from "../config.ts";
import { CATEGORIES, SEVERITIES, type Category, type Severity } from "../findings.ts";

export type ModelTier = "small" | "large";
export type LlmFn = (prompt: string) => Promise<string>;

export interface SpecialistRole {
  id: Category;
  title: string;
  tier: ModelTier;
  /** Category scope in one line, for receipts and docs. */
  scope: string;
  /** Focused prompt template prepended to the patch prompt. */
  promptTemplate: string;
  /** Bounded context: total excerpt characters for this specialist. */
  contextBudgetChars: number;
  maxFindings: number;
}

function role(
  id: Category,
  title: string,
  tier: ModelTier,
  scope: string,
  focus: string,
  contextBudgetChars: number,
): SpecialistRole {
  return {
    id,
    title,
    tier,
    scope,
    promptTemplate:
      `You are the Reflex ${title} specialist. Scope: ${scope}. ` +
      `Focus: ${focus} ` +
      "Stay inside your category: do not refactor unrelated code, do not " +
      "touch files outside the target list, and prefer the smallest diff " +
      "that resolves each finding. Secret values in excerpts are redacted; " +
      "never invent or restore a secret value.",
    contextBudgetChars,
    maxFindings: 10,
  };
}

export const SPECIALIST_ROLES: Record<Category, SpecialistRole> = {
  security: role(
    "security", "security", "large",
    "secrets, dangerous patterns, injection and XSS sinks",
    "Remove the sink or the secret, fail closed, and never weaken a check to make a finding disappear.",
    16_000,
  ),
  correctness: role(
    "correctness", "correctness", "large",
    "type errors and type-safety signals",
    "Fix the type error at its source; do not silence it with any, casts, or ts-ignore comments.",
    16_000,
  ),
  dependencies: role(
    "dependencies", "dependencies", "small",
    "offline dependency risk in package.json",
    "Pin ranges and remove remote or local-path resolution; never edit lockfiles.",
    8_000,
  ),
  reliability: role(
    "reliability", "reliability", "small",
    "swallowed errors and dense branching",
    "Handle or surface errors with context; extract decision logic only where the finding points.",
    8_000,
  ),
  tests: role(
    "tests", "tests", "small",
    "skipped, empty, or missing tests",
    "Unskip or fill in existing test files with real assertions. New files cannot be created by a patch, so say so through a minimal diff only when an existing file can carry the coverage.",
    8_000,
  ),
  maintainability: role(
    "maintainability", "maintainability", "small",
    "markers, long files, deep nesting",
    "Resolve the marker or extract the nested block; no drive-by reformatting.",
    8_000,
  ),
};

export type SwarmConfig = ReflexConfig["swarm"];

export interface SwarmConfigOverrides extends Partial<Omit<SwarmConfig, "models">> {
  models?: { small?: string; large?: string };
  categories?: Category[];
}

function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Resolve swarm config: defaults, then environment, then explicit
 * overrides (CLI flags). Environment names follow the existing
 * REFLEX_* pattern; config file values reach here through
 * applyConfigDefaults, which never overwrites real environment.
 */
export function resolveSwarmConfig(
  overrides: SwarmConfigOverrides = {},
  env: NodeJS.ProcessEnv = process.env,
): SwarmConfig {
  const base = DEFAULT_CONFIG.swarm;
  const rolesFromEnv = env.REFLEX_SWARM_ROLES
    ?.split(",")
    .map((value) => value.trim())
    .filter((value): value is Category => (CATEGORIES as string[]).includes(value));
  const floorFromEnv = env.REFLEX_SWARM_SEVERITY_FLOOR;
  const resolved: SwarmConfig = {
    enabledRoles:
      overrides.enabledRoles ??
      (rolesFromEnv && rolesFromEnv.length > 0 ? rolesFromEnv : base.enabledRoles),
    models: {
      small: overrides.models?.small ?? env.REFLEX_SWARM_MODEL_SMALL ?? base.models.small,
      large: overrides.models?.large ?? env.REFLEX_SWARM_MODEL_LARGE ?? base.models.large,
    },
    concurrency: Math.max(1, overrides.concurrency ?? envInt(env, "REFLEX_SWARM_CONCURRENCY", base.concurrency)),
    maxAgents: Math.max(0, overrides.maxAgents ?? envInt(env, "REFLEX_SWARM_MAX_AGENTS", base.maxAgents)),
    maxLlmCalls: Math.max(0, overrides.maxLlmCalls ?? envInt(env, "REFLEX_SWARM_MAX_LLM_CALLS", base.maxLlmCalls)),
    maxAttempts: Math.max(0, overrides.maxAttempts ?? envInt(env, "REFLEX_SWARM_MAX_ATTEMPTS", base.maxAttempts)),
    timeBudgetMs: Math.max(0, overrides.timeBudgetMs ?? envInt(env, "REFLEX_SWARM_TIME_BUDGET_MS", base.timeBudgetMs)),
    maxFiles: Math.max(0, overrides.maxFiles ?? envInt(env, "REFLEX_SWARM_MAX_FILES", base.maxFiles)),
    maxChangedLines: Math.max(0, overrides.maxChangedLines ?? envInt(env, "REFLEX_SWARM_MAX_CHANGED_LINES", base.maxChangedLines)),
    severityFloor:
      overrides.severityFloor ??
      ((SEVERITIES as string[]).includes(floorFromEnv ?? "")
        ? (floorFromEnv as Severity)
        : base.severityFloor),
    reviewLlm: overrides.reviewLlm ?? (env.REFLEX_SWARM_REVIEW_LLM === "1" ? true : base.reviewLlm),
  };
  if (overrides.categories && overrides.categories.length > 0) {
    resolved.enabledRoles = resolved.enabledRoles.filter((id) =>
      overrides.categories?.includes(id),
    );
  }
  return resolved;
}

export function modelForRole(
  specialist: SpecialistRole,
  config: SwarmConfig,
  defaultModel?: string,
): string {
  return config.models[specialist.tier] ?? defaultModel ?? "provider-default";
}
