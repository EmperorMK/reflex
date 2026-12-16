#!/usr/bin/env bun
/**
 * Reflex Introspect - read-only code health scorecard.
 *
 * Phase 0 safety: analyzing a project never executes its code. No build,
 * audit, or test scripts from the target are run. Metrics that would
 * require executing target code are reported as unmeasured and excluded
 * from the composite instead of being invented. Real detector-based
 * sensing is Phase 1.
 */

import { parseArgs } from "node:util";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cloneGitHubRepo, isGitHubRef, type ClonedRepo } from "../../reflex-core/scripts/safety.ts";

export interface MetricResult {
  name: string;
  value: number;
  target: number;
  weight: number;
  status: string;
  score: number;
  details: string;
  measured: boolean;
}

const THRESHOLDS: Record<string, { target: number; weight: number; warning: number; critical: number }> = {
  typeSafety: { target: 90, weight: 0.16, warning: 70, critical: 50 },
  testCoverage: { target: 80, weight: 0.18, warning: 60, critical: 40 },
  codeComplexity: { target: 15, weight: 0.14, warning: 20, critical: 30 },
  securityVulns: { target: 0, weight: 0.16, warning: 1, critical: 5 },
  dependencyHealth: { target: 100, weight: 0.12, warning: 70, critical: 50 },
  codeConsistency: { target: 95, weight: 0.12, warning: 80, critical: 60 },
  buildPerformance: { target: 0, weight: 0.12, warning: 0, critical: 0 },
};

function readJsonLoose(path: string): Record<string, unknown> | null {
  try {
    const raw = readFileSync(path, "utf-8")
      .replace(/\/\/.*$/gm, "")
      .replace(/,\s*([}\]])/g, "$1");
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function measureTypeSafety(project: string): { value: number; details: string; measured: boolean } {
  const tsconfigPath = resolve(project, "tsconfig.json");
  if (!existsSync(tsconfigPath)) {
    return { value: 0, details: "No tsconfig.json found", measured: true };
  }
  const tsconfig = readJsonLoose(tsconfigPath);
  if (!tsconfig) return { value: 0, details: "tsconfig.json is not parseable", measured: true };
  const options = (tsconfig.compilerOptions ?? {}) as Record<string, unknown>;
  let score = 50;
  if (options.strict) score += 20;
  if (options.strictNullChecks) score += 10;
  if (options.noImplicitAny) score += 10;
  if (options.strictFunctionTypes) score += 5;
  if (options.noUnusedLocals) score += 5;
  return {
    value: Math.min(score, 100),
    details: `strict: ${options.strict ? "yes" : "no"}, noImplicitAny: ${options.noImplicitAny ? "yes" : "no"}`,
    measured: true,
  };
}

function measureTestCoverage(project: string): { value: number; details: string; measured: boolean } {
  const coveragePath = resolve(project, "coverage/coverage-summary.json");
  if (!existsSync(coveragePath)) {
    return {
      value: 0,
      details: "No coverage report found; tests are not executed during analysis",
      measured: false,
    };
  }
  const coverage = readJsonLoose(coveragePath) as
    | { total?: { lines?: { pct?: number } }; percentage?: number }
    | null;
  const linePct = coverage?.total?.lines?.pct ?? coverage?.percentage ?? 0;
  return { value: linePct, details: `Lines: ${linePct}% (from existing coverage report)`, measured: true };
}

function countLoc(project: string): number {
  let loc = 0;
  const skip = new Set(["node_modules", ".git", "dist", "build", "coverage"]);
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (skip.has(entry)) continue;
      const full = join(dir, entry);
      let stat;
      try {
        stat = statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) walk(full);
      else if (/\.(ts|tsx|js|jsx)$/.test(entry)) {
        try {
          loc += readFileSync(full, "utf-8").split("\n").length;
        } catch {
          // unreadable file, skip
        }
      }
    }
  };
  walk(project);
  return loc;
}

function measureCodeComplexity(project: string): { value: number; details: string; measured: boolean } {
  const loc = countLoc(project);
  const estimated = Math.round(loc / 500);
  return {
    value: estimated,
    details: `Heuristic estimate ${estimated} from ${loc} LOC; real complexity analysis is Phase 1`,
    measured: true,
  };
}

function measureDependencyHealth(project: string): { value: number; details: string; measured: boolean } {
  const packagePath = resolve(project, "package.json");
  if (!existsSync(packagePath)) {
    return { value: 0, details: "No package.json; dependency health not measured", measured: false };
  }
  const pkg = readJsonLoose(packagePath);
  if (!pkg) return { value: 0, details: "package.json is not parseable", measured: true };
  const deps = {
    ...((pkg.dependencies as Record<string, string> | undefined) ?? {}),
    ...((pkg.devDependencies as Record<string, string> | undefined) ?? {}),
  };
  const unpinned = Object.values(deps).filter((v) => v === "latest" || v === "*").length;
  const value = unpinned === 0 ? 100 : Math.max(0, 100 - unpinned * 20);
  return {
    value,
    details: `${Object.keys(deps).length} dependencies, ${unpinned} unpinned (latest/*)`,
    measured: true,
  };
}

function measureCodeConsistency(project: string): { value: number; details: string; measured: boolean } {
  const configs = [
    "eslint.config.js", "eslint.config.mjs", "eslint.config.ts",
    ".eslintrc", ".eslintrc.json", ".eslintrc.js", "biome.json", "biome.jsonc",
  ];
  const found = configs.find((c) => existsSync(resolve(project, c)));
  if (!found) {
    return { value: 50, details: "No linter configuration found", measured: true };
  }
  return {
    value: 90,
    details: `Linter configured (${found}); lint is not executed during analysis`,
    measured: true,
  };
}

