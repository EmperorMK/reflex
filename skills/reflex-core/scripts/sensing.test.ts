import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeScore, exitCodeForFindings } from "./findings.ts";
import { dependencyFindings, parseTscDiagnostics, scanText, senseProject } from "./sensing.ts";
import { prescribeFromFindings } from "../../reflex-prescribe/scripts/prescribe.ts";

function tempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "reflex-sensing-"));
  for (const [rel, content] of Object.entries(files)) {
    const path = join(dir, rel);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content);
  }
  return dir;
}

describe("secrets detector", () => {
  test("flags a planted token and redacts evidence to 4 chars", () => {
    const secret = "ghp_" + "A".repeat(36);
    const findings = scanText("src/config.ts", `const token = "${secret}";\n`);
    const hit = findings.find((f) => f.rule === "secret-github-token");
    expect(hit).toBeDefined();
    expect(hit?.severity).toBe("critical");
    expect(hit?.evidence).not.toContain(secret);
    expect(hit?.evidence).toContain("ghp_...");
  });

  test("flags hardcoded fallback secrets", () => {
    const findings = scanText(
      "src/auth.ts",
      'const secret = process.env.WEBHOOK_SECRET || "fallback-value-123";\n',
    );
    const hit = findings.find((f) => f.rule === "secret-hardcoded-fallback");
    expect(hit?.severity).toBe("critical");
    expect(hit?.evidence).not.toContain("fallback-value-123");
  });

  test("does not flag env lookups or placeholders", () => {
    const findings = scanText(
      "src/auth.ts",
      [
        "const a = process.env.API_KEY;",
        'const api_key = "your-api-key-here";',
        'const password = "<redacted>";',
      ].join("\n"),
    );
    expect(findings.filter((f) => f.category === "security")).toHaveLength(0);
  });

  test("downgrades secrets in test files", () => {
    const secret = "AKIA" + "B".repeat(16);
    const inSource = scanText("src/a.ts", `const k = "${secret}";`);
    const inTest = scanText("src/a.test.ts", `const k = "${secret}";`);
    expect(inSource[0].severity).toBe("critical");
    expect(inTest[0].severity).toBe("medium");
  });
});

describe("dangerous patterns detector", () => {
  test("flags eval, shell execution, and SQL interpolation", () => {
    const findings = scanText(
      "src/run.ts",
      [
        "eval(userInput);",
        "spawn(cmd, args, { shell: true });",
        "exec(`ls ${dir}`);",
        "db.query(`SELECT * FROM users WHERE id = ${id}`);",
        "el.innerHTML = userHtml;",
        "const agent = new https.Agent({ rejectUnauthorized: false });",
      ].join("\n"),
    );
    const rules = findings.map((f) => f.rule);
    expect(rules).toContain("dangerous-eval");
    expect(rules).toContain("dangerous-shell-true");
    expect(rules).toContain("dangerous-exec-interpolation");
    expect(rules).toContain("dangerous-sql-concatenation");
    expect(rules).toContain("dangerous-innerhtml");
    expect(rules).toContain("dangerous-tls-verification-disabled");
  });

  test("clean file yields no findings", () => {
    const findings = scanText(
      "src/clean.ts",
      [
        "export function add(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "export const label = `sum: ${add(1, 2)}`;",
      ].join("\n"),
    );
    expect(findings).toHaveLength(0);
  });

  test("argument-array spawn without a shell is not flagged", () => {
    const findings = scanText(
      "src/run.ts",
      'spawnSync("git", ["clone", "--", url, dir], { shell: false });',
    );
    expect(findings.filter((f) => f.category === "security")).toHaveLength(0);
  });
});

describe("scoring and exit codes", () => {
  test("score formula: weights with per-category cap", () => {
    const findings = scanText("src/a.ts", "eval(x);\neval(y);\n");
    // Two critical security findings: 25 + 25 = 50, capped at 40.
    expect(computeScore(findings, ["security"])).toBe(60);
    expect(computeScore([], ["security"])).toBe(100);
    expect(computeScore(findings, [])).toBeNull();
  });

  test("exit code is 1 only for critical or high", () => {
    expect(exitCodeForFindings(scanText("src/a.ts", "eval(x);"))).toBe(1);
    expect(exitCodeForFindings(scanText("src/a.ts", "// TODO: later"))).toBe(0);
    expect(exitCodeForFindings([])).toBe(0);
  });
});

