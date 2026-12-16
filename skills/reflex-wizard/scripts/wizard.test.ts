import { describe, it, expect } from "bun:test";
import { generateConfig } from "./wizard.ts";

// Rewritten in Phase 0: importing wizard used to run it interactively,
// and the old tests used undefined vi mocks. generateConfig now emits
// the one typed config format (reflex.config.ts shape).
describe("generateConfig", () => {
  const base = {
    name: "test-app",
    type: "web",
    language: "typescript",
    llmProvider: "ollama",
    autoFix: true,
    notifications: {},
  };

  it("emits local ollama provider by default shape", () => {
    const config = generateConfig(base);
    expect(config).toContain("provider: \"ollama\"");
    expect(config).toContain("test-app");
    expect(config).toContain("requireExplicitApproval: true");
    expect(config).toContain("maxFilesPerCycle: 5");
  });

  it("keeps an explicit cloud provider", () => {
    const config = generateConfig({ ...base, llmProvider: "anthropic" });
    expect(config).toContain("provider: \"anthropic\"");
  });

  it("falls back to ollama for an unknown provider", () => {
    const config = generateConfig({ ...base, llmProvider: "hosted-thing" });
    expect(config).toContain("provider: \"ollama\"");
    expect(config).not.toContain("hosted-thing");
  });

  it("never embeds a secret", () => {
    const config = generateConfig(base);
    expect(config.toLowerCase()).not.toContain("api_key");
    expect(config.toLowerCase()).not.toContain("apikey");
  });
});
