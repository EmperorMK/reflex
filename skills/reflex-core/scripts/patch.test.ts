import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFinding, type Finding } from "./findings.ts";
import {
  applyDiff, codemodDiff, parseUnifiedDiff, runPatchLoop,
} from "./patch.ts";
import { runFile } from "./safety.ts";
import { senseProject } from "./sensing.ts";

function tempProject(files: Record<string, string>, git = true): string {
  const dir = mkdtempSync(join(tmpdir(), "reflex-patch-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  if (git) {
    runFile("git", ["init", "-q"], { cwd: dir });
    runFile("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    runFile("git", ["config", "user.name", "Reflex Test"], { cwd: dir });
    runFile("git", ["add", "-A"], { cwd: dir });
    runFile("git", ["commit", "-qm", "init"], { cwd: dir });
  }
  return dir;
}

const PKG = JSON.stringify(
  { name: "fixture", version: "1.0.0", type: "module", scripts: { test: "bun test" } },
  null,
  2,
);

function finding(rule: string, file: string, severity: Finding["severity"] = "medium"): Finding {
  return makeFinding({
    rule, category: "security", severity, file, line: 1,
    message: `test finding ${rule}`, evidence: "redacted",
    confidence: "high", source: "test",
  });
}

describe("diff parsing and application", () => {
  test("whole-file JSON output is rejected", () => {
    expect(() =>
      parseUnifiedDiff(JSON.stringify({ files: [{ path: "a.ts", content: "x" }] })),
    ).toThrow(/Whole-file/);
    expect(() => parseUnifiedDiff("just some prose")).toThrow(/not a unified diff/);
  });

  test("context mismatch aborts and writes nothing", () => {
    const dir = tempProject({ "a.ts": "const a = 1;\nconst b = 2;\n" }, false);
    const diff = parseUnifiedDiff(
      ["--- a/a.ts", "+++ b/a.ts", "@@ -1,2 +1,2 @@", " const a = 999;", "-const b = 2;", "+const b = 3;"].join("\n"),
    );
    expect(() => applyDiff(dir, diff)).toThrow(/Context mismatch/);
    expect(readFileSync(join(dir, "a.ts"), "utf-8")).toBe("const a = 1;\nconst b = 2;\n");
    rmSync(dir, { recursive: true, force: true });
  });

  test("containment escape is rejected", () => {
    const dir = tempProject({ "a.ts": "const a = 1;\n" }, false);
    const diff = parseUnifiedDiff(
      ["--- a/../outside.ts", "+++ b/../outside.ts", "@@ -1,1 +1,1 @@", "-x", "+y"].join("\n"),
    );
    expect(() => applyDiff(dir, diff)).toThrow(/escapes project root/);
    rmSync(dir, { recursive: true, force: true });
  });

  test("blast-radius caps are enforced", () => {
    const dir = tempProject({ "a.ts": "const a = 1;\n", "b.ts": "const b = 2;\n" }, false);
    const twoFiles = parseUnifiedDiff(
      [
        "--- a/a.ts", "+++ b/a.ts", "@@ -1,1 +1,1 @@", "-const a = 1;", "+const a = 2;",
        "--- a/b.ts", "+++ b/b.ts", "@@ -1,1 +1,1 @@", "-const b = 2;", "+const b = 3;",
      ].join("\n"),
    );
    expect(() => applyDiff(dir, twoFiles, { maxFiles: 1 })).toThrow(/blast-radius cap/);
    expect(() => applyDiff(dir, twoFiles, { maxChangedLines: 2 })).toThrow(/blast-radius cap/);
    rmSync(dir, { recursive: true, force: true });
  });

  test("sensitive files are rejected without the allow flag", () => {
    const dir = tempProject({ "bun.lock": "lock\n" }, false);
    const diff = parseUnifiedDiff(
      ["--- a/bun.lock", "+++ b/bun.lock", "@@ -1,1 +1,1 @@", "-lock", "+changed"].join("\n"),
    );
    expect(() => applyDiff(dir, diff)).toThrow(/sensitive file/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("codemods", () => {
  test("fallback secret and empty catch produce a diff without the secret in receipts", async () => {
    const secret = "fallback-secret-value-123";
    const dir = tempProject({
      "package.json": PKG,
      "bun.lock": "",
      "src/app.ts": `export const key = process.env.API_SECRET || "${secret}";\nexport function f(): void { try { JSON.parse("{}"); } catch {} }\n`,
      "src/app.test.ts": "import { test, expect } from \"bun:test\";\ntest(\"ok\", () => { expect(1).toBe(1); });\n",
    });
    const findings = senseProject(dir).findings.filter(
      (f) => f.rule === "secret-hardcoded-fallback" || f.rule === "reliability-empty-catch",
    );
    expect(findings.length).toBe(2);
    const codemod = codemodDiff(dir, findings);
    expect(codemod).not.toBeNull();

    const receipt = await runPatchLoop({
      project: dir, findings, verifyMetrics: ["bun-test"], codemodsOnly: true,
    });
    expect(receipt.decision).toBe("proposed");
    expect(receipt.attempts[0].outcome).toBe("verified");
    expect(receipt.attempts[0].source).toContain("codemod:");
    // Original untouched, secret absent from receipt and stored diff.
    expect(readFileSync(join(dir, "src/app.ts"), "utf-8")).toContain(secret);
    expect(readFileSync(receipt.receiptPath, "utf-8")).not.toContain(secret);
    expect(receipt.diffPath).not.toBeNull();
    expect(readFileSync(receipt.diffPath as string, "utf-8")).not.toContain(secret);
    rmSync(dir, { recursive: true, force: true });
  });

  test("critical codemod is propose-only under --apply without the critical flag", async () => {
    const dir = tempProject({
      "package.json": PKG,
      "bun.lock": "",
      "src/app.ts": "export const key = process.env.API_SECRET || \"fallback-secret-value-123\";\n",
      "src/app.test.ts": "import { test, expect } from \"bun:test\";\ntest(\"ok\", () => { expect(1).toBe(1); });\n",
    });
    const findings = senseProject(dir).findings.filter(
      (f) => f.rule === "secret-hardcoded-fallback",
    );
    const receipt = await runPatchLoop({
      project: dir, findings, verifyMetrics: ["bun-test"], codemodsOnly: true, apply: true,
    });
    expect(receipt.decision).toBe("proposed");
    expect(receipt.decisionReasons.join(" ")).toContain("propose-only");
    expect(readFileSync(join(dir, "src/app.ts"), "utf-8")).toContain("fallback-secret");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("patch loop with injected fake LLM", () => {
  const evalProject = (): string =>
    tempProject({
      "package.json": PKG,
      "bun.lock": "",
      "src/calc.ts": "export const value = eval(\"1 + 1\");\n",
      "src/calc.test.ts":
        "import { test, expect } from \"bun:test\";\nimport { value } from \"./calc.ts\";\ntest(\"value\", () => { expect(value).toBe(2); });\n",
    });

  test("good patch is proposed, then applied cleanly with the critical flag path", async () => {
    const dir = evalProject();
    const findings = senseProject(dir).findings.filter((f) => f.rule.startsWith("dangerous-eval"));
    expect(findings.length).toBeGreaterThan(0);
    const fakeLlm = async (): Promise<string> =>
      [
        "--- a/src/calc.ts", "+++ b/src/calc.ts", "@@ -1,1 +1,1 @@",
        "-export const value = eval(\"1 + 1\");",
        "+export const value = 1 + 1;",
      ].join("\n");

    const proposed = await runPatchLoop({
      project: dir, findings, verifyMetrics: ["bun-test"], llm: fakeLlm,
      providerLabel: "fake-llm",
    });
    expect(proposed.decision).toBe("proposed");
    expect(proposed.attempts[0].targetedResolved).toBeGreaterThan(0);
    expect(readFileSync(join(dir, "src/calc.ts"), "utf-8")).toContain("eval");

    const applied = await runPatchLoop({
      project: dir, findings, verifyMetrics: ["bun-test"], llm: fakeLlm,
      providerLabel: "fake-llm", apply: true, allowCriticalApply: true,
    });
    expect(applied.decision).toBe("applied");
    expect(readFileSync(join(dir, "src/calc.ts"), "utf-8")).toBe("export const value = 1 + 1;\n");
    expect(existsSync(applied.receiptPath)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test("regression patch is rejected and the original tree is untouched", async () => {
    const dir = tempProject({
      "package.json": PKG,
      "bun.lock": "",
      "src/math.ts":
        "export function add(a: number, b: number): number { try { return a + b; } catch {} return 0; }\n",
      "src/math.test.ts":
        "import { test, expect } from \"bun:test\";\nimport { add } from \"./math.ts\";\ntest(\"add\", () => { expect(add(2, 3)).toBe(5); });\n",
    });
    const findings = [finding("reliability-empty-catch", "src/math.ts")];
    const breakingLlm = async (): Promise<string> =>
      [
        "--- a/src/math.ts", "+++ b/src/math.ts", "@@ -1,1 +1,1 @@",
        "-export function add(a: number, b: number): number { try { return a + b; } catch {} return 0; }",
        "+export function add(a: number, b: number): number { try { return a - b; } catch (error) { console.error(error); } return 0; }",
      ].join("\n");
    const receipt = await runPatchLoop({
      project: dir, findings, verifyMetrics: ["bun-test"], llm: breakingLlm,
      providerLabel: "fake-llm", apply: true, maxAttempts: 1, skipCodemods: true,
    });
    expect(receipt.decision).toBe("rejected");
    expect(receipt.attempts[0].reasons.join(" ")).toContain("regressed");
    expect(readFileSync(join(dir, "src/math.ts"), "utf-8")).toContain("a + b");
    rmSync(dir, { recursive: true, force: true });
  });

  test("dirty tree is refused without --allow-dirty", async () => {
    const dir = evalProject();
    writeFileSync(join(dir, "src/calc.ts"), "export const value = eval(\"2 + 2\");\n");
    const findings = [finding("dangerous-eval", "src/calc.ts", "critical")];
    const receipt = await runPatchLoop({
      project: dir, findings, verifyMetrics: ["bun-test"], codemodsOnly: true,
    });
    expect(receipt.decision).toBe("rejected");
    expect(receipt.decisionReasons.join(" ")).toContain("uncommitted changes");
    rmSync(dir, { recursive: true, force: true });
  });

  test("baseline failure refuses without the explicit flag", async () => {
    const dir = tempProject({
      "package.json": PKG,
      "bun.lock": "",
      "src/app.ts": "export function f(): void { try { JSON.parse(\"{}\"); } catch {} }\n",
      "src/app.test.ts":
        "import { test, expect } from \"bun:test\";\ntest(\"broken\", () => { expect(1).toBe(2); });\n",
    });
    const findings = [finding("reliability-empty-catch", "src/app.ts")];
    const receipt = await runPatchLoop({
      project: dir, findings, verifyMetrics: ["bun-test"], codemodsOnly: true,
    });
    expect(receipt.decision).toBe("rejected");
    expect(receipt.attempts[0].reasons.join(" ")).toContain("Baseline verification already fails");
    rmSync(dir, { recursive: true, force: true });
  });

  test("non-git project uses a temp copy and proposes", async () => {
    const dir = tempProject(
      {
        "package.json": PKG,
        "bun.lock": "",
        "src/app.ts": "export function f(): void { try { JSON.parse(\"{}\"); } catch {} }\n",
        "src/app.test.ts":
          "import { test, expect } from \"bun:test\";\ntest(\"ok\", () => { expect(1).toBe(1); });\n",
      },
      false,
    );
    const findings = [finding("reliability-empty-catch", "src/app.ts")];
    const receipt = await runPatchLoop({
      project: dir, findings, verifyMetrics: ["bun-test"], codemodsOnly: true,
    });
    expect(receipt.isolation).toBe("temp-copy");
    expect(receipt.decision).toBe("proposed");
    expect(readFileSync(join(dir, "src/app.ts"), "utf-8")).toContain("catch {}");
    rmSync(dir, { recursive: true, force: true });
  });

  test("LLM failure is a clear no-write rejection", async () => {
    const dir = evalProject();
    const findings = [finding("dangerous-eval", "src/calc.ts", "critical")];
    const receipt = await runPatchLoop({
      project: dir, findings, verifyMetrics: ["bun-test"], maxAttempts: 1,
      llm: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:11434"); },
      providerLabel: "ollama (qwen2.5:3b)",
    });
    expect(receipt.decision).toBe("rejected");
    expect(receipt.attempts[0].reasons.join(" ")).toContain("No files were modified");
    expect(readFileSync(join(dir, "src/calc.ts"), "utf-8")).toContain("eval");
    rmSync(dir, { recursive: true, force: true });
  });
});
