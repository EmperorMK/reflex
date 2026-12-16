import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { generateConfig, runSetup, type SetupIo } from "./wizard.ts";
import { readUserProviderChoice, resolveProvider } from "../../reflex-core/scripts/provider.ts";

let dir: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "reflex-setup-"));
  env = { REFLEX_USER_CONFIG: path.join(dir, "config.json") };
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function scriptedIo(answers: Array<string | null>) {
  const printed: string[] = [];
  const prompts: string[] = [];
  const queue = [...answers];
  const io: SetupIo = {
    ask: async (prompt) => {
      prompts.push(prompt);
      return queue.length ? (queue.shift() as string | null) : null;
    },
    print: (line) => printed.push(line),
  };
  return { io, printed, prompts };
}

describe("generateConfig", () => {
  const base = {
    name: "test-app",
    type: "web",
    language: "typescript",
    llmProvider: "ollama",
    autoFix: true,
    notifications: {},
  };

  it("emits an explicitly chosen provider", () => {
    const config = generateConfig(base);
    expect(config).toContain('provider: "ollama"');
    expect(config).toContain("test-app");
    expect(config).toContain("requireExplicitApproval: true");
  });

  it("keeps an explicit cloud provider", () => {
    expect(generateConfig({ ...base, llmProvider: "anthropic" })).toContain(
      'provider: "anthropic"',
    );
  });

  it("emits no provider for unknown or absent choice, never a substitute", () => {
    const config = generateConfig({ ...base, llmProvider: "hosted-thing" });
    expect(config).not.toContain("hosted-thing");
    expect(config).not.toContain('provider: "ollama"');
    expect(config).toContain("reflex setup");
  });

  it("never embeds a secret", () => {
    const config = generateConfig(base);
    expect(config.toLowerCase()).not.toContain("api_key");
    expect(config.toLowerCase()).not.toContain("apikey");
  });
});

describe("interactive setup", () => {
  it("renders all five options, empty answer re-prompts and does not choose", async () => {
    const { io, printed } = scriptedIo(["", "bogus", "5"]);
    const code = await runSetup({ argv: [], io, env });
    expect(code).toBe(0);
    const out = printed.join("\n");
    for (const name of ["Ollama", "OpenAI", "Anthropic", "OpenAI-compatible", "None for now"]) {
      expect(out).toContain(name);
    }
    expect(out).toContain("No default is preselected");
    expect(readUserProviderChoice(env)).toEqual({ provider: "none" });
  });

  it("model and endpoint prompts label the suggestion and accept edits", async () => {
    const { io, prompts } = scriptedIo(["2", "gpt-custom", "", "n"]);
    const code = await runSetup({
      argv: [],
      io,
      env: { ...env, OPENAI_API_KEY: "sk-fixture" },
    });
    expect(code).toBe(0);
    expect(prompts.join("\n")).toContain("suggestion: gpt-4o");
    expect(readUserProviderChoice(env)).toEqual({
      provider: "openai",
      model: "gpt-custom",
      endpoint: "https://api.openai.com/v1",
    });
    const written = fs.readFileSync(env.REFLEX_USER_CONFIG as string, "utf8");
    expect(written).not.toContain("sk-fixture");
  });

  it("EOF aborts without writing", async () => {
    const { io } = scriptedIo([null]);
    expect(await runSetup({ argv: [], io, env })).toBe(2);
    expect(fs.existsSync(env.REFLEX_USER_CONFIG as string)).toBe(false);
  });
});

describe("non-interactive setup", () => {
  it("--provider persists with suggested model and endpoint", async () => {
    const { io } = scriptedIo([]);
    expect(await runSetup({ argv: ["--provider", "ollama", "--yes"], io, env })).toBe(0);
    expect(readUserProviderChoice(env)?.provider).toBe("ollama");
    expect(resolveProvider(env).configured).toBe(true);
  });

  it("--provider never prompts, even with interactive io attached", async () => {
    const { io, prompts } = scriptedIo([]);
    expect(
      await runSetup({ argv: ["--provider", "openai-compatible"], io, env }),
    ).toBe(0);
    expect(prompts).toEqual([]);
  });

  it("--provider none records the deliberate no-LLM choice", async () => {
    const { io } = scriptedIo([]);
    expect(await runSetup({ argv: ["--provider", "none"], io, env })).toBe(0);
    const resolved = resolveProvider(env);
    expect(resolved.provider).toBeNull();
    expect(resolved.explicitlyNone).toBe(true);
  });

  it("invalid provider exits 2 listing valid options", async () => {
    const { io, printed } = scriptedIo([]);
    expect(await runSetup({ argv: ["--provider", "hosted"], io, env })).toBe(2);
    expect(printed.join("\n")).toContain("openai-compatible");
    expect(fs.existsSync(env.REFLEX_USER_CONFIG as string)).toBe(false);
  });

  it("--quick without --provider exits 2 and chooses nothing", async () => {
    const { io, printed } = scriptedIo([]);
    expect(await runSetup({ argv: ["--quick"], io, env })).toBe(2);
    expect(printed.join("\n")).toContain("--provider");
    expect(fs.existsSync(env.REFLEX_USER_CONFIG as string)).toBe(false);
  });

  it("--show attributes the source and never prints key values", async () => {
    const { io, printed } = scriptedIo([]);
    await runSetup({ argv: ["--provider", "openai"], io, env });
    const shown = scriptedIo([]);
    const code = await runSetup({
      argv: ["--show"],
      io: shown.io,
      env: { ...env, OPENAI_API_KEY: "sk-fixture-secret" },
    });
    expect(code).toBe(0);
    const out = shown.printed.join("\n");
    expect(out).toContain("provider:   openai");
    expect(out).toContain("source:     user-config");
    expect(out).not.toContain("sk-fixture-secret");
  });

  it("--show reports unset when nothing is chosen", async () => {
    const { io, printed } = scriptedIo([]);
    expect(await runSetup({ argv: ["--show"], io, env })).toBe(0);
    const out = printed.join("\n");
    expect(out).toContain("not configured");
    expect(out).toContain("source:     unset");
    expect(out).toContain("reflex setup");
  });
});
