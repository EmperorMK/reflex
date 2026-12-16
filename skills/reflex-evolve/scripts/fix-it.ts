#!/usr/bin/env bun
/**
 * Reflex Fix It - report-first issue finder.
 *
 * Phase 0 safety: default is report-only. This script never runs
 * package managers, formatters, or linters with write flags against
 * your project. The old "safe" mode ran npm audit fix --force,
 * bun update, prettier --write ., and eslint --fix with no backup;
 * all of that is removed. Recommendations are printed for you to run
 * deliberately, or handled by the Phase 2 patch loop with backups
 * and verification.
 */

import { parseArgs } from "node:util";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { runBunScript } from "../../reflex-core/scripts/safety.ts";

interface ScorecardMetric {
  name: string;
  value: number;
  score: number;
  measured: boolean;
  details: string;
}

export interface Recommendation {
  metric: string;
  severity: "low" | "medium" | "high";
  advice: string;
}

export function recommendationsFor(metrics: ScorecardMetric[]): Recommendation[] {
  const recommendations: Recommendation[] = [];
  const byName = new Map(metrics.map((m) => [m.name, m]));

  const consistency = byName.get("codeConsistency");
  if (consistency?.measured && consistency.score < 100) {
    recommendations.push({
      metric: "codeConsistency",
      severity: "medium",
      advice: "Configure a linter and run it yourself with its fix flag after reviewing what it changes. Reflex will not run it for you in Phase 0.",
    });
  }

  const typeSafety = byName.get("typeSafety");
  if (typeSafety?.measured && typeSafety.value < 95) {
    recommendations.push({
      metric: "typeSafety",
      severity: "high",
      advice: "Run your typechecker (for example: bun run typecheck) and fix reported errors. Tighten tsconfig strict flags gradually.",
    });
  }

  const deps = byName.get("dependencyHealth");
  if (deps?.measured && deps.value < 100) {
    recommendations.push({
      metric: "dependencyHealth",
      severity: "high",
      advice: "Pin unpinned dependencies and review updates manually with tests. Reflex never runs audit fix or update commands for you.",
    });
  }

  const coverage = byName.get("testCoverage");
  if (coverage && !coverage.measured) {
    recommendations.push({
      metric: "testCoverage",
      severity: "medium",
      advice: "No coverage report found. Run your test suite with coverage yourself so Reflex can read the report.",
    });
  }

  return recommendations;
}

function main(): void {
  const { values } = parseArgs({
    options: {
      project: { type: "string", short: "p", default: "." },
      "dry-run": { type: "boolean", default: true },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: false,
  });

  if (values.help) {
    console.log(`
Reflex Fix It - report-first issue finder

Usage:
  reflex fix [--project <dir>] [--json]

Report-only: analyzes the project read-only and prints recommendations.
It does not modify files, update packages, or run formatters/linters.
Automatic patching with backups and verification is the Phase 2 loop;
use reflex evolve --prescription <file> for proposal-based changes.
`);
    return;
  }

  const projectPath = resolve(values.project as string);
  if (!existsSync(projectPath)) {
    console.error(`Project not found: ${projectPath}`);
    process.exitCode = 1;
    return;
  }

  const introspectScript = resolve(
    dirname(import.meta.path),
    "../../reflex-introspect/scripts/introspect.ts",
  );
  const result = runBunScript(introspectScript, ["--project", projectPath, "--json"]);
  if (result.status !== 0) {
    console.error(`Introspect failed: ${result.stderr.trim()}`);
    process.exitCode = 1;
    return;
  }

  const scorecard = JSON.parse(result.stdout) as {
    compositeScore: number;
    weakestMetric: string;
    metrics: ScorecardMetric[];
  };
  const recommendations = recommendationsFor(scorecard.metrics);

  if (values.json) {
    console.log(JSON.stringify({ scorecard, recommendations, applied: [] }, null, 2));
    return;
  }

  console.log("\nReflex Fix It (report-only)\n");
  console.log(`Composite (measured metrics): ${scorecard.compositeScore}/100`);
  console.log(`Weakest measured metric: ${scorecard.weakestMetric}\n`);
  if (recommendations.length === 0) {
    console.log("No recommendations. Measured metrics look healthy.");
  } else {
    console.log("Recommendations (nothing was changed):\n");
    recommendations.forEach((rec, i) => {
      console.log(`  ${i + 1}. [${rec.severity}] ${rec.metric}`);
      console.log(`     ${rec.advice}\n`);
    });
  }
  console.log("For proposal-based changes: reflex prescribe, then reflex evolve (dry-run by default).");
}

if (import.meta.main) main();
