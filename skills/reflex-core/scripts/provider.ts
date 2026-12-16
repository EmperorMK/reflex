import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * LLM provider choice: explicit, never forced.
 *
 * No provider is a default. Until the user chooses one (reflex setup,
 * environment, or the install config), Reflex runs its deterministic
 * sensing and mechanical codemods only, and LLM specialists are
 * skipped with a reason naming `reflex setup`.
 *
 * Precedence, highest first:
 *   1. Environment (REFLEX_LLM_PROVIDER / _MODEL / _ENDPOINT)
 *   2. User config written by `reflex setup` (~/.reflex/config.json,
 *      or $REFLEX_USER_CONFIG when set)
 *   3. Install config (reflex.config.ts at the Reflex install root,
 *      applied by the CLI as environment defaults)
 *   4. Unset: no provider configured
 *
 * API keys live in the environment only. Nothing in this module reads
 * a key from, or writes a key to, any config file.
 */

export type LlmProvider = "ollama" | "openai" | "anthropic" | "openai-compatible";
export type ProviderChoice = LlmProvider | "none";

export interface ProviderOption {
  choice: ProviderChoice;
  label: string;
  description: string;
  requirements: string;
  /** Suggested model, shown as a suggestion the user can replace. */
  suggestedModel?: string;
  /** Standard endpoint, prefilled and editable. */
  standardEndpoint?: string;
  /** Env var that carries the API key, when one is needed. */
  keyEnvVar?: string;
  keyOptional?: boolean;
}

export const PROVIDER_OPTIONS: ProviderOption[] = [
  {
    choice: "ollama",
    label: "Ollama",
    description: "Local models on your own machine.",
    requirements: "No API key. Needs Ollama running and a model pulled.",
    suggestedModel: "qwen2.5:3b",
    standardEndpoint: "http://localhost:11434",
  },
  {
    choice: "openai",
    label: "OpenAI",
    description: "OpenAI chat completions API.",
    requirements: "Needs an API key in the environment.",
    suggestedModel: "gpt-4o",
    standardEndpoint: "https://api.openai.com/v1",
    keyEnvVar: "OPENAI_API_KEY",
  },
  {
    choice: "anthropic",
    label: "Anthropic",
    description: "Anthropic Messages API.",
    requirements: "Needs an API key in the environment.",
    suggestedModel: "claude-sonnet-4-20250514",
    standardEndpoint: "https://api.anthropic.com/v1",
    keyEnvVar: "ANTHROPIC_API_KEY",
  },
  {
    choice: "openai-compatible",
    label: "OpenAI-compatible endpoint",
    description:
      "Any server speaking the OpenAI chat completions shape: LM Studio, vLLM, OpenRouter, Ollama /v1, and similar.",
    requirements: "Needs a base URL. API key optional, depends on the server.",
    suggestedModel: "local-model",
    standardEndpoint: "http://localhost:1234/v1",
    keyEnvVar: "REFLEX_LLM_API_KEY",
    keyOptional: true,
  },
  {
    choice: "none",
    label: "None for now",
    description:
      "Deterministic sensing and mechanical codemods only. LLM specialists are skipped.",
    requirements: "Nothing. You can run reflex setup again later.",
  },
];

export const VALID_PROVIDER_NAMES = PROVIDER_OPTIONS.map((o) => o.choice);

export function providerOption(choice: ProviderChoice): ProviderOption {
  return PROVIDER_OPTIONS.find((o) => o.choice === choice) as ProviderOption;
}

/** Parse a setup answer: a number, a provider name, or null. Empty is null. */
export function parseProviderChoice(answer: string): ProviderChoice | null {
  const trimmed = answer.trim().toLowerCase();
  if (!trimmed) return null;
  const byNumber = PROVIDER_OPTIONS[Number(trimmed) - 1];
  if (/^[1-9]$/.test(trimmed) && byNumber) return byNumber.choice;
  const byName = PROVIDER_OPTIONS.find((o) => o.choice === trimmed);
  return byName ? byName.choice : null;
}

/** Render every option, numbered, with no preselected default. */
export function renderProviderOptions(): string {
  const lines = [
    "Choose an LLM provider. There is no default: Reflex uses only what you pick here.",
    "",
  ];
  PROVIDER_OPTIONS.forEach((option, index) => {
    lines.push(`  ${index + 1}. ${option.label} (${option.choice})`);
    lines.push(`     ${option.description}`);
    lines.push(`     ${option.requirements}`);
  });
  lines.push("");
  lines.push("Enter a number or a provider name:");
  return lines.join("\n");
}

export interface PersistedProviderChoice {
  provider: ProviderChoice;
  model?: string;
  endpoint?: string;
}

export function userConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.REFLEX_USER_CONFIG) return env.REFLEX_USER_CONFIG;
  return path.join(os.homedir(), ".reflex", "config.json");
}

