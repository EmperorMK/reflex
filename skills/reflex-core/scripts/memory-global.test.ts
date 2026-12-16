import { describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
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
import {
  aggregateFromSuppression,
  GlobalMemoryStore,
  globalRankingAdjustment,
  normalizeRemoteUrl,
  sanitizeGlobalRecord,
  type GlobalRecord,
} from "./memory/global.ts";
import {
  resolveMemoryConfig,
  type MemoryConfigOverrides,
  type OutcomeRecord,
} from "./memory/types.ts";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function tempProject(files: Record<string, string> = {}): string {
  const dir = tempDir("reflex-global-project-");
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
    evidence: "redacted",
    confidence: "high",
    source: "test",
  });
}

let outcomeSeq = 0;
function outcome(
  kind: OutcomeRecord["kind"],
  target: Finding,
  extra: Partial<OutcomeRecord> = {},
): OutcomeRecord {
  outcomeSeq += 1;
  return {
    v: 1,
    id: `outcome-${outcomeSeq}-${target.id}`,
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

function openCross(project: string, globalPath: string, extra: MemoryConfigOverrides = {}) {
  return MemoryStore.open(project, {
    env: {},
    config: { crossProject: true, globalPath, ...extra },
  });
}

function globalRecord(
  projectKey: string,
  rule: string,
  kind: GlobalRecord["kind"],
  extra: Partial<GlobalRecord> = {},
): GlobalRecord {
  outcomeSeq += 1;
  return {
    v: 1,
    id: outcomeSeq.toString(16).padStart(32, "0"),
    projectKey,
    day: new Date().toISOString().slice(0, 10),
    rule,
    category: "reliability",
    severity: "medium",
    kind,
    ...extra,
  };
}

const KEY_A = "a".repeat(32);
const KEY_B = "b".repeat(32);
const KEY_C = "c".repeat(32);
const KEY_D = "d".repeat(32);

describe("cross-project opt-in", () => {
  test("off by default: global store is neither read nor written", () => {
    const globalPath = join(tempDir("reflex-global-"), "memory");
    const project = tempProject();
    const target = finding("reliability-empty-catch", "reliability", "src/a.ts");
    const store = MemoryStore.open(project, { env: {}, config: { globalPath } });
    expect(store.crossProjectEnabled).toBe(false);
    store.appendOutcome(outcome("rejected", target, { reasonClass: "user-declined" }));
    store.suppress({ targetType: "rule", target: target.rule, reason: "reviewed" });
    expect(store.suggestions([target])).toEqual([]);
    expect(store.globalStore()).toBeNull();
    expect(existsSync(globalPath)).toBe(false);
    expect(store.renderDigest()).not.toContain("Cross-project learning");
    expect(store.status().crossProject.enabled).toBe(false);
  });

  test("contribution is idempotent, including backfill", () => {
    const globalPath = join(tempDir("reflex-global-"), "memory");
    const project = tempProject();
    const target = finding("reliability-empty-catch", "reliability", "src/a.ts");
    // History recorded before opting in.
    const before = MemoryStore.open(project, { env: {}, config: { globalPath } });
    before.appendOutcome(outcome("seen", target));
    before.decline(target, "not a bug here");
    expect(existsSync(globalPath)).toBe(false);

    const store = openCross(project, globalPath);
    const first = store.contributeAll();
    expect(first.contributed).toBe(2);
    const second = store.contributeAll();
    expect(second.contributed).toBe(0);
    expect(second.alreadyPresent).toBe(2);
    // New outcomes contribute as they happen, once.
    store.appendOutcome(outcome("applied", target, { patchSource: "codemod" }));
    const global = GlobalMemoryStore.open(globalPath);
    expect(global.records).toHaveLength(3);
    expect(global.records.some((r) => r.patchSource === "codemod")).toBe(true);
  });

  test("explicit and file suppressions contribute a signal; auto does not", () => {
    const base = {
      id: "x", targetType: "rule" as const, target: "some-rule",
      reason: "because", createdAt: new Date().toISOString(),
      expiresAt: null, active: true,
    };
    expect(aggregateFromSuppression({ ...base, source: "explicit" }, KEY_A)?.signal)
      .toBe("explicit-suppression");
    expect(aggregateFromSuppression({ ...base, source: "file" }, KEY_A)?.signal)
      .toBe("explicit-suppression");
    expect(aggregateFromSuppression({ ...base, source: "auto" }, KEY_A)).toBeNull();
    expect(
      aggregateFromSuppression(
        { ...base, source: "explicit", targetType: "finding" }, KEY_A,
      ),
    ).toBeNull();
  });
});

describe("leakage boundary", () => {
  test("no path, repo, secret, reason, author, or finding id crosses", () => {
    const globalPath = join(tempDir("reflex-global-"), "memory");
    const project = tempProject({
      ".git/config":
        '[remote "origin"]\n\turl = https://tokenuser:distinctive-credential@github.com/DistinctiveOwner/DistinctiveRepoName.git\n',
      "suppressions.md": [
        "## Distinctive heading",
        "- rule: reliability-empty-catch",
        "- file: src/very-distinctive-file.ts",
        "- reason: distinctive suppression reason text",
        "- author: Distinctive Author Name",
        "",
      ].join("\n"),
    });
    const target = finding(
      "hardcoded-secret", "security", "src/very-distinctive-file.ts", "critical",
    );
    const store = openCross(project, globalPath);
    store.appendOutcome(outcome("seen", target, {
      evidence: 'token = "ghp_DISTINCTIVESECRETVALUE123456"',
      reason: "distinctive outcome reason",
    }));
    store.decline(
      finding("reliability-empty-catch", "reliability", "src/very-distinctive-file.ts"),
      "distinctive decline reason",
    );
    store.suppress({
      targetType: "rule",
      target: "dangerous-eval",
      file: "src/very-distinctive-file.ts",
      reason: "distinctive explicit reason",
    });
    store.contributeAll();

    const global = GlobalMemoryStore.open(globalPath);
    expect(global.records.length).toBeGreaterThan(0);
    const files = readdirSync(globalPath)
      .map((name) => readFileSync(join(globalPath, name), "utf-8"))
      .join("\n");
    const exported = JSON.stringify(global.exportData());
    for (const haystack of [files, exported]) {
      for (const needle of [
        "very-distinctive-file",
        "DistinctiveRepoName",
        "DistinctiveOwner",
        "distinctive-credential",
        "ghp_DISTINCTIVESECRETVALUE123456",
        "distinctive suppression reason",
        "distinctive decline reason",
        "distinctive explicit reason",
        "distinctive outcome reason",
        "Distinctive Author Name",
        target.id,
        "github.com",
        project,
      ]) {
        expect(haystack).not.toContain(needle);
      }
    }
    // The salt exists locally but is never exported.
    const salt = readFileSync(join(globalPath, "salt"), "utf-8").trim();
    expect(salt.length).toBeGreaterThanOrEqual(32);
    expect(exported).not.toContain(salt);
    if (process.platform !== "win32") {
      expect(statSync(join(globalPath, "salt")).mode & 0o777).toBe(0o600);
    }
  });

  test("allowlist strips unknown fields on load", () => {
    const record = sanitizeGlobalRecord({
      v: 1, id: KEY_A, projectKey: KEY_B, day: "2026-12-16",
      rule: "some-rule", kind: "seen",
      file: "src/secret-path.ts", reason: "because", author: "Someone",
      evidence: "token", remote: "https://github.com/owner/repo",
    });
    expect(record).not.toBeNull();
    expect(JSON.stringify(record)).not.toContain("secret-path");
    expect(JSON.stringify(record)).not.toContain("Someone");
    expect(sanitizeGlobalRecord({ v: 1, id: "nope" })).toBeNull();
  });

  test("project key is stable per remote, salted, and distinct", () => {
    const globalPath = join(tempDir("reflex-global-"), "memory");
    const httpsClone = tempProject({
      ".git/config": '[remote "origin"]\n\turl = https://github.com/Owner/Repo.git\n',
    });
    const sshClone = tempProject({
      ".git/config": '[remote "origin"]\n\turl = git@github.com:owner/repo.git\n',
    });
    const otherRepo = tempProject({
      ".git/config": '[remote "origin"]\n\turl = https://github.com/owner/other.git\n',
    });
    const global = GlobalMemoryStore.open(globalPath);
    expect(global.projectKey(httpsClone)).toBeNull(); // no salt before first write
    const key = global.projectKeyForWrite(httpsClone);
    expect(global.projectKey(sshClone)).toBe(key);
    expect(global.projectKey(otherRepo)).not.toBe(key);
    expect(global.projectKey(tempProject())).not.toBe(key);
    // A different salt yields a different key for the same repo.
    const otherGlobal = GlobalMemoryStore.open(join(tempDir("reflex-global-"), "memory"));
    expect(otherGlobal.projectKeyForWrite(httpsClone)).not.toBe(key);
    expect(normalizeRemoteUrl("https://user:pass@GitHub.com/Owner/Repo.git"))
      .toBe("github.com/owner/repo");
  });
});

describe("bounded transfer", () => {
  const config = resolveMemoryConfig(
    { crossProject: true, rankingInfluence: 2, globalInfluence: 5 },
    {},
  );
  const target = finding("reliability-empty-catch", "reliability", "src/a.ts");

  test("global adjustment is capped at half the local cap", () => {
    const records = Array.from({ length: 20 }, (_, i) =>
      globalRecord(i % 2 ? KEY_A : KEY_B, target.rule, "verified-resolved"));
    const adjustment = globalRankingAdjustment(
      records, target, config, KEY_D, 0, new Date(),
    );
    expect(adjustment).toBeGreaterThan(0);
    expect(adjustment).toBeLessThanOrEqual(1); // half of rankingInfluence 2
  });

  test("local evidence dominates transferred history", () => {
    const wide = resolveMemoryConfig(
      { crossProject: true, rankingInfluence: 4, globalInfluence: 2 }, {},
    );
    const records = [globalRecord(KEY_A, target.rule, "verified-resolved")];
    const fresh = globalRankingAdjustment(records, target, wide, KEY_D, 0, new Date());
    const seasoned = globalRankingAdjustment(records, target, wide, KEY_D, 3, new Date());
    expect(fresh).toBeGreaterThan(0);
    expect(seasoned).toBeLessThan(fresh);
    expect(seasoned).toBeCloseTo(fresh / 4, 10);
  });

  test("decay halves after the window and zeroes after twice it", () => {
    const now = new Date("2026-12-16T00:00:00Z");
    const day = (daysAgo: number) =>
      new Date(now.getTime() - daysAgo * 86_400_000).toISOString().slice(0, 10);
    const wide = resolveMemoryConfig(
      { crossProject: true, rankingInfluence: 4, globalInfluence: 2 }, {},
    );
    const at = (daysAgo: number) =>
      globalRankingAdjustment(
        [globalRecord(KEY_A, target.rule, "verified-resolved", { day: day(daysAgo) })],
        target, wide, KEY_D, 0, now,
      );
    expect(at(10)).toBeGreaterThan(0);
    expect(at(200)).toBeCloseTo(at(10) / 2, 10);
    expect(at(400)).toBe(0);
  });

  test("conflicting projects shrink the transfer toward zero", () => {
    const resolvedOnly = Array.from({ length: 4 }, () =>
      globalRecord(KEY_A, target.rule, "verified-resolved"));
    const conflicted = [
      ...resolvedOnly,
      ...Array.from({ length: 4 }, () =>
        globalRecord(KEY_B, target.rule, "rejected", { reasonClass: "user-declined" })),
    ];
    const positive = globalRankingAdjustment(resolvedOnly, target, config, KEY_D, 0, new Date());
    const cancelled = globalRankingAdjustment(conflicted, target, config, KEY_D, 0, new Date());
    expect(positive).toBeGreaterThan(0);
    expect(Math.abs(cancelled)).toBeLessThan(Math.abs(positive));
  });

  test("own contributions do not transfer back", () => {
    const records = [globalRecord(KEY_D, target.rule, "verified-resolved")];
    expect(globalRankingAdjustment(records, target, config, KEY_D, 0, new Date())).toBe(0);
  });
});

describe("suppression suggestions", () => {
  function seedDeclines(globalPath: string, projects: string[], rule: string) {
    const global = GlobalMemoryStore.open(globalPath);
    global.append(projects.map((key) =>
      globalRecord(key, rule, "rejected", { reasonClass: "user-declined" })));
  }

  test("threshold, critical exclusion, dismissal, gate untouched", () => {
    const globalPath = join(tempDir("reflex-global-"), "memory");
    seedDeclines(globalPath, [KEY_A, KEY_B], "reliability-empty-catch");
    const project = tempProject({
      "src/a.ts": "try { work(); } catch {}\n",
    });
    const store = openCross(project, globalPath);
    const sensed = senseProject(project);
    const emptyCatch = sensed.findings.filter((f) => f.rule === "reliability-empty-catch");
    expect(emptyCatch.length).toBeGreaterThan(0);
    expect(store.suggestions(sensed.findings)).toEqual([]); // 2 < threshold 3

    seedDeclines(globalPath, [KEY_C], "reliability-empty-catch");
    seedDeclines(globalPath, [KEY_A, KEY_B, KEY_C], "dangerous-eval");
    const reopened = openCross(project, globalPath);
    const suggestions = reopened.suggestions([
      ...sensed.findings,
      finding("dangerous-eval", "security", "src/b.ts", "critical"),
    ]);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].rule).toBe("reliability-empty-catch");
    expect(suggestions[0].projects).toBe(3);
    expect(suggestions[0].command).toContain("reflex memory suppress reliability-empty-catch");

    // The gate and score are identical with and without suggestions.
    const withCross = applyMemoryToResult(project, senseProject(project), {
      config: { crossProject: true, globalPath },
    });
    const withoutCross = applyMemoryToResult(project, senseProject(project), {
      config: { crossProject: false, globalPath },
    });
    expect(withCross.memory.suggestions).toHaveLength(1);
    expect(withCross.score).toBe(withoutCross.score);
    expect(exitCodeForFindings(withCross.findings))
      .toBe(exitCodeForFindings(withoutCross.findings));
    expect(withCross.findings.length).toBe(withoutCross.findings.length);

    reopened.dismissSuggestion("reliability-empty-catch");
    expect(reopened.suggestions(sensed.findings)).toEqual([]);
    // Dismissal persists across reopen.
    expect(openCross(project, globalPath).suggestions(sensed.findings)).toEqual([]);
  });

  test("already suppressed locally means no suggestion", () => {
    const globalPath = join(tempDir("reflex-global-"), "memory");
    seedDeclines(globalPath, [KEY_A, KEY_B, KEY_C], "reliability-empty-catch");
    const project = tempProject();
    const store = openCross(project, globalPath);
    store.suppress({
      targetType: "rule", target: "reliability-empty-catch", reason: "reviewed",
    });
    const target = finding("reliability-empty-catch", "reliability", "src/a.ts");
    expect(store.suggestions([target])).toEqual([]);
  });
});

