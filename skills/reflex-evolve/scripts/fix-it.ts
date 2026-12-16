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
import { sortFindings, type Finding } from "../../reflex-core/scripts/findings.ts";

export interface Recommendation {
  metric: string;
  severity: "low" | "medium" | "high";
  advice: string;
}

/** Recommendations are the top findings themselves, severity-ordered. */
export function recommendationsFor(findings: Finding[]): Recommendation[] {
  return sortFindings(findings)
    .filter((f) => f.severity !== "info")
    .slice(0, 10)
    .map((f) => ({
      metric: f.category,
      severity: f.severity === "critical" || f.severity === "high" ? "high"
        : f.severity === "medium" ? "medium" : "low",
      advice: `${f.file}:${f.line} [${f.rule}] ${f.message}${f.fixHint ? ` Fix: ${f.fixHint}` : ""}`,
    }));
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
    score: number | null;
    weakestMetric: string;
    findings: Finding[];
  };
  const recommendations = recommendationsFor(scorecard.findings);

  if (values.json) {
    console.log(JSON.stringify({ scorecard, recommendations, applied: [] }, null, 2));
    return;
  }

  console.log("\nReflex Fix It (report-only)\n");
  console.log(`Score (measured categories): ${scorecard.score === null ? "not measured" : `${scorecard.score}/100`}`);
  console.log(`Weakest measured category: ${scorecard.weakestMetric}\n`);
  if (recommendations.length === 0) {
    console.log("No recommendations. No actionable findings from measured detectors.");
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
