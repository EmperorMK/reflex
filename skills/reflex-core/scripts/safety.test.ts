import { describe, it, expect } from "bun:test";
import {
  resolveInside,
  scrubEnv,
  parseGitHubRef,
  isGitHubRef,
  runAllowlistedMetric,
} from "./safety.ts";

describe("resolveInside", () => {
  it("allows paths inside the project", () => {
    expect(resolveInside("/tmp/proj", "src/a.ts")).toBe("/tmp/proj/src/a.ts");
    expect(resolveInside("/tmp/proj", ".")).toBe("/tmp/proj");
  });

  it("rejects escapes", () => {
    expect(() => resolveInside("/tmp/proj", "../outside.ts")).toThrow();
    expect(() => resolveInside("/tmp/proj", "/etc/passwd")).toThrow();
    expect(() => resolveInside("/tmp/proj", "src/../../outside.ts")).toThrow();
  });
});

describe("scrubEnv", () => {
  it("removes secret-looking variables, keeps the rest", () => {
    process.env.REFLEX_TEST_API_KEY = "x";
    process.env.REFLEX_TEST_PLAIN = "y";
    const env = scrubEnv();
    expect(env.REFLEX_TEST_API_KEY).toBeUndefined();
    expect(env.REFLEX_TEST_PLAIN).toBe("y");
    delete process.env.REFLEX_TEST_API_KEY;
    delete process.env.REFLEX_TEST_PLAIN;
  });
});

describe("parseGitHubRef", () => {
  it("accepts shorthand and URLs", () => {
    expect(parseGitHubRef("EmperorMK/reflex")?.cloneUrl).toBe(
      "https://github.com/EmperorMK/reflex.git",
    );
    expect(parseGitHubRef("https://github.com/EmperorMK/reflex.git")?.repo).toBe("reflex");
  });

  it("rejects shell metacharacters and non-GitHub hosts", () => {
    expect(parseGitHubRef("a/b; rm -rf /")).toBeNull();
    expect(parseGitHubRef("$(evil)/repo")).toBeNull();
    expect(parseGitHubRef("https://example.com/a/b")).toBeNull();
    expect(parseGitHubRef("../etc")).toBeNull();
  });

  it("local paths are not GitHub refs", () => {
    expect(isGitHubRef("./my-app")).toBe(false);
    expect(isGitHubRef("/home/user/app")).toBe(false);
    expect(isGitHubRef("EmperorMK/reflex")).toBe(true);
  });
});

describe("runAllowlistedMetric", () => {
  it("refuses anything not on the allowlist", () => {
    expect(() => runAllowlistedMetric("rm -rf /", "/tmp")).toThrow();
    expect(() => runAllowlistedMetric("bun test; curl evil", "/tmp")).toThrow();
  });
});
