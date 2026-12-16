import { describe, expect, test } from "bun:test";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync,
  statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { makeFinding, type Category, type Finding, type Severity } from "./findings.ts";
import type { ReviewProposal } from "./patch.ts";
import { runFile } from "./safety.ts";
import { senseProject } from "./sensing.ts";
import {
  SwarmGovernor,
  detectProposalConflicts,
  planSwarm,
  resolveSwarmConfig,
  reviewProposal,
  runSwarm,
  swarmExitCode,
} from "./swarm.ts";

function tempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "reflex-swarm-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  runFile("git", ["init", "-q"], { cwd: dir });
  runFile("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  runFile("git", ["config", "user.name", "Reflex Test"], { cwd: dir });
  runFile("git", ["add", "-A"], { cwd: dir });
  runFile("git", ["commit", "-qm", "init"], { cwd: dir });
  return dir;
}

function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (current: string): void => {
    for (const entry of readdirSync(current)) {
      if (entry === ".git" || entry === ".reflex") continue;
      const abs = join(current, entry);
      if (statSync(abs).isDirectory()) walk(abs);
      else out.set(relative(dir, abs), readFileSync(abs, "utf-8"));
    }
  };
  walk(dir);
  return out;
}

function finding(
  rule: string,
  category: Category,
  file: string,
  severity: Severity = "medium",
  line = 1,
): Finding {
  return makeFinding({
    rule, category, severity, file, line,
    message: `test finding ${rule}`, evidence: "redacted",
    confidence: "high", source: "test",
  });
}

describe("findings bus", () => {
  test("routing and ranking are deterministic, dedupe overlaps, floor filters", () => {
    const findings = [
      finding("marker-todo", "maintainability", "src/a.ts", "info", 3),
      finding("reliability-empty-catch", "reliability", "src/a.ts", "medium", 5),
      finding("secret-hardcoded-fallback", "security", "src/a.ts", "critical", 1),
      // Overlaps the fallback secret: same file, line, rule family.
      finding("secret-hardcoded-assignment", "security", "src/a.ts", "high", 1),
      finding("dangerous-eval", "security", "src/b.ts", "critical", 2),
    ];
    const config = resolveSwarmConfig({}, {});
    const first = planSwarm(findings, config);
    const second = planSwarm([...findings].reverse(), config);
    expect(JSON.stringify(first.assignments.map((a) => [a.role.id, a.findings.map((f) => f.id)])))
      .toBe(JSON.stringify(second.assignments.map((a) => [a.role.id, a.findings.map((f) => f.id)])));
    // Security ranks first (critical), reliability second, info dropped.
    expect(first.assignments.map((a) => a.role.id)).toEqual(["security", "reliability"]);
    expect(first.duplicates.length).toBe(1);
    expect(first.duplicates[0].reason).toContain("same rule family");
    expect(first.dropped.some((d) => d.reason.includes("severity floor"))).toBe(true);
    // Same-file conflict between security and reliability is recorded.
    expect(first.conflicts).toEqual([
      { roles: ["security", "reliability"], files: ["src/a.ts"] },
    ]);
    // Category filter disables other roles with reasons.
    const onlySecurity = planSwarm(findings, resolveSwarmConfig({ categories: ["security"] }, {}));
    expect(onlySecurity.assignments.map((a) => a.role.id)).toEqual(["security"]);
    expect(onlySecurity.dropped.some((d) => d.reason.includes("not enabled"))).toBe(true);
  });
});