describe("global surfaces and failure modes", () => {
  test("forget-project removes only this project; forget removes all", () => {
    const globalPath = join(tempDir("reflex-global-"), "memory");
    const projectA = tempProject();
    const projectB = tempProject();
    const target = finding("reliability-empty-catch", "reliability", "src/a.ts");
    const storeA = openCross(projectA, globalPath);
    storeA.appendOutcome(outcome("seen", target));
    const storeB = openCross(projectB, globalPath);
    storeB.appendOutcome(outcome("seen", target));

    const global = GlobalMemoryStore.open(globalPath);
    expect(global.records).toHaveLength(2);
    const keyA = global.projectKey(projectA);
    expect(keyA).not.toBeNull();
    expect(global.forgetProject(keyA as string)).toBe(1);
    expect(GlobalMemoryStore.open(globalPath).records).toHaveLength(1);
    global.forget();
    expect(existsSync(globalPath)).toBe(false);
  });

  test("corrupt global lines are skipped, never crash", () => {
    const globalPath = join(tempDir("reflex-global-"), "memory");
    const global = GlobalMemoryStore.open(globalPath);
    global.append([globalRecord(KEY_A, "reliability-empty-catch", "seen")]);
    appendFileSync(join(globalPath, "aggregates.jsonl"), "not json at all\n{\"v\":9}\n");
    const project = tempProject();
    const store = openCross(project, globalPath);
    expect(store.crossProjectStatus().globalCorruptLines).toBe(2);
    expect(store.crossProjectStatus().globalRecords).toBe(1);
    const target = finding("reliability-empty-catch", "reliability", "src/a.ts");
    expect(store.rankingAdjustment(target)).toBe(0);
  });

  test("contribution failure warns and never fails check", () => {
    const blocker = join(tempDir("reflex-global-"), "a-file");
    writeFileSync(blocker, "not a directory");
    const globalPath = join(blocker, "memory");
    const project = tempProject({ "src/a.ts": "try { work(); } catch {}\n" });
    const result = applyMemoryToResult(project, senseProject(project), {
      config: { crossProject: true, globalPath },
    });
    expect(result.findings.length).toBeGreaterThan(0);
    expect(result.memory.crossProject.enabled).toBe(true);
    expect(result.memory.crossProject.contributionWarning).toBeTruthy();
  });

  test("specialist digest carries one bounded global line", () => {
    const globalPath = join(tempDir("reflex-global-"), "memory");
    const global = GlobalMemoryStore.open(globalPath);
    global.append([
      globalRecord(KEY_A, "reliability-empty-catch", "verified-resolved"),
      globalRecord(KEY_B, "reliability-empty-catch", "rejected", {
        reasonClass: "reviewer-veto",
      }),
    ]);
    const project = tempProject();
    const store = openCross(project, globalPath);
    const target = finding("reliability-empty-catch", "reliability", "src/a.ts");
    const digest = store.digest("reliability", [target], 1200);
    expect(digest).toContain("Cross-project history");
    expect(digest).toContain("precision 0.50");
    expect(digest.length).toBeLessThanOrEqual(1200);
    expect(store.renderDigest()).toContain("Cross-project learning (opt-in)");
  });

  test("three projects teach a fourth; an opted-out project sees nothing", () => {
    const globalPath = join(tempDir("reflex-global-"), "memory");
    const target = finding("reliability-empty-catch", "reliability", "src/a.ts");
    for (let i = 0; i < 3; i += 1) {
      const contributor = openCross(tempProject(), globalPath);
      contributor.decline(target, "reviewed, intentional");
    }
    const recordsBefore = GlobalMemoryStore.open(globalPath).records.length;
    expect(recordsBefore).toBe(3);

    const fresh = openCross(tempProject(), globalPath);
    const suggestions = fresh.suggestions([target]);
    expect(suggestions).toHaveLength(1);
    expect(fresh.rankingAdjustment(target)).toBeLessThan(0);

    const optedOut = MemoryStore.open(tempProject(), {
      env: {},
      config: { globalPath },
    });
    expect(optedOut.suggestions([target])).toEqual([]);
    expect(optedOut.rankingAdjustment(target)).toBe(0);
    optedOut.decline(target, "local only");
    expect(GlobalMemoryStore.open(globalPath).records).toHaveLength(recordsBefore);
  });
});
