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
  applyMemoryToResult,
  type MemoryAwareResult,
} from "../../reflex-core/scripts/memory.ts";
import {
  CATEGORIES,
  exitCodeForFindings,
  formatFindingsReport,
  type Category,
} from "../../reflex-core/scripts/findings.ts";

export type { SensingResult };
export type { MemoryAwareResult };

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
  memory: {
    noMemory?: boolean;
    noSuppress?: boolean;
    record?: boolean;
    crossProject?: boolean;
  } = {},
): MemoryAwareResult {
  const category = targetMetric
    ? (LEGACY_METRIC_CATEGORY[targetMetric] ??
      (CATEGORIES.includes(targetMetric as Category) ? (targetMetric as Category) : undefined))
    : undefined;
  if (targetMetric && !category) {
    throw new Error(
      `Unknown metric or category: ${targetMetric}. Categories: ${CATEGORIES.join(", ")}`,
    );
  }
  const result = senseProject(projectPath, category ? { categories: [category] } : {});
  return applyMemoryToResult(projectPath, result, {
    noSuppress: memory.noSuppress,
    record: memory.record,
    // Category-filtered scans must not mark other categories resolved.
    recordResolved: category === undefined,
    config: memory.noMemory
      ? { enabled: false }
      : memory.crossProject !== undefined
        ? { crossProject: memory.crossProject }
        : undefined,
  });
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
  --no-memory           Disable outcome memory (Phase 3 behavior)
  --no-suppress         Show suppressed findings in the gate and score
  --cross-project       Opt into cross-project learning for this run
                        (aggregate contribution, bounded transfer,
                        suppression suggestions; off by default)
  --no-cross-project    Force cross-project learning off for this run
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
        "no-memory": { type: "boolean", default: false },
        "no-suppress": { type: "boolean", default: false },
        "cross-project": { type: "boolean", default: false },
        "no-cross-project": { type: "boolean", default: false },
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
    const result = introspectProject(projectPath, categoryArg, {
      noMemory: values["no-memory"] as boolean,
      noSuppress: values["no-suppress"] as boolean,
      crossProject: values["cross-project"]
        ? true
        : values["no-cross-project"]
          ? false
          : undefined,
      // A cloned repo is not the user's project; never record into it.
      record: cloned === null,
    });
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
      if (result.memory.enabled && result.memory.suppressed > 0) {
        console.log(
          `  Memory: ${result.memory.suppressed} suppressed finding(s) excluded ` +
            "from the gate and score (see --json suppressed, or --no-suppress).",
        );
        for (const entry of result.suppressed) {
          console.log(
            `    suppressed [${entry.finding.rule}] ${entry.finding.file}:${entry.finding.line}: ` +
              `${entry.suppression.reason} (${entry.suppression.source})`,
          );
        }
      }
      if (result.memory.suppressionFileErrors > 0) {
        console.log(
          `  Memory: ${result.memory.suppressionFileErrors} suppressions.md parse ` +
            "error(s); those entries were not applied.",
        );
        for (const warning of result.memory.suppressionFileWarnings) {
          console.log(`    ${warning}`);
        }
      }
      if (result.memory.corruptLines > 0) {
        console.log(
          `  Memory: ${result.memory.corruptLines} corrupt store line(s) skipped.`,
        );
      }
      for (const suggestion of result.memory.suggestions) {
        console.log(
          `  Suggestion (advisory, not applied): ${suggestion.rule} was declined or ` +
            `explicitly suppressed in ${suggestion.projects} other project(s). ` +
            `To suppress here: ${suggestion.command} ` +
            `(dismiss: reflex memory suggestions dismiss ${suggestion.rule})`,
        );
      }
      if (result.memory.crossProject.globalCorruptLines > 0) {
        console.log(
          `  Memory: ${result.memory.crossProject.globalCorruptLines} corrupt ` +
            "global aggregate line(s) skipped.",
        );
      }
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
