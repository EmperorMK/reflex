/**
 * Reflex sensing engine (Phase 1): real, deterministic detectors.
 *
 * Read-only and offline. Detectors never execute target project code,
 * never touch the network, and stay inside the project root. The only
 * external process is the TypeScript compiler (tsc --noEmit) when the
 * target has a tsconfig and typescript is available locally; that runs
 * the compiler, not target code, with a secret-scrubbed environment.
 *
 * Honesty rules:
 * - Anything not measured is listed in `unmeasured` with a reason.
 * - No CVE database is consulted, so dependency findings cover only
 *   offline-observable risk (lockfile, ranges, URLs, install scripts).
 * - Heuristic signals are labelled as heuristics with low or medium
 *   confidence. There are no invented metric constants.
 *
 * Phase 3 split: detector implementations live in ./sensing/ (walker,
 * secrets, dangerous, scan, heuristics, dependencies, typescript,
 * test-signals, types). This file is the orchestrator and re-export
 * surface; existing imports keep working unchanged.
 */

import { resolve } from "node:path";
import {
  CATEGORIES,
  computeScore,
  dedupeFindings,
  sortFindings,
  summarizeFindings,
  type Category,
  type Finding,
} from "./findings.ts";
import { dependencyFindings } from "./sensing/dependencies.ts";
import { scanFile } from "./sensing/scan.ts";
import { testSignalFindings } from "./sensing/test-signals.ts";
import { typescriptFindings } from "./sensing/typescript.ts";
import type {
  CategoryMetric,
  SenseOptions,
  SensingResult,
  SensingSummary,
  Unmeasured,
} from "./sensing/types.ts";
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_FILES,
  walkProject,
} from "./sensing/walker.ts";

export { dependencyFindings } from "./sensing/dependencies.ts";
export { scanText } from "./sensing/scan.ts";
export { parseTscDiagnostics } from "./sensing/typescript.ts";
export type {
  CategoryMetric,
  SenseOptions,
  SensingResult,
  SensingSummary,
  Unmeasured,
} from "./sensing/types.ts";

export function senseProject(rootInput: string, options: SenseOptions = {}): SensingResult {
  const root = resolve(rootInput);
  const wanted = options.categories ? new Set(options.categories) : null;
  const wants = (category: Category): boolean => wanted === null || wanted.has(category);

  const { files, skippedFiles, truncated } = walkProject(
    root,
    options.maxFiles ?? DEFAULT_MAX_FILES,
    options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
  );

  let findings: Finding[] = [];
  for (const file of files) findings.push(...scanFile(file));

  const measured = new Set<Category>();
  const unmeasured: Unmeasured[] = [];
  const codeFiles = files.filter((f) => f.isCode);

  if (files.length > 0) measured.add("security");
  else unmeasured.push({ category: "security", detector: "secrets", reason: "No scannable files found" });

  if (codeFiles.length > 0) {
    measured.add("reliability");
    measured.add("maintainability");
  } else {
    unmeasured.push({ category: "reliability", detector: "heuristics", reason: "No code files found" });
    unmeasured.push({ category: "maintainability", detector: "markers", reason: "No code files found" });
  }

  const hasTypeScriptFiles = files.some((f) => /\.(ts|tsx)$/.test(f.rel));
  if (wants("correctness")) {
    if (options.runTypecheck === false) {
      unmeasured.push({ category: "correctness", detector: "typescript", reason: "Typecheck disabled by caller" });
    } else {
      const ts = typescriptFindings(root, hasTypeScriptFiles);
      findings.push(...ts.findings);
      if (ts.measured) measured.add("correctness");
      else unmeasured.push({ category: "correctness", detector: "typescript", reason: ts.reason ?? "not measured" });
    }
  }

  if (wants("dependencies")) {
    const deps = dependencyFindings(root);
    findings.push(...deps.findings);
    if (deps.measured) measured.add("dependencies");
    else unmeasured.push({ category: "dependencies", detector: "dependencies", reason: deps.reason ?? "not measured" });
    unmeasured.push({
      category: "dependencies",
      detector: "cve-database",
      reason: "No offline CVE database; known-vulnerability coverage is not measured",
    });
  }

  const testSignals = testSignalFindings(files);
  if (wants("tests")) {
    findings.push(...testSignals.findings);
    if (testSignals.sourceCount > 0) measured.add("tests");
    else unmeasured.push({ category: "tests", detector: "test-signals", reason: "No source files found" });
  }

  unmeasured.push({
    category: "reliability",
    detector: "runtime-analysis",
    reason: "No runtime or dynamic analysis in Phase 1; target code is never executed",
  });

  findings = sortFindings(dedupeFindings(findings));
  if (wanted) findings = findings.filter((f) => wanted.has(f.category));
  const measuredList = CATEGORIES.filter((c) => measured.has(c) && wants(c));
  const score = computeScore(findings, measuredList);
  const summary: SensingSummary = {
    ...summarizeFindings(findings),
    scannedFiles: files.length,
    skippedFiles,
    truncated,
    linesOfCode: codeFiles.reduce((sum, f) => sum + f.lines.length, 0),
    sourceFiles: testSignals.sourceCount,
    testFiles: testSignals.testCount,
    testFileRatio: testSignals.ratio,
    todoCount: findings.filter((f) => f.rule.startsWith("marker-")).length,
  };

  const metrics: CategoryMetric[] = CATEGORIES.map((category) => {
    const inCategory = findings.filter((f) => f.category === category);
    const isMeasured = measuredList.includes(category);
    const categoryScore = isMeasured ? (computeScore(inCategory, [category]) ?? 0) : 0;
    return {
      name: category,
      value: inCategory.length,
      target: 0,
      weight: 1,
      status: !isMeasured ? "unmeasured" : inCategory.some((f) => f.severity === "critical" || f.severity === "high")
        ? "critical"
        : inCategory.length > 0 ? "warning" : "healthy",
      score: categoryScore,
      details: isMeasured
        ? `${inCategory.length} findings in ${category}`
        : "Not measured; see unmeasured list",
      measured: isMeasured,
    };
  });
  const measuredMetrics = metrics.filter((m) => m.measured);
  const weakest = measuredMetrics.reduce<CategoryMetric | null>(
    (min, m) => (min === null || m.score < min.score ? m : min),
    null,
  );

  return {
    project: root,
    findings,
    summary,
    measured: measuredList,
    unmeasured: unmeasured.filter((u) => wants(u.category)),
    score,
    compositeScore: score ?? 0,
    metrics,
    weakestMetric: weakest?.name ?? "none",
  };
}
