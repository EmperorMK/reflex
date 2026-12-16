import { describe, expect, test } from "bun:test";
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  exitCodeForFindings,
  makeFinding,
  type Category,
  type Finding,
  type Severity,
} from "./findings.ts";
import { senseProject } from "./sensing.ts";
import { applyMemoryToResult, MemoryStore } from "./memory.ts";
import { historyDigest, rankingAdjustment } from "./memory/learning.ts";
import { resolveMemoryConfig, type OutcomeRecord } from "./memory/types.ts";
import { rankFindings } from "./swarm/bus.ts";
import type { PatchReceipt } from "./patch/types.ts";

function tempProject(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "reflex-memory-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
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
    message: `test finding ${rule}`,
    evidence: "token = \"sk-live-1234567890abcdef\"",
    confidence: "high",
    source: "test",
  });
}

function outcome(
  kind: OutcomeRecord["kind"],
  target: Finding,
  extra: Partial<OutcomeRecord> = {},
): OutcomeRecord {
  return {
    v: 1,
    id: `${kind}-${target.id}-${Math.random().toString(36).slice(2)}`,
    ts: new Date().toISOString(),
    kind,
    source: "check",
    findingId: target.id,
    rule: target.rule,
    category: target.category,
    severity: target.severity,
    file: target.file,
    line: target.line,
    ...extra,
  };
}

function patchReceipt(
  project: string,
  decision: PatchReceipt["decision"],
  findings: Finding[],
  reasons: string[] = [],
): PatchReceipt {
  return {
    id: `receipt-${Math.random().toString(36).slice(2)}`,
    createdAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    project,
    isolation: "none",
    branch: null,
    worktreePath: null,
    worktreeKept: false,
    goal: "test",
    findingsTargeted: findings,
    baseline: { score: null, findings: findings.length, verification: [], baselineFailed: false },
    attempts: [],
    decision,
    decisionReasons: reasons,
    provider: "test",
    filesTouched: [],
    diff: "",
    artifactDir: join(project, ".reflex"),
    receiptPath: "",
    summaryPath: "",
    diffPath: null,
  };
}

