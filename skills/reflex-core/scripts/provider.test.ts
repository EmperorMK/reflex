import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  parseProviderChoice,
  readUserProviderChoice,
  renderProviderOptions,
  resolveProvider,
  writeUserProviderChoice,
} from "./provider.ts";
import { callLLM, getConfig, isConfigured } from "./llm-client.ts";

let dir: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "reflex-provider-"));
  env = { REFLEX_USER_CONFIG: path.join(dir, "config.json") };
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("no forced default", () => {
  it("unset means no provider, not Ollama", () => {
    const resolved = resolveProvider(env);
    expect(resolved.provider).toBeNull();
    expect(resolved.configured).toBe(false);
    expect(resolved.source).toBe("unset");
    expect(resolved.unconfiguredReason).toContain("reflex setup");
    expect(getConfig(env).provider).toBeNull();
    expect(isConfigured(env)).toBe(false);
  });

  it("callLLM error names reflex setup and env vars", async () => {
    await expect(callLLM("hi", { raw: true, env })).rejects.toThrow("reflex setup");
    await expect(callLLM("hi", { raw: true, env })).rejects.toThrow("REFLEX_LLM_PROVIDER");
  });

  it("unknown env provider is an error, not a guess", () => {
    const resolved = resolveProvider({ ...env, REFLEX_LLM_PROVIDER: "hosted-thing" });
    expect(resolved.provider).toBeNull();
    expect(resolved.unconfiguredReason).toContain("not a known provider");
  });

  it("explicit none is recorded and unconfigured", () => {
    writeUserProviderChoice({ provider: "none" }, env);
    const resolved = resolveProvider(env);
    expect(resolved.provider).toBeNull();
    expect(resolved.explicitlyNone).toBe(true);
    expect(resolved.source).toBe("user-config");
  });
});

describe("precedence env > user config > install config > unset", () => {
  it("install choice applies only when nothing else does", () => {
    const install = { provider: "ollama" as const, model: "m1" };
    expect(resolveProvider(env, install).source).toBe("install-config");
    writeUserProviderChoice({ provider: "anthropic", model: "m2" }, env);
    const user = resolveProvider(env, install);
    expect(user.provider).toBe("anthropic");
    expect(user.source).toBe("user-config");
    const fromEnv = resolveProvider(
      { ...env, REFLEX_LLM_PROVIDER: "openai", OPENAI_API_KEY: "k" },
      install,
    );
    expect(fromEnv.provider).toBe("openai");
    expect(fromEnv.source).toBe("env");
  });

  it("each provider choice persists and reads back", () => {
    for (const provider of ["ollama", "openai", "anthropic", "openai-compatible"] as const) {
      writeUserProviderChoice(
        { provider, model: "some-model", endpoint: "http://example.test/v1" },
        env,
      );
      expect(readUserProviderChoice(env)).toEqual({
        provider,
        model: "some-model",
        endpoint: "http://example.test/v1",
      });
      expect(resolveProvider(env).provider).toBe(provider);
    }
  });

  it("key providers need a key from env; ollama and compatible do not", () => {
    expect(resolveProvider({ ...env, REFLEX_LLM_PROVIDER: "openai" }).configured).toBe(false);
    expect(
      resolveProvider({ ...env, REFLEX_LLM_PROVIDER: "openai", OPENAI_API_KEY: "k" })
        .configured,
    ).toBe(true);
    expect(resolveProvider({ ...env, REFLEX_LLM_PROVIDER: "anthropic" }).configured).toBe(false);
    expect(resolveProvider({ ...env, REFLEX_LLM_PROVIDER: "ollama" }).configured).toBe(true);
    expect(
      resolveProvider({ ...env, REFLEX_LLM_PROVIDER: "openai-compatible" }).configured,
    ).toBe(true);
  });

  it("never writes a key to the user config file", () => {
    const secret = "sk-fixture-secret-value";
    writeUserProviderChoice(
      { provider: "openai", model: "gpt-4o", endpoint: "https://api.openai.com/v1" },
      { ...env, OPENAI_API_KEY: secret },
    );
    const written = fs.readFileSync(env.REFLEX_USER_CONFIG as string, "utf8");
    expect(written).not.toContain(secret);
    expect(written.toLowerCase()).not.toContain("key");
  });
});

describe("setup rendering", () => {
  it("renders all five options with no preselected default", () => {
    const rendered = renderProviderOptions();
    for (const name of ["Ollama", "OpenAI", "Anthropic", "OpenAI-compatible", "None for now"]) {
      expect(rendered).toContain(name);
    }
    expect(rendered).toContain("no default");
    expect(rendered.toLowerCase()).not.toContain("[default");
  });

  it("empty answer does not choose", () => {
    expect(parseProviderChoice("")).toBeNull();
    expect(parseProviderChoice("   ")).toBeNull();
    expect(parseProviderChoice("1")).toBe("ollama");
    expect(parseProviderChoice("5")).toBe("none");
    expect(parseProviderChoice("anthropic")).toBe("anthropic");
    expect(parseProviderChoice("bogus")).toBeNull();
  });
});