describe("governor", () => {
  const twoAgents = () =>
    planSwarm(
      [
        finding("dangerous-eval", "security", "src/a.ts", "critical"),
        finding("typescript-ts2304", "correctness", "src/b.ts", "high"),
        finding("reliability-empty-catch", "reliability", "src/c.ts", "medium"),
      ],
      resolveSwarmConfig({}, {}),
    ).assignments;

  test("agent, LLM call, attempt, time, and blast-radius caps deny with reasons", () => {
    const assignments = twoAgents();
    expect(assignments.length).toBe(3);
    const admit = { needsLlm: true, reviewLlm: false, maxAttemptsPerAgent: 3, now: 1000 };

    const agentCap = new SwarmGovernor(resolveSwarmConfig({ maxAgents: 1 }, {}), 1000);
    expect(agentCap.admit(assignments[0], admit).allowed).toBe(true);
    const denied = agentCap.admit(assignments[1], admit);
    expect(denied.allowed).toBe(false);
    expect(denied.reasons[0]).toContain("agent cap");

    const callCap = new SwarmGovernor(resolveSwarmConfig({ maxLlmCalls: 2 }, {}), 1000);
    const first = callCap.admit(assignments[0], admit);
    expect(first.allowed).toBe(true);
    expect(first.attempts).toBe(2); // attempts trimmed to the call budget
    expect(callCap.admit(assignments[1], admit).reasons[0]).toContain("LLM call cap");

    const attemptCap = new SwarmGovernor(resolveSwarmConfig({ maxAttempts: 1 }, {}), 1000);
    expect(attemptCap.admit(assignments[0], admit).attempts).toBe(1);
    expect(attemptCap.admit(assignments[1], admit).reasons[0]).toContain("attempt cap");

    const timeCap = new SwarmGovernor(resolveSwarmConfig({ timeBudgetMs: 10 }, {}), 1000);
    expect(
      timeCap.admit(assignments[0], { ...admit, now: 2000 }).reasons[0],
    ).toContain("wall-time budget");

    const fileCap = new SwarmGovernor(resolveSwarmConfig({ maxFiles: 1 }, {}), 1000);
    expect(fileCap.admit(assignments[0], admit).allowed).toBe(true);
    expect(fileCap.admit(assignments[1], admit).reasons[0]).toContain("blast radius");

    const lineCap = new SwarmGovernor(resolveSwarmConfig({ maxChangedLines: 0 }, {}), 1000);
    expect(lineCap.admit(assignments[0], admit).reasons[0]).toContain("changed-line");
  });
});

describe("reviewer and conflicts", () => {
  const proposal = (overrides: Partial<ReviewProposal> = {}): ReviewProposal => ({
    diff: [
      "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,1 +1,1 @@",
      "-export const v = eval('1');", "+export const v = 1;",
    ].join("\n"),
    filesTouched: ["src/a.ts"],
    changedLines: 2,
    findings: [finding("dangerous-eval", "security", "src/a.ts", "critical")],
    targetFiles: ["src/a.ts"],
    attempt: {
      attempt: 1, source: "fake", outcome: "verified", reasons: [], diff: "",
      filesTouched: ["src/a.ts"], changedLines: 2, verification: [],
      findingsBefore: 1, findingsAfter: 0, targetedResolved: 1, newCriticalHigh: 0,
    },
    baselineVerification: [],
    ...overrides,
  });

  test("deterministic veto on untargeted files and dangerous additions", async () => {
    const approved = await reviewProposal(proposal(), { maxChangedLines: 400 });
    expect(approved.verdict).toBe("approved");

    const untargeted = await reviewProposal(
      proposal({ filesTouched: ["src/a.ts", "src/other.ts"] }),
      { maxChangedLines: 400 },
    );
    expect(untargeted.verdict).toBe("vetoed");
    expect(untargeted.reasons.join(" ")).toContain("untargeted");

    const dangerous = await reviewProposal(
      proposal({
        diff: [
          "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,1 +1,1 @@",
          "-export const v = 1;",
          "+export const v = eval(userInput);",
        ].join("\n"),
      }),
      { maxChangedLines: 400 },
    );
    expect(dangerous.verdict).toBe("vetoed");
    expect(dangerous.reasons.join(" ")).toContain("dangerous-eval");
  });

  test("LLM review vetoes, and unparseable or failed review fails closed", async () => {
    const veto = await reviewProposal(proposal(), {
      maxChangedLines: 400,
      llmReview: async () => "VETO: weakens the check",
    });
    expect(veto.verdict).toBe("vetoed");
    const garbage = await reviewProposal(proposal(), {
      maxChangedLines: 400,
      llmReview: async () => "looks fine to me",
    });
    expect(garbage.verdict).toBe("vetoed");
    const failed = await reviewProposal(proposal(), {
      maxChangedLines: 400,
      llmReview: async () => { throw new Error("ECONNREFUSED"); },
    });
    expect(failed.verdict).toBe("vetoed");
    expect(failed.reasons.join(" ")).toContain("failed closed");
  });

  test("overlapping hunks on one file are conflicts, disjoint are not", () => {
    const diffA = ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,1 +1,1 @@", "-x", "+y"].join("\n");
    const diffB = ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,2 +1,2 @@", "-x", "+z", " w"].join("\n");
    const diffC = ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -10,1 +10,1 @@", "-x", "+y"].join("\n");
    expect(
      detectProposalConflicts([
        { role: "security", diff: diffA },
        { role: "maintainability", diff: diffB },
      ]).length,
    ).toBe(1);
    expect(
      detectProposalConflicts([
        { role: "security", diff: diffA },
        { role: "maintainability", diff: diffC },
      ]).length,
    ).toBe(0);
  });
});

