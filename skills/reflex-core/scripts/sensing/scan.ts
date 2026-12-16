/**
 * Per-file scan: secrets, dangerous patterns, markers, skipped tests,
 * heuristics, empty test files.
 */
import { extname } from "node:path";
import { makeFinding } from "../findings.ts";
import type { Finding } from "../findings.ts";
import { dangerousHits } from "./dangerous.ts";
import { heuristicFindings } from "./heuristics.ts";
import { secretHits } from "./secrets.ts";
import type { ScannedFile } from "./types.ts";
import { CODE_EXTS, isFixturePath, isTestPath } from "./walker.ts";

/** Scan one file's text for secret, dangerous-pattern, and marker findings. Exported for tests. */
export function scanText(rel: string, content: string): Finding[] {
  const file: ScannedFile = {
    rel,
    abs: rel,
    content,
    lines: content.split("\n"),
    isCode: CODE_EXTS.has(extname(rel.toLowerCase())),
    isTest: isTestPath(rel),
    isFixture: isFixturePath(rel),
  };
  return scanFile(file);
}

export function scanFile(file: ScannedFile): Finding[] {
  const findings: Finding[] = [];
  let todoSeen = 0;
  file.lines.forEach((line, index) => {
    const lineNumber = index + 1;
    for (const hit of [...secretHits(file, line), ...dangerousHits(file, line)]) {
      findings.push(makeFinding({ ...hit, file: file.rel, line: lineNumber }));
    }
    if (file.isCode) {
      const marker = /\b(TODO|FIXME|HACK|XXX)\b[:\s]?(.*)$/.exec(line);
      if (marker && todoSeen < 50) {
        todoSeen += 1;
        findings.push(makeFinding({
          rule: `marker-${marker[1].toLowerCase()}`,
          category: "maintainability",
          severity: marker[1] === "TODO" ? "info" : "low",
          file: file.rel,
          line: lineNumber,
          column: marker.index + 1,
          message: `${marker[1]} marker${marker[2].trim() ? `: ${marker[2].trim().slice(0, 80)}` : ""}`,
          evidence: line.trim().slice(0, 120),
          confidence: "high",
          source: "markers",
        }));
      }
      if (file.isTest) {
        const skipped = /\b(?:describe|it|test)\.skip\s*\(|\b(?:xit|xtest|xdescribe)\s*\(/.exec(line);
        if (skipped) {
          findings.push(makeFinding({
            rule: "tests-skipped",
            category: "tests",
            severity: "medium",
            file: file.rel,
            line: lineNumber,
            column: skipped.index + 1,
            message: "Skipped test: coverage that looks present but never runs",
            evidence: line.trim().slice(0, 120),
            confidence: "high",
            source: "test-signals",
            fixHint: "Fix and unskip the test, or delete it so the gap is visible.",
          }));
        }
      }
    }
  });

  if (file.isCode && !file.isTest) {
    findings.push(...heuristicFindings(file));
  }
  if (file.isTest && file.isCode && !/\b(?:describe|it|test)\s*\(/.test(file.content)) {
    findings.push(makeFinding({
      rule: "tests-empty-file",
      category: "tests",
      severity: "low",
      file: file.rel,
      line: 1,
      message: "Test file contains no test cases",
      evidence: `${file.lines.length} lines, no describe/it/test calls`,
      confidence: "high",
      source: "test-signals",
      fixHint: "Add real assertions or remove the empty test file.",
    }));
  }
  return findings;
}
