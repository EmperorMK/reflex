/**
 * Test signals: name-pairing heuristic for untested source files,
 * no-tests and ratio signals.
 */
import { basename } from "node:path";
import { makeFinding } from "../findings.ts";
import type { Finding } from "../findings.ts";
import type { ScannedFile } from "./types.ts";

export function testSignalFindings(files: ScannedFile[]): { findings: Finding[]; ratio: number | null; sourceCount: number; testCount: number } {
  const sourceFiles = files.filter(
    (f) => f.isCode && !f.isTest && !f.isFixture && !f.rel.endsWith(".d.ts"),
  );
  const testFiles = files.filter((f) => f.isCode && f.isTest);
  const testBases = new Set<string>();
  for (const test of testFiles) {
    const base = basename(test.rel).replace(/\.(test|spec)\.[tj]sx?$/, "");
    testBases.add(base);
  }
  const untested = sourceFiles.filter((source) => {
    const base = basename(source.rel).replace(/\.[tj]sx?$/, "");
    if (["index", "main", "config", "types", "mod"].includes(base)) return false;
    return !testBases.has(base);
  });
  const ratio = sourceFiles.length === 0
    ? null
    : (sourceFiles.length - untested.length) / sourceFiles.length;

  const findings: Finding[] = [];
  if (sourceFiles.length > 0 && testFiles.length === 0) {
    findings.push(makeFinding({
      rule: "tests-none-found",
      category: "tests",
      severity: "medium",
      file: untested[0]?.rel ?? sourceFiles[0].rel,
      line: 1,
      message: `No test files found for ${sourceFiles.length} source files (heuristic pairing by file name)`,
      evidence: `${sourceFiles.length} source files, 0 test files`,
      confidence: "medium",
      source: "test-signals",
      fixHint: "Add tests for the riskiest modules first; pairing here is by file name only.",
    }));
  }
  for (const source of untested.slice(0, 10)) {
    findings.push(makeFinding({
      rule: "tests-untested-file",
      category: "tests",
      severity: "low",
      file: source.rel,
      line: 1,
      message: "Heuristic: no test file with a matching name for this source file",
      evidence: `no ${basename(source.rel).replace(/\.[tj]sx?$/, "")}.test.* or .spec.* found`,
      confidence: "medium",
      source: "test-signals",
      fixHint: "Add a matching test file, or confirm coverage lives under a different name.",
    }));
  }
  return { findings, ratio, sourceCount: sourceFiles.length, testCount: testFiles.length };
}