describe("swarm run with fake LLMs", () => {
  test("codemod-only run: zero LLM calls, propose-only tree byte-identical", async () => {
    const secret = "fallback-secret-value-123";
    const dir = tempProject({
      "src/app.ts":
        `export const key = process.env.API_SECRET || "${secret}";\n` +
        "export function f(): void { try { JSON.parse('{}'); } catch {} }\n",
      "src/app.test.ts":
        "import { test, expect } from \"bun:test\";\ntest(\"ok\", () => { expect(1).toBe(1); });\n",
    });
    const before = snapshot(dir);
    const findings = senseProject(dir).findings.filter(
      (f) => f.rule === "secret-hardcoded-fallback" || f.rule === "reliability-empty-catch",
    );
    expect(findings.length).toBe(2);
    let llmCalls = 0;
    const receipt = await runSwarm({
      project: dir,
      findings,
      llmForRole: () => async () => { llmCalls += 1; throw new Error("must not be called"); },
    });
    expect(llmCalls).toBe(0);
    expect(receipt.totals.llmCalls).toBe(0);
    expect(receipt.agents.map((a) => [a.role, a.outcome])).toEqual([
      ["security", "proposed"],
      ["reliability", "proposed"],
    ]);
    expect(snapshot(dir)).toEqual(before);
    expect(readFileSync(receipt.receiptPath, "utf-8")).not.toContain(secret);
    expect(existsSync(receipt.summaryPath)).toBe(true);
    expect(swarmExitCode(receipt)).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });

  test("specialist LLM failure degrades to skipped with no writes", async () => {
    const dir = tempProject({
      "src/calc.ts": "export const value = eval(\"1 + 1\");\n",
      "src/calc.test.ts":
        "import { test, expect } from \"bun:test\";\ntest(\"ok\", () => { expect(1).toBe(1); });\n",
    });
    const before = snapshot(dir);
    const findings = senseProject(dir).findings.filter((f) => f.rule === "dangerous-eval");
    const receipt = await runSwarm({
      project: dir,
      findings,
      llmForRole: () => async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:11434"); },
    });
    expect(receipt.agents.length).toBe(1);
    expect(receipt.agents[0].outcome).toBe("skipped");
    expect(receipt.agents[0].skipKind).toBe("llm");
    expect(receipt.agents[0].reasons.join(" ")).toContain("no writes");
    expect(snapshot(dir)).toEqual(before);
    expect(swarmExitCode(receipt)).toBe(1);
    rmSync(dir, { recursive: true, force: true });
  });

  test("apply tiers: critical codemod gated, medium applies", async () => {
    const dir = tempProject({
      "src/app.ts":
        "export const key = process.env.API_SECRET || \"fallback-secret-value-123\";\n" +
        "export function f(): void { try { JSON.parse('{}'); } catch {} }\n",
      "src/app.test.ts":
        "import { test, expect } from \"bun:test\";\ntest(\"ok\", () => { expect(1).toBe(1); });\n",
    });
    const findings = senseProject(dir).findings.filter(
      (f) => f.rule === "secret-hardcoded-fallback" || f.rule === "reliability-empty-catch",
    );
    const gated = await runSwarm({ project: dir, findings, apply: true });
    const security = gated.agents.find((a) => a.role === "security");
    const reliability = gated.agents.find((a) => a.role === "reliability");
    expect(security?.outcome).toBe("proposed"); // critical: propose-only under --apply
    expect(reliability?.outcome).toBe("applied"); // medium codemod applies
    expect(readFileSync(join(dir, "src/app.ts"), "utf-8")).toContain("fallback-secret");
    expect(readFileSync(join(dir, "src/app.ts"), "utf-8")).toContain("console.error");

    rmSync(dir, { recursive: true, force: true });

    // With the critical flag, security applies first; reliability
    // then conflicts on the same file and is skipped with a reason
    // instead of patching a stale tree.
    const dir2 = tempProject({
      "src/app.ts":
        "export const key = process.env.API_SECRET || \"fallback-secret-value-123\";\n" +
        "export function f(): void { try { JSON.parse('{}'); } catch {} }\n",
      "src/app.test.ts":
        "import { test, expect } from \"bun:test\";\ntest(\"ok\", () => { expect(1).toBe(1); });\n",
    });
    const findings2 = senseProject(dir2).findings.filter(
      (f) => f.rule === "secret-hardcoded-fallback" || f.rule === "reliability-empty-catch",
    );
    const allowed = await runSwarm({
      project: dir2, findings: findings2, apply: true, allowCriticalApply: true,
    });
    expect(allowed.agents.find((a) => a.role === "security")?.outcome).toBe("applied");
    const reliability2 = allowed.agents.find((a) => a.role === "reliability");
    expect(reliability2?.outcome).toBe("skipped");
    expect(reliability2?.reasons.join(" ")).toContain("conflict");
    expect(readFileSync(join(dir2, "src/app.ts"), "utf-8")).not.toContain("fallback-secret");
    rmSync(dir2, { recursive: true, force: true });
  });

  test("governor max-agents skips later agents as policy, exit stays clean", async () => {
    const dir = tempProject({
      "src/app.ts":
        "export const key = process.env.API_SECRET || \"fallback-secret-value-123\";\n" +
        "export function f(): void { try { JSON.parse('{}'); } catch {} }\n",
      "src/app.test.ts":
        "import { test, expect } from \"bun:test\";\ntest(\"ok\", () => { expect(1).toBe(1); });\n",
    });
    const findings = senseProject(dir).findings.filter(
      (f) => f.rule === "secret-hardcoded-fallback" || f.rule === "reliability-empty-catch",
    );
    const receipt = await runSwarm({
      project: dir, findings, config: { maxAgents: 1 },
    });
    expect(receipt.agents[0].outcome).toBe("proposed");
    expect(receipt.agents[1].outcome).toBe("skipped");
    expect(receipt.agents[1].skipKind).toBe("policy");
    expect(receipt.governorLog.some((d) => d.reason.includes("agent cap"))).toBe(true);
    expect(swarmExitCode(receipt)).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });

  test("overlapping proposals: lower-ranked agent marked conflict", async () => {
    const dir = tempProject({
      "src/a.ts": "export const v = eval(userInput); // TODO remove eval\n",
      "src/a.test.ts":
        "import { test, expect } from \"bun:test\";\ntest(\"ok\", () => { expect(1).toBe(1); });\n",
    });
    const findings = [
      finding("dangerous-eval", "security", "src/a.ts", "critical"),
      finding("marker-todo", "maintainability", "src/a.ts", "low"),
    ];
    const receipt = await runSwarm({
      project: dir,
      findings,
      llmForRole: (role) => async () =>
        role.id === "security"
          ? [
              "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,1 +1,1 @@",
              "-export const v = eval(userInput); // TODO remove eval",
              "+export const v = 2; // TODO remove eval",
            ].join("\n")
          : [
              "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,1 +1,1 @@",
              "-export const v = eval(userInput); // TODO remove eval",
              "+export const v = eval(userInput);",
            ].join("\n"),
    });
    expect(receipt.agents.find((a) => a.role === "security")?.outcome).toBe("proposed");
    expect(receipt.agents.find((a) => a.role === "maintainability")?.outcome).toBe("conflict");
    expect(receipt.proposalConflicts.length).toBe(1);
    expect(swarmExitCode(receipt)).toBe(1);
    expect(readFileSync(join(dir, "src/a.ts"), "utf-8")).toContain("eval(userInput)");
    rmSync(dir, { recursive: true, force: true });
  });

  test("specialist prompt is bounded, redacted, and role-templated", async () => {
    const secret = "fallback-secret-value-123";
    const dir = tempProject({
      "src/a.ts":
        `export const key = process.env.API_SECRET || "${secret}";\n` +
        "export const v = eval(userInput);\n",
      "src/a.test.ts":
        "import { test, expect } from \"bun:test\";\ntest(\"ok\", () => { expect(1).toBe(1); });\n",
    });
    // Only the eval finding is targeted; the secret line is untargeted
    // context that must still be redacted before it reaches a prompt.
    const findings = senseProject(dir).findings.filter((f) => f.rule === "dangerous-eval");
    const prompts: string[] = [];
    const receipt = await runSwarm({
      project: dir,
      findings,
      llmForRole: () => async (prompt: string) => {
        prompts.push(prompt);
        return [
          "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -2,1 +2,1 @@",
          "-export const v = eval(userInput);",
          "+export const v = 2;",
        ].join("\n");
      },
    });
    expect(receipt.agents[0].outcome).toBe("proposed");
    expect(prompts.length).toBe(1);
    expect(prompts[0]).not.toContain(secret);
    expect(prompts[0]).toContain("security specialist");
    expect(prompts[0]).toContain("2: export const v = eval(userInput);");
    rmSync(dir, { recursive: true, force: true });
  });

  test("smoke: three categories, verified proposals, original untouched, receipt complete", async () => {
    const secret = "fallback-secret-value-123";
    const dir = tempProject({
      "src/app.ts":
        `export const key = process.env.API_SECRET || "${secret}";\n` +
        "export function f(): void { try { JSON.parse('{}'); } catch {} }\n",
      "src/util.ts": "export const double = (n: number): number => n * 2;\n",
      "src/app.test.ts":
        "import { test, expect } from \"bun:test\";\n" +
        "test.skip(\"later\", () => { expect(1).toBe(1); });\n",
    });
    const before = snapshot(dir);
    const sensed = senseProject(dir).findings;
    const findings = sensed.filter((f) =>
      [
        "secret-hardcoded-fallback",
        "reliability-empty-catch",
        "tests-skipped",
        "tests-untested-file",
      ].includes(f.rule),
    );
    expect(new Set(findings.map((f) => f.category))).toEqual(
      new Set(["security", "reliability", "tests"]),
    );
    const receipt = await runSwarm({
      project: dir,
      findings,
      llmForRole: (role) => async () => {
        if (role.id !== "tests") throw new Error("codemod categories must not call the LLM");
        return [
          "--- a/src/app.test.ts", "+++ b/src/app.test.ts", "@@ -2,1 +2,1 @@",
          "-test.skip(\"later\", () => { expect(1).toBe(1); });",
          "+test(\"later\", () => { expect(1).toBe(1); });",
        ].join("\n");
      },
    });
    expect(receipt.agents.map((a) => a.role).sort()).toEqual(
      ["reliability", "security", "tests"],
    );
    for (const agent of receipt.agents) {
      expect(agent.outcome).toBe("proposed");
      expect(agent.review?.verdict).toBe("approved");
      expect(agent.patchReceiptPath).not.toBeNull();
      expect(existsSync(agent.patchReceiptPath as string)).toBe(true);
    }
    expect(receipt.totals.llmCalls).toBe(1); // tests specialist only
    expect(receipt.governorLog.length).toBeGreaterThan(0);
    expect(snapshot(dir)).toEqual(before);
    expect(readFileSync(receipt.receiptPath, "utf-8")).not.toContain(secret);
    expect(swarmExitCode(receipt)).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });

  test("clean project proposes nothing and exits cleanly", async () => {
    const dir = tempProject({
      "src/math.ts": "export const add = (a: number, b: number): number => a + b;\n",
      "src/math.test.ts":
        "import { test, expect } from \"bun:test\";\ntest(\"add\", () => { expect(1).toBe(1); });\n",
    });
    const receipt = await runSwarm({ project: dir, findings: [] });
    expect(receipt.agents).toEqual([]);
    expect(receipt.totals.proposed).toBe(0);
    expect(swarmExitCode(receipt)).toBe(0);
    expect(existsSync(receipt.receiptPath)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });
});
