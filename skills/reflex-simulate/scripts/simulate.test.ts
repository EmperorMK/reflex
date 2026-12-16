import { describe, it, expect } from "bun:test";
import {
  parseDiffStats,
  analyzeCodePatterns,
  runSimulations,
  calculateRiskScore,
  generateIssues,
} from "./simulate.ts";

// Rewritten in Phase 0: the old tests mocked child_process with
// undefined vi and tested their own mock. These test the real exported
// functions. Simulation is deterministic now, so equal inputs must
// give equal outputs.
describe("parseDiffStats", () => {
  it("parses a git diff --stat summary", () => {
    const diff =
      " src/index.ts | 2 +-\n src/utils.ts | 10 +++++++---\n 2 files changed, 7 insertions(+), 5 deletions(-)";
    expect(parseDiffStats(diff)).toEqual({ files: 2, added: 7, removed: 5 });
  });

  it("handles insertions-only and empty diffs", () => {
    expect(parseDiffStats(" 1 file changed, 3 insertions(+)")).toEqual({
      files: 1,
      added: 3,
      removed: 0,
    });
    expect(parseDiffStats("")).toEqual({ files: 0, added: 0, removed: 0 });
    expect(parseDiffStats("no summary here")).toEqual({ files: 0, added: 0, removed: 0 });
  });
});

describe("analyzeCodePatterns", () => {
  it("returns no patterns for missing files", () => {
    const { patterns, riskAreas } = analyzeCodePatterns(["does/not/exist.ts"]);
    expect(patterns).toEqual([]);
    expect(riskAreas).toEqual([]);
  });
});

describe("runSimulations", () => {
  it("is deterministic: same input, same output", () => {
    const a = runSimulations(["src/a.ts"], ["any-type-usage", "incomplete-code", "debug-code-leftover"]);
    const b = runSimulations(["src/a.ts"], ["any-type-usage", "incomplete-code", "debug-code-leftover"]);
    expect(a).toEqual(b);
    expect(a.length).toBeGreaterThan(0);
  });

  it("clean patterns pass every scenario", () => {
    const results = runSimulations(["src/a.ts"], []);
    expect(results.every((r) => r.status === "pass")).toBe(true);
  });
});

describe("calculateRiskScore and generateIssues", () => {
  it("perfect score with no scenarios or patterns", () => {
    expect(calculateRiskScore([], [])).toBe(100);
  });

  it("patterns lower the score and produce real issues", () => {
    const patterns = ["unhandled-async-errors", "any-type-usage"];
    expect(calculateRiskScore([], patterns)).toBeLessThan(100);
    const issues = generateIssues([], patterns);
    expect(issues.some((i) => i.title.includes("Async"))).toBe(true);
    expect(issues.some((i) => i.title.includes("any"))).toBe(true);
  });
});