describe("senseProject", () => {
  test("deterministic: same project, byte-identical findings and score", () => {
    const dir = tempProject({
      "package.json": JSON.stringify({ name: "fixture", dependencies: { left: "latest" } }),
      "src/index.ts": "eval(input);\n// TODO: remove\n",
      "src/util.ts": "export const x = 1;\n",
    });
    try {
      const first = senseProject(dir, { runTypecheck: false });
      const second = senseProject(dir, { runTypecheck: false });
      expect(JSON.stringify(first.findings)).toBe(JSON.stringify(second.findings));
      expect(first.score).toBe(second.score);
      expect(first.findings.some((f) => f.rule === "dangerous-eval")).toBe(true);
      expect(first.findings.some((f) => f.rule === "dependencies-unpinned-range")).toBe(true);
      expect(first.findings.some((f) => f.rule === "dependencies-missing-lockfile")).toBe(true);
      expect(first.unmeasured.some((u) => u.detector === "cve-database")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("clean project has no critical or high findings", () => {
    const dir = tempProject({
      "package.json": JSON.stringify({ name: "clean", dependencies: { left: "^1.0.0" } }),
      "bun.lock": "",
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true } }),
      "src/math.ts": "export function add(a: number, b: number): number { return a + b; }\n",
      "src/math.test.ts": 'import { test, expect } from "bun:test";\ntest("add", () => { expect(1 + 1).toBe(2); });\n',
    });
    try {
      const result = senseProject(dir, { runTypecheck: false });
      expect(result.findings.filter((f) => f.severity === "critical" || f.severity === "high")).toHaveLength(0);
      expect(exitCodeForFindings(result.findings)).toBe(0);
      expect(result.measured).toContain("security");
      expect(result.measured).toContain("dependencies");
      expect(result.measured).toContain("tests");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("respects caps and skips node_modules", () => {
    const dir = tempProject({
      "src/a.ts": "eval(x);\n",
      "node_modules/pkg/index.js": "eval(y);\n",
      "dist/bundle.js": "eval(z);\n",
    });
    try {
      const result = senseProject(dir, { runTypecheck: false });
      const evals = result.findings.filter((f) => f.rule === "dangerous-eval");
      expect(evals).toHaveLength(1);
      expect(evals[0].file).toBe("src/a.ts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("dependency and typescript parsing", () => {
  test("flags install scripts and remote URLs offline", () => {
    const dir = tempProject({
      "package.json": JSON.stringify({
        name: "fixture",
        dependencies: { remote: "https://example.com/pkg.tgz" },
        scripts: { postinstall: "node setup.js" },
      }),
      "package-lock.json": "{}",
    });
    try {
      const { findings, measured } = dependencyFindings(dir);
      expect(measured).toBe(true);
      expect(findings.map((f) => f.rule)).toContain("dependencies-remote-url");
      expect(findings.map((f) => f.rule)).toContain("dependencies-install-script");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parses tsc diagnostics into correctness findings", () => {
    const dir = tempProject({ "src/a.ts": "const x: number = 'no';\n" });
    try {
      const output = "src/a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.";
      const findings = parseTscDiagnostics(output, dir);
      expect(findings).toHaveLength(1);
      expect(findings[0].category).toBe("correctness");
      expect(findings[0].severity).toBe("high");
      expect(findings[0].file).toBe("src/a.ts");
      expect(findings[0].line).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("prescribe from findings", () => {
  test("targets real files from top findings, grants no approval", () => {
    const findings = scanText("src/run.ts", "eval(userInput);\n");
    const prescription = prescribeFromFindings(findings);
    expect(prescription).not.toBeNull();
    expect(prescription?.targetFiles).toEqual(["src/run.ts"]);
    expect(prescription?.autoApprove).toBe(false);
    expect(prescription?.metric).toBe("security");
    expect(prescription?.findings[0].rule).toBe("dangerous-eval");
  });

  test("no actionable findings means no prescription", () => {
    expect(prescribeFromFindings([])).toBeNull();
    expect(prescribeFromFindings(scanText("src/a.ts", "// TODO: later"))).toBeNull();
  });
});