describe("outcome store", () => {
  test("receipt ingestion is idempotent and redacted", () => {
    const project = tempProject();
    const target = finding("hardcoded-secret", "security", "src/a.ts", "critical");
    const receipt = patchReceipt(project, "proposed", [target]);
    mkdirSync(join(project, ".reflex"), { recursive: true });
    writeFileSync(join(project, ".reflex", `receipt-${receipt.id}.json`), JSON.stringify(receipt));

    const first = MemoryStore.open(project);
    expect(first.outcomes.filter((r) => r.kind === "proposed")).toHaveLength(1);
    const second = MemoryStore.open(project);
    expect(second.outcomes.filter((r) => r.kind === "proposed")).toHaveLength(1);
    expect(second.ingestReceipts().outcomes).toBe(0);

    const raw = readFileSync(join(project, ".reflex/memory/outcomes.jsonl"), "utf-8");
    expect(raw).not.toContain("sk-live-1234567890abcdef");
    expect(existsSync(join(project, ".reflex/memory/index.json"))).toBe(true);
  });

  test("corrupt line is skipped with a warning count, never a crash", () => {
    const project = tempProject();
    const store = MemoryStore.open(project);
    store.appendOutcome(outcome("seen", finding("eval-usage", "security", "src/a.ts", "high")));
    appendFileSync(join(project, ".reflex/memory/outcomes.jsonl"), "not json at all\n{\"type\":\"mystery\"}\n");
    const reopened = MemoryStore.open(project);
    expect(reopened.corruptLines).toBe(2);
    expect(reopened.outcomes).toHaveLength(1);
    expect(reopened.status().index.corruptLines).toBe(2);
  });

  test("check recording: seen, verified-resolved, reappeared", () => {
    const project = tempProject({ "src/a.ts": "export const x = eval(input);\n" });
    const first = applyMemoryToResult(project, senseProject(project));
    expect(first.memory.recorded.seen).toBeGreaterThan(0);

    writeFileSync(join(project, "src/a.ts"), "export const x = 1;\n");
    const second = applyMemoryToResult(project, senseProject(project));
    expect(second.memory.recorded.resolved).toBeGreaterThan(0);

    writeFileSync(join(project, "src/a.ts"), "export const x = eval(input);\n");
    const third = applyMemoryToResult(project, senseProject(project));
    expect(third.memory.recorded.reappeared).toBeGreaterThan(0);
  });

  test("export, import, and forget", () => {
    const project = tempProject();
    const store = MemoryStore.open(project);
    const target = finding("eval-usage", "security", "src/a.ts", "high");
    store.appendOutcome(outcome("seen", target));
    store.suppress({ targetType: "rule", target: "eval-usage", file: "src/a.ts", reason: "sandboxed" });
    const exported = store.exportData();
    expect(exported.outcomes).toHaveLength(1);
    expect(exported.suppressions).toHaveLength(1);

    const other = tempProject();
    const imported = MemoryStore.open(other);
    expect(imported.importData(exported)).toEqual({ outcomes: 1, suppressions: 1 });
    expect(imported.importData(exported)).toEqual({ outcomes: 0, suppressions: 0 });

    store.forget();
    expect(existsSync(join(project, ".reflex/memory"))).toBe(false);
    expect(MemoryStore.open(project).outcomes).toHaveLength(0);
  });

  test("retention compaction keeps suppressions and recent outcomes", () => {
    const project = tempProject();
    const store = MemoryStore.open(project, { config: { retentionMaxRecords: 100 } });
    store.suppress({ targetType: "rule", target: "eval-usage", reason: "known" });
    for (let i = 0; i < 120; i += 1) {
      store.appendOutcome(outcome("seen", finding("eval-usage", "security", "src/a.ts", "high", i + 1)));
    }
    const reopened = MemoryStore.open(project, { config: { retentionMaxRecords: 100 } });
    expect(reopened.outcomes.length).toBeLessThanOrEqual(100);
    expect(reopened.activeSuppressions()).toHaveLength(1);
  });
});