/** Read the persisted choice. Corrupt or absent file means no choice. */
export function readUserProviderChoice(
  env: NodeJS.ProcessEnv = process.env,
): PersistedProviderChoice | null {
  try {
    const raw = fs.readFileSync(userConfigPath(env), "utf8");
    const parsed = JSON.parse(raw) as { llm?: Record<string, unknown> };
    const llm = parsed.llm;
    if (!llm || typeof llm.provider !== "string") return null;
    if (!VALID_PROVIDER_NAMES.includes(llm.provider as ProviderChoice)) return null;
    return {
      provider: llm.provider as ProviderChoice,
      model: typeof llm.model === "string" ? llm.model : undefined,
      endpoint: typeof llm.endpoint === "string" ? llm.endpoint : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Persist the non-secret choice. Only provider, model, and endpoint
 * are written, whatever else the caller passes. Other top-level keys
 * already in the file are preserved.
 */
export function writeUserProviderChoice(
  choice: PersistedProviderChoice,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const file = userConfigPath(env);
  let existing: Record<string, unknown> = {};
  try {
    existing = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    existing = {};
  }
  const llm: Record<string, string> = { provider: choice.provider };
  if (choice.model) llm.model = choice.model;
  if (choice.endpoint) llm.endpoint = choice.endpoint;
  existing.llm = llm;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(existing, null, 2) + "\n");
  return file;
}

export type ProviderSource = "env" | "user-config" | "install-config" | "unset";

export interface ResolvedProvider {
  /** Null means no provider configured. Never a silent fallback. */
  provider: LlmProvider | null;
  /** True when the user explicitly chose "none". */
  explicitlyNone: boolean;
  model: string | null;
  endpoint: string | null;
  source: ProviderSource;
  /** API key from the environment only. Never persisted. */
  apiKey: string;
  /** Whether an LLM call can be attempted right now. */
  configured: boolean;
  /** Why not, when configured is false. Names reflex setup. */
  unconfiguredReason: string | null;
}

export const NO_PROVIDER_MESSAGE =
  "No LLM provider configured. Run `reflex setup` to choose one, or set " +
  "REFLEX_LLM_PROVIDER (ollama, openai, anthropic, openai-compatible) " +
  "plus REFLEX_LLM_API_KEY where the provider needs a key. " +
  "Deterministic sensing and codemods work without a provider.";

function keyFromEnv(provider: LlmProvider, env: NodeJS.ProcessEnv): string {
  if (env.REFLEX_LLM_API_KEY) return env.REFLEX_LLM_API_KEY;
  if (provider === "openai") return env.OPENAI_API_KEY || "";
  if (provider === "anthropic") return env.ANTHROPIC_API_KEY || "";
  return "";
}

function finish(
  choice: ProviderChoice | null,
  model: string | undefined,
  endpoint: string | undefined,
  source: ProviderSource,
  env: NodeJS.ProcessEnv,
): ResolvedProvider {
  if (choice === null || choice === "none") {
    return {
      provider: null,
      explicitlyNone: choice === "none",
      model: null,
      endpoint: null,
      source,
      apiKey: "",
      configured: false,
      unconfiguredReason: NO_PROVIDER_MESSAGE,
    };
  }
  const option = providerOption(choice);
  const apiKey = keyFromEnv(choice, env);
  const needsKey = !!option.keyEnvVar && !option.keyOptional;
  const configured = !needsKey || !!apiKey;
  return {
    provider: choice,
    explicitlyNone: false,
    model: model || option.suggestedModel || null,
    endpoint:
      endpoint ||
      (choice === "ollama" ? env.OLLAMA_HOST : undefined) ||
      (choice === "openai" ? env.OPENAI_API_BASE : undefined) ||
      option.standardEndpoint ||
      null,
    source,
    apiKey,
    configured,
    unconfiguredReason: configured
      ? null
      : `Provider "${choice}" is chosen but no API key is set. Export ` +
        `${option.keyEnvVar} (or REFLEX_LLM_API_KEY) in your environment; ` +
        "keys are never stored in config. Run `reflex setup --show` to inspect.",
  };
}

/**
 * Resolve the effective provider. `installChoice` is the install-root
 * reflex.config.ts llm section when the caller has loaded it; the CLI
 * also applies it as environment defaults, in which case it arrives
 * through env. User config outranks install config, env outranks both.
 */
export function resolveProvider(
  env: NodeJS.ProcessEnv = process.env,
  installChoice?: PersistedProviderChoice | null,
): ResolvedProvider {
  const envProvider = env.REFLEX_LLM_PROVIDER?.trim().toLowerCase();
  if (envProvider) {
    if (VALID_PROVIDER_NAMES.includes(envProvider as ProviderChoice)) {
      return finish(
        envProvider as ProviderChoice,
        env.REFLEX_LLM_MODEL,
        env.REFLEX_LLM_ENDPOINT,
        "env",
        env,
      );
    }
    // An unrecognized env value is a user error, not a cue to guess.
    return {
      provider: null,
      explicitlyNone: false,
      model: null,
      endpoint: null,
      source: "env",
      apiKey: "",
      configured: false,
      unconfiguredReason:
        `REFLEX_LLM_PROVIDER="${env.REFLEX_LLM_PROVIDER}" is not a known provider. ` +
        `Valid values: ${VALID_PROVIDER_NAMES.join(", ")}. Run \`reflex setup\` to choose.`,
    };
  }
  const user = readUserProviderChoice(env);
  if (user) {
    return finish(
      user.provider,
      env.REFLEX_LLM_MODEL || user.model,
      env.REFLEX_LLM_ENDPOINT || user.endpoint,
      "user-config",
      env,
    );
  }
  if (installChoice) {
    return finish(
      installChoice.provider,
      env.REFLEX_LLM_MODEL || installChoice.model,
      env.REFLEX_LLM_ENDPOINT || installChoice.endpoint,
      "install-config",
      env,
    );
  }
  return finish(null, undefined, undefined, "unset", env);
}