function calculateScore(
  metric: string,
  value: number,
  threshold: (typeof THRESHOLDS)[string],
): { score: number; status: string } {
  if (metric === "codeComplexity" || metric === "securityVulns") {
    if (value <= threshold.target) return { score: 100, status: "healthy" };
    if (value <= threshold.warning) return { score: 80, status: "warning" };
    if (value <= threshold.critical) return { score: 50, status: "critical" };
    return { score: 30, status: "critical" };
  }
  if (value >= threshold.target) return { score: 100, status: "healthy" };
  if (value >= threshold.warning) return { score: 80, status: "warning" };
  if (value >= threshold.critical) return { score: 50, status: "critical" };
  return { score: 30, status: "critical" };
}

export function introspectProject(projectPath: string, targetMetric?: string) {
  const measurements: Record<string, () => { value: number; details: string; measured: boolean }> = {
    typeSafety: () => measureTypeSafety(projectPath),
    testCoverage: () => measureTestCoverage(projectPath),
    codeComplexity: () => measureCodeComplexity(projectPath),
    securityVulns: () => ({
      value: 0,
      details: "Not measured in Phase 0: running audit tooling in the target is disabled; real scanning is Phase 1",
      measured: false,
    }),
    dependencyHealth: () => measureDependencyHealth(projectPath),
    codeConsistency: () => measureCodeConsistency(projectPath),
    buildPerformance: () => ({
      value: 0,
      details: "Not measured in Phase 0: target build scripts are never executed during analysis",
      measured: false,
    }),
  };

  const metrics: MetricResult[] = [];
  let totalWeight = 0;
  let weightedScore = 0;
  for (const [name, measure] of Object.entries(measurements)) {
    if (targetMetric && name !== targetMetric) continue;
    const threshold = THRESHOLDS[name];
    const { value, details, measured } = measure();
    const { score, status } = measured
      ? calculateScore(name, value, threshold)
      : { score: 0, status: "unmeasured" };
    metrics.push({
      name, value, target: threshold.target, weight: threshold.weight,
      status, score, details, measured,
    });
    if (measured) {
      totalWeight += threshold.weight;
      weightedScore += score * threshold.weight;
    }
  }
  const compositeScore = totalWeight > 0 ? Math.round(weightedScore / totalWeight) : 0;
  const measuredMetrics = metrics.filter((m) => m.measured);
  const weakest = measuredMetrics.reduce(
    (min, m) => (m.score < min.score ? m : min),
    measuredMetrics[0] ?? metrics[0],
  );
  return {
    timestamp: new Date().toISOString(),
    project: projectPath,
    metrics,
    compositeScore,
    weakestMetric: weakest?.name ?? "none",
  };
}

function main(): void {
  const { values } = parseArgs({
    options: {
      project: { type: "string", short: "p", default: process.cwd() },
      metric: { type: "string" },
      json: { type: "boolean", default: false },
      output: { type: "string" },
      verbose: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: false,
  });

  if (values.help) {
    console.log(`
Reflex Introspect - read-only code health scorecard

Usage:
  reflex introspect [options]

Options:
  -p, --project <dir>   Target project directory, owner/repo, or GitHub URL
  --metric <name>        Check specific metric only
  --json                 Output as JSON
  --output <file>        Save JSON to file
  --verbose              Show detailed output
  -h, --help             Show this help

Analysis is read-only: target build, audit, and test scripts are never
executed. Metrics that would require execution are reported unmeasured.
`);
    return;
  }

  const outputJson = values.json as boolean;
  let projectArg = values.project as string;
  let cloned: ClonedRepo | null = null;

  try {
    if (isGitHubRef(projectArg)) {
      if (!outputJson) console.error(`Fetching ${projectArg} from GitHub (read-only clone)...`);
      cloned = cloneGitHubRepo(projectArg);
      projectArg = cloned.dir;
    }
    const projectPath = resolve(projectArg);
    if (!existsSync(projectPath)) {
      console.error(`Project not found: ${projectPath}`);
      process.exitCode = 1;
      return;
    }
    const result = introspectProject(projectPath, values.metric as string | undefined);

    if (outputJson) {
      const output = JSON.stringify(result, null, 2);
      if (values.output) writeFileSync(values.output as string, output);
      console.log(output);
    } else {
      console.log("\n========================================");
      console.log("  REFLEX INTROSPECTION SCORECARD");
      console.log("========================================");
      for (const m of result.metrics) {
        const icon = !m.measured ? "[SKIP]" : m.status === "healthy" ? "[OK]" : m.status === "warning" ? "[WARN]" : "[FAIL]";
        const shown = m.measured ? `${m.score}%` : "unmeasured";
        console.log(`  ${icon} ${m.name.padEnd(18)} ${String(m.value).padStart(6)} -> ${shown}`);
        if (values.verbose) console.log(`       ${m.details}`);
      }
      console.log("----------------------------------------");
      console.log(`  COMPOSITE (measured metrics): ${result.compositeScore}/100`);
      console.log(`  WEAKEST: ${result.weakestMetric}`);
      console.log("========================================\n");
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  } finally {
    cloned?.cleanup();
  }
}

if (import.meta.main) main();
