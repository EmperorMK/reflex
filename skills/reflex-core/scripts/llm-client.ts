#!/usr/bin/env bun
/**
 * Reflex LLM Client: provider calls with optional context injection.
 *
 * No provider is forced. The user chooses one explicitly through
 * `reflex setup`, the environment, or the install config (see
 * provider.ts for precedence). With no provider configured, calls
 * fail with a clear error naming `reflex setup`, and the rest of
 * Reflex (sensing, codemods, memory) keeps working.
 *
 * Providers:
 * - ollama: POST {endpoint}/api/generate, no key
 * - openai: POST {endpoint}/chat/completions, Bearer key
 * - anthropic: POST {endpoint}/messages, x-api-key
 * - openai-compatible: chat completions shape at a custom base URL,
 *   key optional
 */

import { parseArgs } from "node:util";

import { buildSystemContext, buildPrompt } from "./context.ts";
import {
  resolveProvider,
  type LlmProvider,
  type ProviderSource,
} from "./provider.ts";

export interface LlmConfig {
  /** Null when no provider is configured. Never a silent fallback. */
  provider: LlmProvider | null;
  explicitlyNone: boolean;
  model: string | null;
  endpoint: string | null;
  /** From the environment only, never from a config file. */
  apiKey: string;
  configured: boolean;
  source: ProviderSource;
  unconfiguredReason: string | null;
  maxTokens: number;
  temperature: number;
}

export function getConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  const resolved = resolveProvider(env);
  return {
    ...resolved,
    maxTokens: parseInt(env.REFLEX_LLM_MAX_TOKENS || "4096", 10),
    temperature: parseFloat(env.REFLEX_LLM_TEMPERATURE || "0.2"),
  };
}

export function isConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return getConfig(env).configured;
}