describe("suppression accountability", () => {
  test("explicit suppression excludes from gate but is counted and listed", () => {
    const project = tempProject({ "src/a.ts": "export const x = eval(input);\n" });
    const before = applyMemoryToResult(project, senseProject(project));
    expect(exitCodeForFindings(before.findings)).toBe(1);
    const target = before.findings.find((f) => f.rule === "dangerous-eval")!;
    const store = MemoryStore.open(project);
    store.suppress({
      targetType: "finding", target: target.id, file: target.file,
      reason: "reviewed sandbox harness",
    });
    const after = applyMemoryToResult(project, senseProject(project));
    expect(after.findings.some((f) => f.id === target.id)).toBe(false);
    expect(after.suppressed).toHaveLength(1);
    expect(after.suppressed[0].suppression.reason).toContain("sandbox");
    expect(after.summary.suppressed).toBe(1);
    expect(after.memory.suppressed).toBe(1);

    const shown = applyMemoryToResult(project, senseProject(project), { noSuppress: true });
    expect(shown.findings.some((f) => f.id === target.id)).toBe(true);
    expect(shown.suppressed).toHaveLength(0);
  });

  test("critical security findings are never auto-suppressed", () => {
    const project = tempProject();
    const store = MemoryStore.open(project, { config: { autoSuppressThreshold: 2 } });
    const critical = finding("hardcoded-secret", "security", "src/a.ts", "critical");
    for (let i = 0; i < 5; i += 1) {
      store.appendOutcome(outcome("rejected", critical, { reasonClass: "reviewer-veto" }));
    }
    const partition = store.partition([critical]);
    expect(partition.active).toHaveLength(1);
    expect(partition.suppressed).toHaveLength(0);
    expect(partition.autoCreated).toHaveLength(0);

    // Explicit user action with reason still works.
    store.suppress({ targetType: "finding", target: critical.id, reason: "test fixture key" });
    expect(store.partition([critical]).suppressed).toHaveLength(1);
  });

  test("repeated rejection auto-suppresses at threshold, with expiry", () => {
    const project = tempProject();
    const store = MemoryStore.open(project, { config: { autoSuppressThreshold: 3 } });
    const target = finding("empty-catch", "reliability", "src/a.ts", "medium");
    for (let i = 0; i < 2; i += 1) store.decline(target, "intentional");
    expect(store.partition([target]).active).toHaveLength(1);
    store.decline(target, "intentional");
    const partition = store.partition([target]);
    expect(partition.suppressed).toHaveLength(1);
    expect(partition.autoCreated).toHaveLength(1);
    expect(partition.autoCreated[0].expiresAt).not.toBeNull();
    expect(partition.autoCreated[0].reason).toContain("Auto-suppressed");
  });

  test("expired suppression stops applying and needs fresh rejections", () => {
    const project = tempProject();
    let now = new Date("2026-01-01T00:00:00Z");
    const store = MemoryStore.open(project, {
      config: { autoSuppressThreshold: 1, suppressionReviewDays: 30 },
      now: () => now,
    });
    const target = finding("empty-catch", "reliability", "src/a.ts", "medium");
    store.decline(target, "intentional");
    expect(store.partition([target]).suppressed).toHaveLength(1);
    now = new Date("2026-03-01T00:00:00Z");
    const after = store.partition([target]);
    expect(after.active).toHaveLength(1);
    expect(after.autoCreated).toHaveLength(0);
  });

  test("unsuppress removes a suppression", () => {
    const project = tempProject();
    const store = MemoryStore.open(project);
    const target = finding("eval-usage", "security", "src/a.ts", "high");
    store.suppress({ targetType: "rule", target: "eval-usage", reason: "known" });
    expect(store.partition([target]).suppressed).toHaveLength(1);
    expect(store.unsuppress("eval-usage")).toBe(1);
    expect(store.partition([target]).active).toHaveLength(1);
  });
});

describe("prioritization learning", () => {
  test("adjustment is bounded and severity still dominates", () => {
    const config = resolveMemoryConfig({});
    const low = finding("todo-marker", "maintainability", "src/a.ts", "low");
    const critical = finding("hardcoded-secret", "security", "src/b.ts", "critical");
    const history: OutcomeRecord[] = [];
    for (let i = 0; i < 20; i += 1) {
      history.push(outcome("verified-resolved", low));
      history.push(outcome("rejected", critical, { reasonClass: "reviewer-veto" }));
    }
    expect(rankingAdjustment(history, low, config)).toBeLessThanOrEqual(config.rankingInfluence);
    expect(rankingAdjustment(history, critical, config)).toBeGreaterThanOrEqual(-config.rankingInfluence);
    const ranked = rankFindings([low, critical], (f) => rankingAdjustment(history, f, config));
    expect(ranked[0].finding.id).toBe(critical.id);
  });

  test("no-memory ranking reproduces Phase 3 order exactly", () => {
    const findings = [
      finding("a-rule", "security", "src/a.ts", "high"),
      finding("b-rule", "reliability", "src/b.ts", "high"),
      finding("c-rule", "tests", "src/c.ts", "medium"),
      finding("d-rule", "security", "src/d.ts", "critical"),
    ];
    const phase3 = rankFindings(findings).map((r) => r.finding.id);
    const zeroAdjustment = rankFindings(findings, () => 0).map((r) => r.finding.id);
    expect(zeroAdjustment).toEqual(phase3);
    const project = tempProject();
    const disabled = MemoryStore.open(project, { config: { enabled: false } });
    expect(disabled.rankingAdjustment(findings[0])).toBe(0);
    expect(disabled.partition(findings).active).toHaveLength(findings.length);
  });

  test("history moves ranking within the bound", () => {
    const config = resolveMemoryConfig({});
    const proven = finding("proven-rule", "reliability", "src/a.ts", "medium");
    const vetoed = finding("vetoed-rule", "reliability", "src/b.ts", "medium");
    const history = [
      outcome("verified-resolved", proven),
      outcome("verified-resolved", proven),
      outcome("rejected", vetoed, { reasonClass: "reviewer-veto" }),
      outcome("rejected", vetoed, { reasonClass: "user-declined" }),
    ];
    const ranked = rankFindings([vetoed, proven], (f) => rankingAdjustment(history, f, config));
    expect(ranked[0].finding.id).toBe(proven.id);
    expect(ranked[0].memoryAdjustment).toBeGreaterThan(0);
    expect(ranked[1].memoryAdjustment).toBeLessThan(0);
  });

  test("specialist digest is bounded, redacted, and empty without history", () => {
    const target = finding("eval-usage", "security", "src/a.ts", "high");
    expect(historyDigest([], "security", [target])).toBe("");
    const history = [outcome("rejected", target, { reasonClass: "reviewer-veto" })];
    const digest = historyDigest(history, "security", [target], 1200);
    expect(digest).toContain("eval-usage");
    expect(digest).not.toContain("sk-live-1234567890abcdef");
    expect(historyDigest(history, "security", [target], 40).length).toBeLessThanOrEqual(40);
    expect(historyDigest(history, "tests", [target])).toBe("");
  });

  test("memory disabled equals Phase 3 check behavior", () => {
    const project = tempProject({ "src/a.ts": "export const x = eval(input);\n" });
    const sensed = senseProject(project);
    const disabled = applyMemoryToResult(project, sensed, { config: { enabled: false } });
    expect(disabled.findings).toEqual(sensed.findings);
    expect(disabled.score).toBe(sensed.score);
    expect(disabled.memory.enabled).toBe(false);
    expect(existsSync(join(project, ".reflex/memory/outcomes.jsonl"))).toBe(false);
  });
});