describe("mock fetch provider shapes", () => {
  function mockFetch(handler: (url: string, init: RequestInit) => Response) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return handler(url, init);
    }) as unknown as typeof fetch;
    return { calls, fetchFn };
  }
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("ollama posts to /api/generate with no key", async () => {
    const { calls, fetchFn } = mockFetch(() => json({ response: "ok" }));
    const out = await callLLM("hi", {
      raw: true,
      fetchFn,
      env: { ...env, REFLEX_LLM_PROVIDER: "ollama" },
    });
    expect(out).toBe("ok");
    expect(calls[0].url).toBe("http://localhost:11434/api/generate");
    const body = JSON.parse(calls[0].init.body as string);
    expect(body.model).toBe("qwen2.5:3b");
    expect(body.prompt).toBe("hi");
  });

  it("openai posts chat completions with Bearer key and max_completion_tokens", async () => {
    const { calls, fetchFn } = mockFetch(() =>
      json({ choices: [{ message: { content: "ok" } }] }),
    );
    await callLLM("hi", {
      raw: true,
      fetchFn,
      env: { ...env, REFLEX_LLM_PROVIDER: "openai", OPENAI_API_KEY: "sk-test" },
    });
    expect(calls[0].url).toBe("https://api.openai.com/v1/chat/completions");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sk-test");
    const body = JSON.parse(calls[0].init.body as string);
    expect(body.max_completion_tokens).toBe(4096);
    expect(body.max_tokens).toBeUndefined();
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  it("falls back to max_tokens on a 400 naming the field", async () => {
    let count = 0;
    const { calls, fetchFn } = mockFetch(() => {
      count++;
      return count === 1
        ? new Response("Unsupported parameter: max_completion_tokens, use max_tokens", {
            status: 400,
          })
        : json({ choices: [{ message: { content: "ok" } }] });
    });
    const out = await callLLM("hi", {
      raw: true,
      fetchFn,
      env: { ...env, REFLEX_LLM_PROVIDER: "openai-compatible", REFLEX_LLM_ENDPOINT: "http://localhost:1234/v1" },
    });
    expect(out).toBe("ok");
    expect(calls.length).toBe(2);
    expect(JSON.parse(calls[1].init.body as string).max_tokens).toBe(4096);
    // No key configured for the compatible endpoint: no auth header.
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
  });

  it("retries with temperature 1 on a 400 naming temperature", async () => {
    let count = 0;
    const { calls, fetchFn } = mockFetch(() => {
      count++;
      return count === 1
        ? new Response(
            JSON.stringify({
              error: {
                message: "Unsupported value: 'temperature' must be 1.",
                type: "invalid_request_error",
                code: "unsupported_value",
                param: "temperature",
              },
            }),
            { status: 400 },
          )
        : json({ choices: [{ message: { content: "ok" } }] });
    });
    const out = await callLLM("hi", {
      raw: true,
      fetchFn,
      env: { ...env, REFLEX_LLM_PROVIDER: "openai-compatible", REFLEX_LLM_ENDPOINT: "http://localhost:1234/v1" },
    });
    expect(out).toBe("ok");
    expect(calls.length).toBe(2);
    const retry = JSON.parse(calls[1].init.body as string);
    expect(retry.temperature).toBe(1);
    expect(retry.max_completion_tokens).toBe(4096);
    expect(retry.max_tokens).toBeUndefined();
  });

  it("anthropic posts Messages shape with x-api-key", async () => {
    const { calls, fetchFn } = mockFetch(() =>
      json({ content: [{ type: "text", text: "ok" }] }),
    );
    const out = await callLLM("hi", {
      raw: true,
      fetchFn,
      env: { ...env, REFLEX_LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant-test" },
    });
    expect(out).toBe("ok");
    expect(calls[0].url).toBe("https://api.anthropic.com/v1/messages");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("sk-ant-test");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    const body = JSON.parse(calls[0].init.body as string);
    expect(body.max_tokens).toBe(4096);
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  it("error excerpt is bounded and never leaks the key", async () => {
    const { fetchFn } = mockFetch(
      () => new Response(`bad key sk-test ${"x".repeat(2000)}`, { status: 401 }),
    );
    await expect(
      callLLM("hi", {
        raw: true,
        fetchFn,
        env: { ...env, REFLEX_LLM_PROVIDER: "openai", OPENAI_API_KEY: "sk-test" },
      }),
    ).rejects.toThrow(/401/);
    try {
      await callLLM("hi", {
        raw: true,
        fetchFn,
        env: { ...env, REFLEX_LLM_PROVIDER: "openai", OPENAI_API_KEY: "sk-test" },
      });
    } catch (e) {
      expect((e as Error).message).not.toContain("sk-test");
      expect((e as Error).message.length).toBeLessThan(700);
    }
  });

  it("per-call model override is preserved", async () => {
    const { calls, fetchFn } = mockFetch(() => json({ response: "ok" }));
    await callLLM("hi", {
      raw: true,
      model: "tier-model",
      fetchFn,
      env: { ...env, REFLEX_LLM_PROVIDER: "ollama" },
    });
    expect(JSON.parse(calls[0].init.body as string).model).toBe("tier-model");
  });
});
