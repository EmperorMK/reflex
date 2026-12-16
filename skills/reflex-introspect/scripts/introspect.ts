#!/usr/bin/env bun
/**
 * Reflex Introspect / Check - Phase 1 real sensing.
 *
 * Deterministic detectors produce structured findings (see
 * reflex-core/scripts/sensing.ts). Analysis is read-only and offline:
 * target code is never executed, the only subprocess is tsc --noEmit
 * when available, and unmeasured categories are listed with reasons
 * instead of being invented.
 *
 * Exit codes: 0 = no gate failure, 1 = critical/high findings in
 * --gate mode (reflex check), 2 = usage error.
 */

import { parseArgs } from "node:util";
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { cloneGitHubRepo, isGitHubRef, type ClonedRepo } from "../../reflex-core/scripts/safety.ts";
import { senseProject, type SensingResult } from "../../reflex-core/scripts/sensing.ts";
import {
  CATEGORIES,
  exitCodeForFindings,
  formatFindingsReport,
  type Category,
} from "../../reflex-core/scripts/findings.ts";

export type { SensingResult };

/** Legacy Phase 0 metric names mapped to Phase 1 categories. */
const LEGACY_METRIC_CATEGORY: Record<string, Category> = {
  typeSafety: "correctness",
  testCoverage: "tests",
  codeComplexity: "reliability",
  securityVulns: "security",
  dependencyHealth: "dependencies",
  codeConsistency: "maintainability",
};

export function introspectProject(
  projectPath: string,
  targetMetric?: string,
): SensingResult {
  const category = targetMetric
    ? (LEGACY_METRIC_CATEGORY[targetMetric] ??
      (CATEGORIES.includes(targetMetric as Category) ? (targetMetric as Category) : undefined))
    : undefined;
  if (targetMetric && !category) {
    throw new Error(
      `Unknown metric or category: ${targetMetric}. Categories: ${CATEGORIES.join(", ")}`,
    );
  }
  return senseProject(projectPath, category ? { categories: [category] } : {});
}

const HELP = `
Reflex Check / Introspect - deterministic local sensing (Phase 1)

Usage:
  reflex check [path] [options]       Gate mode: exit 1 on critical/high findings
  reflex introspect [options]         Report mode: exit 0 unless usage error

Options:
  -p, --project <dir>   Target project directory, owner/repo, or GitHub URL
  --category <name>     Only this category: ${CATEGORIES.join(", ")}
  --metric <name>       Legacy metric name, mapped to a category
  --json                Output { findings, summary, measured, unmeasured, score }
  --output <file>       Also save JSON output to a file
  --verbose             Show all findings with fix hints
  --gate                Exit 1 when critical/high findings exist
  -h, --help            Show this help

Exit codes: 0 ok, 1 gate failure (critical/high findings), 2 usage error.
Analysis is read-only and offline. Target code is never executed.
`;

function main(): void {
  let values: Record<string, unknown>;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      options: {
        project: { type: "string", short: "p" },
        category: { type: "string" },
        metric: { type: "string" },
        json: { type: "boolean", default: false },
        output: { type: "string" },
        verbose: { type: "boolean", default: false },
        gate: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: true,
      strict: true,
    });
    values = parsed.values as Record<string, unknown>;
    positionals = parsed.positionals;
  } catch (error) {
    console.error(`Usage error: ${(error as Error).message}`);
    console.error(HELP);
    process.exitCode = 2;
    return;
  }

  if (values.help) {
    console.log(HELP);
    return;
  }
  if (positionals.length > 1) {
    console.error("Usage error: expected at most one project path");
    process.exitCode = 2;
    return;
  }

  const categoryArg = (values.category as string | undefined) ??
    (values.metric as string | undefined);
  if (categoryArg && !LEGACY_METRIC_CATEGORY[categoryArg] &&
      !CATEGORIES.includes(categoryArg as Category)) {
    console.error(`Usage error: unknown category or metric: ${categoryArg}`);
    console.error(`Categories: ${CATEGORIES.join(", ")}`);
    process.exitCode = 2;
    return;
  }

  let projectArg = (values.project as string | undefined) ?? positionals[0] ?? process.cwd();
  let cloned: ClonedRepo | null = null;
  try {
    if (isGitHubRef(projectArg)) {
      if (!values.json) console.error(`Fetching ${projectArg} from GitHub (read-only clone)...`);
      cloned = cloneGitHubRepo(projectArg);
      projectArg = cloned.dir;
    }
    const projectPath = resolve(projectArg);
    if (!existsSync(projectPath)) {
      console.error(`Usage error: project not found: ${projectPath}`);
      process.exitCode = 2;
      return;
    }
    const result = introspectProject(projectPath, categoryArg);
    const json = JSON.stringify(result, null, 2);
    if (values.output) writeFileSync(values.output as string, `${json}\n`);
    if (values.json) {
      console.log(json);
    } else {
      console.log(formatFindingsReport(
        values.gate ? "REFLEX CHECK" : "REFLEX INTROSPECTION",
        result,
        values.verbose as boolean,
      ));
    }
    if (values.gate) process.exitCode = exitCodeForFindings(result.findings);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 2;
  } finally {
    cloned?.cleanup();
  }
}

if (import.meta.main) main();
