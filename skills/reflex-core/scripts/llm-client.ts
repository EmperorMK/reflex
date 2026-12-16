#!/usr/bin/env bun
/**
 * Reflex LLM Client v2 - Context-aware LLM calls
 * 
 * INJECTS MEMORY + CONTEXT INTO EVERY CALL
 * This is what makes Reflex autonomous and self-aware
 */

import { parseArgs } from "node:util";

// Import context builder
import { buildSystemContext, buildPrompt } from "./context.ts";

// Detect default provider: explicit REFLEX_LLM_PROVIDER wins, else local Ollama.
function detectDefaultProvider(): "ollama" | "openai" | "anthropic" {
  const explicit = process.env.REFLEX_LLM_PROVIDER;
  if (explicit === "ollama" || explicit === "openai" || explicit === "anthropic") {
    return explicit;
  }
  // Local first: Ollama is the default, no hosted service required.
  return "ollama";
}

// Configuration
export function getConfig() {
  const provider = detectDefaultProvider();
  
  const configs = {
    openai: {
      endpoint: process.env.REFLEX_LLM_ENDPOINT || process.env.OPENAI_API_BASE || "https://api.openai.com/v1",
      apiKey: process.env.REFLEX_LLM_API_KEY || process.env.OPENAI_API_KEY || "",
      model: process.env.REFLEX_LLM_MODEL || "gpt-4o",
    },
    anthropic: {
      endpoint: process.env.REFLEX_LLM_ENDPOINT || "https://api.anthropic.com/v1",
      apiKey: process.env.REFLEX_LLM_API_KEY || process.env.ANTHROPIC_API_KEY || "",
      model: process.env.REFLEX_LLM_MODEL || "claude-sonnet-4-20250514",
    },
    ollama: {
      endpoint: process.env.REFLEX_LLM_ENDPOINT || process.env.OLLAMA_HOST || "http://localhost:11434",
      apiKey: "",
      model: process.env.REFLEX_LLM_MODEL || "qwen2.5:3b",
    },
  };
  
  const config = configs[provider];
  
  return {
    provider,
    ...config,
    maxTokens: parseInt(process.env.REFLEX_LLM_MAX_TOKENS || "4096", 10),
    temperature: parseFloat(process.env.REFLEX_LLM_TEMPERATURE || "0.2"),
  };
}

export function isConfigured(): boolean {
  const config = getConfig();
  // Ollama runs locally and needs no API key.
  if (config.provider === "ollama") return true;
  return !!config.apiKey;
}

/**
 * Call LLM with FULL CONTEXT INJECTION
 * This is the key function that makes Reflex autonomous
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
  }
): Promise<string> {
  const baseConfig = getConfig();
  const config = options?.model ? { ...baseConfig, model: options.model } : baseConfig;

  if (!isConfigured()) {
    throw new Error(`LLM not configured. Use local Ollama (default) or set REFLEX_LLM_PROVIDER and REFLEX_LLM_API_KEY.`);
  }

  // Build context-aware prompt (unless raw: bounded specialist prompt)
  const prompt = options?.raw ? task : buildPrompt(task, projectPath);
  
  // Add custom context if provided
  const fullPrompt = options?.customContext 
    ? `${prompt}\n\n## Additional Context\n${options.customContext}`
    : prompt;
  
  // Ollama API format
  if (config.provider === "ollama") {
    const response = await fetch(`${config.endpoint}/api/generate`, {
      method: "POST",
      signal: AbortSignal.timeout(120_000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: config.model,
        prompt: fullPrompt,
        stream: false,
        options: {
          temperature: config.temperature,
          num_predict: config.maxTokens,
        },
      }),
    });
    
    if (!response.ok) {
      throw new Error(`Ollama error: ${response.status}`);
    }
    
    const data = (await response.json()) as { response?: string };
    return data.response || "";
  }
  
  // Anthropic Messages API format
  if (config.provider === "anthropic") {
    const response = await fetch(`${config.endpoint}/messages`, {
      method: "POST",
      signal: AbortSignal.timeout(120_000),
      headers: {
        "x-api-key": config.apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: config.model,
        max_tokens: config.maxTokens,
        temperature: config.temperature,
        messages: [{ role: "user", content: fullPrompt }],
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Anthropic API error: ${response.status} ${error}`);
    }

    const data = (await response.json()) as { content?: Array<{ type?: string; text?: string }> };
    return (data.content || [])
      .filter((block: { type?: string; text?: string }) => block.type === "text")
      .map((block: { text?: string }) => block.text ?? "")
      .join("");
  }

  // OpenAI-compatible API format
  const response = await fetch(`${config.endpoint}/chat/completions`, {
    method: "POST",
    signal: AbortSignal.timeout(120_000),
    headers: {
      "authorization": `Bearer ${config.apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: config.model,
      messages: [{ role: "user", content: fullPrompt }],
      max_tokens: config.maxTokens,
      temperature: config.temperature,
    }),
  });
  
  if (!response.ok) {
    const error = await response.text();
    throw new Error(`OpenAI API error: ${response.status} ${error}`);
  }
  
  const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return data.choices?.[0]?.message?.content || "";
}

/**
 * Simple LLM call without full context (for quick tasks).
 * Options: model override per call, raw to skip context injection.
 */
export async function callLLM(
  prompt: string,
  options?: { model?: string; raw?: boolean },
): Promise<string> {
  return callLLMWithContext(prompt, undefined, {
    includeMemory: false,
    includeState: false,
    model: options?.model,
    raw: options?.raw,
  });
}

/**
 * Test connection
 */
export async function testConnection(): Promise<{ success: boolean; message: string; model?: string }> {
  const config = getConfig();
  
  try {
    const response = await callLLM("Reply with exactly: REFLEX_LLM_OK");
    
    if (response.includes("REFLEX_LLM_OK")) {
      return { success: true, message: "OK", model: config.model };
    }
    
    return { success: true, message: response.slice(0, 50), model: config.model };
  } catch (e) {
    return { success: false, message: (e as Error).message };
  }
}

/**
 * Show current context (for debugging)
 */
export function showContext(projectPath?: string): string {
  return buildSystemContext(projectPath);
}

/**
 * Generate a fix proposal for a specific metric improvement
 */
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
Reflex LLM Client v2 - Context-aware LLM calls

Usage:
  bun llm-client.ts [options]

Options:
  --config              Show current configuration
  --test                Test LLM connection
  --prompt <text>       Send prompt with full context
  --context             Show the context that would be injected
  --project <path>      Project path for context
  -h, --help            Show this help

The key feature: EVERY LLM call gets injected with:
- Reflex identity and capabilities
- Current state (cycles, success rate)
- Project context (if provided)
- Recent incidents and learnings
- Known risk patterns
- Past decisions
- Governor safety rules
- What to do autonomously vs needs approval
`);
    process.exit(0);
  }
  
  if (values.config) {
    const config = getConfig();
    console.log("\\n📦 Reflex LLM Configuration:\\n");
    console.log(`Provider:    ${config.provider}`);
    console.log(`Model:       ${config.model}`);
    console.log(`Endpoint:    ${config.endpoint}`);
    console.log(`Configured:  ${isConfigured() ? "✅ Yes" : "❌ No API key"}`);
    console.log(`Max Tokens:  ${config.maxTokens}`);
    console.log(`Temperature: ${config.temperature}`);
    console.log();
    process.exit(0);
  }
  
  if (values.context) {
    console.log("\\n🧠 Context That Gets Injected:\\n");
    console.log(showContext(values.project as string));
    process.exit(0);
  }
  
  if (values.test) {
    console.log("\\n🧪 Testing LLM connection...\\n");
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