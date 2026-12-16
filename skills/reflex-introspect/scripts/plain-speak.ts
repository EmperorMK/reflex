#!/usr/bin/env bun
/**
 * Reflex Plain Speak - Beginner-friendly metric explanations.
 */

export const METRIC_EXPLANATIONS: Record<string, string[]> = {
  security: [
    "Security findings: hardcoded secrets and dangerous code patterns found by deterministic detectors.",
    "Evidence is redacted. Critical and high findings fail reflex check.",
  ],
  correctness: [
    "Correctness findings: TypeScript compiler diagnostics when tsc is available, plus any-density heuristics.",
    "Unmeasured when there is no tsconfig or no local typescript package.",
  ],
  reliability: [
    "Reliability findings: empty catch blocks and branch-density heuristics.",
    "Heuristics are labelled; they point at where untested paths hide.",
  ],
  maintainability: [
    "Maintainability findings: TODO/FIXME markers, long files, and deep nesting heuristics.",
  ],
  dependencies: [
    "Dependency findings: offline risk only, such as missing lockfiles, unpinned ranges, remote URLs, and install scripts.",
    "No CVE database is consulted, so known-vulnerability coverage is unmeasured.",
  ],
  tests: [
    "Test findings: untested source files by name pairing, empty test files, and skipped tests.",
  ],
  typeSafety: [
    "Type safety: how well TypeScript knows what your variables are.",
    "Higher is better. Add type annotations, avoid any, enable strict mode.",
  ],
  testCoverage: [
    "Test coverage: how much of your code runs during tests.",
    "Higher is better. Write tests for each function and for error paths.",
  ],
  codeComplexity: [
    "Code complexity: how many paths run through your functions.",
    "Lower is better. Break big functions into smaller ones.",
  ],
  securityVulns: [
    "Security vulnerabilities: known holes in code and dependencies.",
    "Lower is better. Zero is the target.",
  ],
  dependencyHealth: [
    "Dependency health: whether packages are present and current.",
    "Higher is better. Update outdated packages deliberately, with tests.",
  ],
  codeConsistency: [
    "Code consistency: style and lint hygiene.",
    "Higher is better. Configure a linter and fix what it reports.",
  ],
  buildPerformance: [
    "Build performance: how long a build takes.",
    "Reflex does not run your build during analysis, so build performance is not measured.",
  ],
};

export function explainMetric(name: string): string[] {
  return (
    METRIC_EXPLANATIONS[name] ?? [
      `${name} is a Reflex code health metric.`,
      `Known metrics: ${Object.keys(METRIC_EXPLANATIONS).join(", ")}`,
    ]
  );
}

if (import.meta.main) {
  const metric = process.argv[2] ?? "";
  if (!metric || metric === "--help" || metric === "-h") {
    console.log("Usage: reflex explain <metric>");
    console.log(`Metrics: ${Object.keys(METRIC_EXPLANATIONS).join(", ")}`);
    process.exit(metric ? 0 : 1);
  }
  for (const line of explainMetric(metric)) console.log(line);
}