describe("markdown hybrid: digest and suppressions.md", () => {
  const secret = "sk-live-1234567890abcdef";

  test("digest is generated on recording and reflects store state", () => {
    const project = tempProject({ "src/a.ts": "export const x = eval(input);\n" });
    const result = applyMemoryToResult(project, senseProject(project));
    expect(result.memory.recorded.seen).toBeGreaterThan(0);
    const digestPath = join(project, ".reflex/memory/MEMORY.md");
    expect(existsSync(digestPath)).toBe(true);
    const digest = readFileSync(digestPath, "utf-8");
    expect(digest).toContain("Do not hand-edit");
    expect(digest).toContain("source of truth is");
    expect(digest).toContain("## Store");
    expect(digest).toContain("## Active suppressions (0)");
    expect(digest).toContain("## Auto-suppression watchlist");
    expect(digest).toContain("## Per-rule learning");
    expect(digest).toContain("dangerous-eval");
    expect(digest).toContain("## Recent outcomes");
    expect(digest).not.toContain(secret);
  });

  test("digest shows suppressions, watchlist, and rule adjustments", () => {
    const project = tempProject();
    const store = MemoryStore.open(project, { config: { autoSuppressThreshold: 3 } });
    const target = finding("empty-catch", "reliability", "src/a.ts", "medium");
    store.decline(target, "intentional");
    store.decline(target, "intentional");
    store.suppress({ targetType: "rule", target: "todo-marker", reason: "tracked elsewhere" });
    const digest = readFileSync(join(project, ".reflex/memory/MEMORY.md"), "utf-8");
    expect(digest).toContain("## Active suppressions (1)");
    expect(digest).toContain("| explicit | rule todo-marker |");
    expect(digest).toContain("tracked elsewhere");
    expect(digest).toContain("| empty-catch | src/a.ts | 2 | 3 | accumulating |");
    expect(digest).toContain("| empty-catch |");
    expect(digest).not.toContain(secret);
  });

  test("empty store digest is honest and only written on demand", () => {
    const project = tempProject();
    const store = MemoryStore.open(project);
    expect(existsSync(join(project, ".reflex/memory/MEMORY.md"))).toBe(false);
    expect(store.refreshDigest(true)).toBe(true);
    const digest = readFileSync(join(project, ".reflex/memory/MEMORY.md"), "utf-8");
    expect(digest).toContain("Memory is empty");
    expect(digest).toContain("## Active suppressions (0)");
    expect(digest).toContain("No outcomes yet");
  });

  test("digest write failure warns and never fails a check", () => {
    const project = tempProject({ "src/a.ts": "export const x = eval(input);\n" });
    mkdirSync(join(project, ".reflex/memory/MEMORY.md"), { recursive: true });
    const result = applyMemoryToResult(project, senseProject(project));
    expect(result.findings.length).toBeGreaterThan(0);
    expect(result.memory.digestWarning).toContain("could not write memory digest");
  });

  test("suppressions.md entries apply with source file and removal un-suppresses", () => {
    const project = tempProject({ "src/a.ts": "export const x = eval(input);\n" });
    writeFileSync(
      join(project, "suppressions.md"),
      [
        "# Team suppressions",
        "",
        "Free prose outside entries is ignored.",
        "",
        "## dangerous-eval in the sandbox harness",
        "- rule: dangerous-eval",
        "- file: src/a.ts",
        "- reason: Reviewed sandbox harness; fixed fixture input.",
        "- author: Emperor M.K",
        "",
      ].join("\n"),
    );
    const result = applyMemoryToResult(project, senseProject(project));
    expect(result.suppressed).toHaveLength(1);
    expect(result.suppressed[0].suppression.source).toBe("file");
    expect(result.suppressed[0].suppression.author).toBe("Emperor M.K");
    expect(result.memory.suppressed).toBe(1);
    expect(exitCodeForFindings(result.findings)).toBe(0);
    const digest = readFileSync(join(project, ".reflex/memory/MEMORY.md"), "utf-8");
    expect(digest).toContain("| file | rule dangerous-eval | src/a.ts |");

    writeFileSync(join(project, "suppressions.md"), "# Team suppressions\n");
    const after = applyMemoryToResult(project, senseProject(project));
    expect(after.suppressed).toHaveLength(0);
    expect(exitCodeForFindings(after.findings)).toBe(1);
  });

  test("malformed entries error per entry, never apply, valid ones still do", () => {
    const project = tempProject({ "src/a.ts": "export const x = eval(input);\n" });
    writeFileSync(
      join(project, "suppressions.md"),
      [
        "## missing reason",
        "- rule: dangerous-eval",
        "",
        "## unknown field",
        "- rule: dangerous-eval",
        "- reason: reviewed",
        "- severity: low",
        "",
        "## bad date",
        "- rule: dangerous-eval",
        "- reason: reviewed",
        "- expires: next friday",
        "",
        "## the valid one",
        "- rule: dangerous-eval",
        "- file: src/a.ts",
        "- reason: reviewed sandbox harness",
        "",
        "## duplicate of the valid one",
        "- rule: dangerous-eval",
        "- file: src/a.ts",
        "- reason: reviewed again",
        "",
      ].join("\n"),
    );
    const result = applyMemoryToResult(project, senseProject(project));
    expect(result.suppressed).toHaveLength(1);
    expect(result.suppressed[0].suppression.reason).toContain("sandbox");
    expect(result.memory.suppressionFileErrors).toBe(4);
    const warnings = result.memory.suppressionFileWarnings.join("\n");
    expect(warnings).toContain("missing the required reason");
    expect(warnings).toContain('unknown field "severity"');
    expect(warnings).toContain("malformed expires date");
    expect(warnings).toContain("duplicate entry");
  });

  test("critical security finding suppressed only via reasoned file entry", () => {
    const project = tempProject();
    const critical = finding("hardcoded-secret", "security", "src/a.ts", "critical");
    writeFileSync(
      join(project, "suppressions.md"),
      "## no reason\n- rule: hardcoded-secret\n",
    );
    let store = MemoryStore.open(project);
    expect(store.partition([critical]).active).toHaveLength(1);
    expect(store.suppressionFileErrors).toHaveLength(1);

    writeFileSync(
      join(project, "suppressions.md"),
      [
        "## fixture key",
        `- finding: ${critical.id}`,
        "- reason: Public test fixture key, rotated and revoked.",
        "",
      ].join("\n"),
    );
    store = MemoryStore.open(project);
    const partition = store.partition([critical]);
    expect(partition.suppressed).toHaveLength(1);
    expect(partition.suppressed[0].suppression.source).toBe("file");
  });

  test("--no-memory ignores suppressions.md too", () => {
    const project = tempProject({ "src/a.ts": "export const x = eval(input);\n" });
    writeFileSync(
      join(project, "suppressions.md"),
      "## reviewed\n- rule: dangerous-eval\n- reason: reviewed sandbox harness\n",
    );
    const sensed = senseProject(project);
    const disabled = applyMemoryToResult(project, sensed, { config: { enabled: false } });
    expect(disabled.findings).toEqual(sensed.findings);
    expect(disabled.suppressed).toHaveLength(0);
    expect(disabled.memory.suppressionFileErrors).toBe(0);
  });

  test("memory list merges file and explicit sources", () => {
    const project = tempProject();
    writeFileSync(
      join(project, "suppressions.md"),
      "## reviewed\n- rule: dangerous-eval\n- reason: reviewed sandbox harness\n",
    );
    const store = MemoryStore.open(project);
    store.suppress({ targetType: "rule", target: "todo-marker", reason: "tracked elsewhere" });
    const sources = store.activeSuppressions().map((s) => s.source).sort();
    expect(sources).toEqual(["explicit", "file"]);
    expect(store.status().suppressions).toHaveLength(2);
    // Unsuppress only touches the store; the file entry survives.
    expect(store.unsuppress("dangerous-eval")).toBe(0);
    expect(store.activeSuppressions()).toHaveLength(2);
    expect(store.unsuppress("todo-marker")).toBe(1);
    expect(store.activeSuppressions()).toHaveLength(1);
  });

  test("CLI digest and suppress --to-file create, append, refuse duplicates", () => {
    const project = tempProject({ "src/a.ts": "export const x = eval(input);\n" });
    const cli = join(import.meta.dir, "../../reflex-memory/scripts/memory.ts");
    const run = (args: string[]) =>
      Bun.spawnSync(["bun", "run", cli, ...args, "--project", project], {
        stdout: "pipe",
        stderr: "pipe",
      });

    const digestRun = run(["digest"]);
    expect(digestRun.exitCode).toBe(0);
    const digest = readFileSync(join(project, ".reflex/memory/MEMORY.md"), "utf-8");
    expect(digest).toContain("Memory is empty");

    const stdoutRun = run(["digest", "--stdout"]);
    expect(stdoutRun.exitCode).toBe(0);
    expect(stdoutRun.stdout.toString()).toContain("# Reflex memory digest");

    const suppressRun = run([
      "suppress", "dangerous-eval",
      "--reason", "reviewed sandbox harness",
      "--file", "src/a.ts",
      "--author", "Emperor M.K",
      "--to-file",
    ]);
    expect(suppressRun.exitCode).toBe(0);
    const fileText = readFileSync(join(project, "suppressions.md"), "utf-8");
    expect(fileText).toContain("deliberately committable");
    expect(fileText).toContain("- rule: dangerous-eval");
    expect(fileText).not.toContain(secret);

    // The header example is inert; only the real entry applies.
    const store = MemoryStore.open(project);
    expect(store.fileSuppressions).toHaveLength(1);
    expect(store.suppressionFileErrors).toHaveLength(0);

    const duplicateRun = run([
      "suppress", "dangerous-eval",
      "--reason", "reviewed again",
      "--file", "src/a.ts",
      "--to-file",
    ]);
    expect(duplicateRun.exitCode).toBe(1);
    expect(duplicateRun.stderr.toString()).toContain("duplicate");
  });
});