/** Bounded error excerpt with any key material stripped. */
function errorExcerpt(body: string, apiKey: string): string {
  let text = body.slice(0, 500);
  if (apiKey) text = text.split(apiKey).join("[redacted]");
  return text.trim();
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  fetchFn: typeof fetch,
): Promise<Response> {
  return fetchFn(url, {
    method: "POST",
    signal: AbortSignal.timeout(120_000),
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/**
 * Call the configured provider. `fetchFn` is injectable for tests;
 * production uses the global fetch.
 */
export async function callLLMWithContext(
  task: string,
  projectPath?: string,
  options?: {
    includeMemory?: boolean;
    includeState?: boolean;
    includeGovernor?: boolean;
    customContext?: string;
    /** Per-call model override (swarm specialist tiers). */
    model?: string;
    /**
     * Send the task exactly as given, with no memory/context
     * injection. Swarm specialists use this so their bounded,
     * secret-redacted prompt is the whole prompt.
     */
    raw?: boolean;
    fetchFn?: typeof fetch;
    env?: NodeJS.ProcessEnv;
  },
): Promise<string> {
  const base = getConfig(options?.env);
  const config = options?.model ? { ...base, model: options.model } : base;
  const fetchFn = options?.fetchFn ?? fetch;

  if (!config.configured || !config.provider || !config.endpoint || !config.model) {
    throw new Error(config.unconfiguredReason ?? "No LLM provider configured. Run `reflex setup`.");
  }

  const prompt = options?.raw ? task : buildPrompt(task, projectPath);
  const fullPrompt = options?.customContext
    ? `${prompt}\n\n## Additional Context\n${options.customContext}`
    : prompt;
  const endpoint = config.endpoint.replace(/\/$/, "");

  if (config.provider === "ollama") {
    const response = await postJson(
      `${endpoint}/api/generate`,
      {},
      {
        model: config.model,
        prompt: fullPrompt,
        stream: false,
        options: { temperature: config.temperature, num_predict: config.maxTokens },
      },
      fetchFn,
    );
    if (!response.ok) {
      throw new Error(
        `Ollama error: ${response.status} ${errorExcerpt(await response.text(), config.apiKey)}`,
      );
    }
    const data = (await response.json()) as { response?: string };
    return data.response || "";
  }

  if (config.provider === "anthropic") {
    const response = await postJson(
      `${endpoint}/messages`,
      { "x-api-key": config.apiKey, "anthropic-version": "2023-06-01" },
      {
        model: config.model,
        max_tokens: config.maxTokens,
        temperature: config.temperature,
        messages: [{ role: "user", content: fullPrompt }],
      },
      fetchFn,
    );
    if (!response.ok) {
      throw new Error(
        `Anthropic API error: ${response.status} ${errorExcerpt(await response.text(), config.apiKey)}`,
      );
    }
    const data = (await response.json()) as {
      content?: Array<{ type?: string; text?: string }>;
    };
    return (data.content || [])
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("");
  }

  // OpenAI and OpenAI-compatible: chat completions shape. Newer
  // OpenAI models require max_completion_tokens and reject max_tokens;
  // some compatible servers only accept max_tokens. Some models also
  // accept only temperature 1 and reject any other value. Send the
  // modern field first, and on a 400 naming a field, retry once with
  // the compatible shape: max_tokens and/or temperature 1.
  const headers: Record<string, string> = config.apiKey
    ? { authorization: `Bearer ${config.apiKey}` }
    : {};
  const baseBody = {
    model: config.model,
    messages: [{ role: "user", content: fullPrompt }],
    temperature: config.temperature,
  };
  let response = await postJson(
    `${endpoint}/chat/completions`,
    headers,
    { ...baseBody, max_completion_tokens: config.maxTokens },
    fetchFn,
  );
  if (response.status === 400) {
    const bodyText = await response.text();
    const tokenFieldRejected = /max_completion_tokens|max_tokens/.test(bodyText);
    const temperatureRejected = /temperature/.test(bodyText);
    if (tokenFieldRejected || temperatureRejected) {
      response = await postJson(
        `${endpoint}/chat/completions`,
        headers,
        {
          ...baseBody,
          ...(temperatureRejected ? { temperature: 1 } : {}),
          ...(tokenFieldRejected
            ? { max_tokens: config.maxTokens }
            : { max_completion_tokens: config.maxTokens }),
        },
        fetchFn,
      );
    } else {
      throw new Error(
        `${config.provider} API error: 400 ${errorExcerpt(bodyText, config.apiKey)}`,
      );
    }
  }
  if (!response.ok) {
    throw new Error(
      `${config.provider} API error: ${response.status} ` +
        errorExcerpt(await response.text(), config.apiKey),
    );
  }
  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return data.choices?.[0]?.message?.content || "";
}

/**
 * Simple LLM call without full context (for quick tasks).
 * Options: model override per call, raw to skip context injection.
 */
export async function callLLM(
  prompt: string,
  options?: { model?: string; raw?: boolean; fetchFn?: typeof fetch; env?: NodeJS.ProcessEnv },
): Promise<string> {
  return callLLMWithContext(prompt, undefined, {
    includeMemory: false,
    includeState: false,
    model: options?.model,
    raw: options?.raw,
    fetchFn: options?.fetchFn,
    env: options?.env,
  });
}

/** Test the configured provider with a tiny prompt. */
export async function testConnection(
  options?: { fetchFn?: typeof fetch; env?: NodeJS.ProcessEnv },
): Promise<{ success: boolean; message: string; model?: string }> {
  const config = getConfig(options?.env);
  try {
    const response = await callLLM("Reply with exactly: REFLEX_LLM_OK", {
      raw: true,
      fetchFn: options?.fetchFn,
      env: options?.env,
    });
    if (response.includes("REFLEX_LLM_OK")) {
      return { success: true, message: "OK", model: config.model ?? undefined };
    }
    return { success: true, message: response.slice(0, 50), model: config.model ?? undefined };
  } catch (e) {
    return { success: false, message: (e as Error).message };
  }
}

/** Show current context (for debugging). */
export function showContext(projectPath?: string): string {
  return buildSystemContext(projectPath);
}

export async function generateFix(
  context: { metric: string; targetScore: number; constraints?: string[] },
  targetFile: string,
  currentContent: string,
  metric: string,
  targetScore: number
): Promise<{
  description: string;
  files: Array<{
    path: string;
    changes: Array<{
      type: "replace" | "insert";
      oldContent?: string;
      newContent: string;
      location?: { after?: string };
    }>;
  }>;
}> {
  const prompt = `Analyze this code and generate a fix to improve the ${metric} metric from current to ${targetScore}%.

Target file: ${targetFile}

Current content:
\`\`\`
${currentContent.slice(0, 4000)}
\`\`\`

Constraints:
${context.constraints?.map(c => `- ${c}`).join("\n") || "- No specific constraints"}

Output a JSON object with:
{
  "description": "Brief description of the fix",
  "files": [{
    "path": "${targetFile}",
    "changes": [{
      "type": "replace",
      "oldContent": "exact code to replace",
      "newContent": "new code"
    }]
  }]
}

If the fix is an insertion, use:
{
  "type": "insert",
  "location": { "after": "exact code to insert after" },
  "newContent": "code to insert"
}

Only output valid JSON. No explanation.`;

  const response = await callLLMWithContext(prompt);
  
  // Parse JSON from response. An unparseable response aborts: raw model
  // output must never become a whole-file replacement.
  const jsonMatch = response.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error("LLM fix proposal was not valid JSON; aborting without writing");
  }
  const parsed = JSON.parse(jsonMatch[0]) as {
    description?: unknown;
    files?: Array<{ path?: unknown; changes?: Array<{ type?: unknown; newContent?: unknown; oldContent?: unknown; location?: { after?: unknown } }> }>;
  };
  if (typeof parsed.description !== "string" || !Array.isArray(parsed.files) || parsed.files.length === 0) {
    throw new Error("LLM fix proposal missing description/files; aborting without writing");
  }
  for (const file of parsed.files) {
    if (typeof file.path !== "string" || !Array.isArray(file.changes) || file.changes.length === 0) {
      throw new Error("LLM fix proposal has a malformed file entry; aborting without writing");
    }
    for (const change of file.changes) {
      if ((change.type !== "replace" && change.type !== "insert") || typeof change.newContent !== "string") {
        throw new Error("LLM fix proposal has a malformed change; aborting without writing");
      }
    }
  }
  return parsed as Awaited<ReturnType<typeof generateFix>>;
}

// CLI interface
if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      config: { type: "boolean", default: false },
      test: { type: "boolean", default: false },
      prompt: { type: "string" },
      context: { type: "boolean", default: false },
      project: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: false,
  });
  
  if (values.help) {
    console.log(`
Reflex LLM Client - calls the provider you chose in reflex setup

Usage:
  bun llm-client.ts [options]

Options:
  --config              Show current configuration
  --test                Test LLM connection
  --prompt <text>       Send prompt with full context
  --context             Show the context that would be injected
  --project <path>      Project path for context
  -h, --help            Show this help

No provider is forced. Run 'reflex setup' to choose one, or set
REFLEX_LLM_PROVIDER (ollama, openai, anthropic, openai-compatible).
With no provider configured, sensing and codemods still work and
LLM calls fail with a clear error.
`);
    process.exit(0);
  }
  
  if (values.config) {
    const config = getConfig();
    console.log("\nReflex LLM Configuration:\n");
    console.log(`Provider:    ${config.provider ?? (config.explicitlyNone ? "none (chosen in setup)" : "not configured")}`);
    console.log(`Source:      ${config.source}`);
    console.log(`Model:       ${config.model ?? "-"}`);
    console.log(`Endpoint:    ${config.endpoint ?? "-"}`);
    console.log(`Configured:  ${config.configured ? "yes" : "no"}`);
    if (!config.configured && config.unconfiguredReason) {
      console.log(config.unconfiguredReason);
    }
    console.log(`Max Tokens:  ${config.maxTokens}`);
    console.log(`Temperature: ${config.temperature}`);
    console.log();
    process.exit(0);
  }
  
  if (values.context) {
    console.log("\nContext that gets injected:\n");
    console.log(showContext(values.project as string));
    process.exit(0);
  }
  
  if (values.test) {
    console.log("\nTesting LLM connection...\n");
    const result = await testConnection();
    
    if (result.success) {
      console.log(`✅ ${getConfig().provider} responded: ${result.message}`);
      if (result.model) console.log(`   Model: ${result.model}`);
    } else {
      console.log(`❌ Connection failed: ${result.message}`);
      process.exit(1);
    }
    process.exit(0);
  }
  
  if (values.prompt) {
    const response = await callLLMWithContext(
      values.prompt as string, 
      values.project as string | undefined
    );
    console.log(response);
    process.exit(0);
  }
  
  console.log("Run with --config, --test, --prompt, or --context");
}
