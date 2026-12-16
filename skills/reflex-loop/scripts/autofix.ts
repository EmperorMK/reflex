#!/usr/bin/env bun
/**
 * Autofix Loop - single-metric optimization on the Phase 2 verified patch loop.
 *
 * - Target file must resolve inside the project (no absolute or ../ escapes).
 * - The metric is an allowlisted name (bun-test, typecheck), never a
 *   shell command. A bash block in program.md is ignored with a warning.
 * - Default is dry-run: one proposal, no writes. Writing requires --apply.
 * - An unparseable LLM response aborts the iteration with no file write
 *   (enforced in generateFix, which now throws instead of falling back
 *   to whole-file replacement).
 * - On metric regression the original content is restored.
 */

import { parseArgs } from "node:util";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { callLLM, getConfig, isConfigured } from "../lib/llm-client.ts";
import { makeFinding, type Finding } from "../../reflex-core/scripts/findings.ts";
import { senseProject } from "../../reflex-core/scripts/sensing.ts";
import { runPatchLoop } from "../../reflex-core/scripts/patch.ts";
import {
  ALLOWLISTED_METRICS, resolveInside,
} from "../../reflex-core/scripts/safety.ts";

export interface ProgramSpec {
  goal: string | null;
  target: string | null;
  targetFiles: string[];
  constraints: string[];
  metricName: string | null;
  hadBashBlock: boolean;
}

export function parseProgram(content: string): ProgramSpec {
  const getField = (name: string): string | null => {
    const match = content.match(new RegExp(`## ${name}\\s*\\n([\\s\\S]*?)(?=\\n##|$)`));
    return match ? match[1].trim() : null;
  };
  const metricField = getField("Metric");
  const metricName =
    metricField && metricField in ALLOWLISTED_METRICS ? metricField : null;
  return {
    goal: getField("Goal"),
    target: getField("Target"),
    targetFiles:
      getField("Target Files")
        ?.split("\n")
        .map((l: string) => l.replace(/^- /, "").trim())
        .filter(Boolean) ?? [],
    constraints:
      getField("Constraints")
        ?.split("\n")
        .map((l: string) => l.replace(/^- /, "").trim())
        .filter(Boolean) ?? [],
    metricName,
    hadBashBlock: /```bash\n[\s\S]*?```/.test(content),
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      program: { type: "string", short: "p" },
      project: { type: "string", short: "d" },
      target: { type: "string", short: "t" },
      metric: { type: "string", short: "m" },
      file: { type: "string", short: "f" },
      "max-attempts": { type: "string", default: "3" },
      apply: { type: "boolean", default: false },
      "allow-critical-apply": { type: "boolean", default: false },
      "allow-dirty": { type: "boolean", default: false },
      "allow-baseline-failure": { type: "boolean", default: true },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: false,
    allowPositionals: true,
  });

  if (values.help) {
    console.log(`
Autofix Loop - verified patch loop for one file (propose-only by default)

Usage:
  bun autofix.ts --file <path> [--metric bun-test|typecheck] [--apply]

The loop runs in an isolated worktree (or temp copy), accepts only
unified diffs, verifies findings and the allowlisted metric against
baseline, and writes receipts to .reflex/. Dry-run maps to
propose-only; --apply writes only a verified patch.

Options:
  -p, --program <file>    Program definition (bash blocks ignored)
  -d, --project <dir>     Project directory
  -m, --metric <name>     Allowlisted metric: ${Object.keys(ALLOWLISTED_METRICS).join(", ")}
  -f, --file <path>       Target file inside the project
  --max-attempts <n>      Max attempts (default: 3, capped at 5)
  --apply                 Apply the verified patch
  --allow-critical-apply  Allow --apply for critical/high findings
  --json                  Output the receipt as JSON
  -h, --help              Show this help
`);
    return;
  }

  const projectPath = resolve((values.project as string) || process.cwd());
  let metricName = (values.metric as string) || "bun-test";
  let targetFile = (values.file as string) || "";
  let constraints: string[] = [];
  let goal = `Improve ${metricName} by fixing findings in the target file`;

  if (values.program) {
    const program = parseProgram(readFileSync(values.program as string, "utf-8"));
    if (program.hadBashBlock) {
      console.error("Warning: bash block in program.md is ignored and will never be executed.");
    }
    if (program.metricName) metricName = program.metricName;
    if (!targetFile) targetFile = program.targetFiles[0] ?? "";
    constraints = program.constraints;
    if (program.goal) goal = program.goal;
  }

  if (!(metricName in ALLOWLISTED_METRICS)) {
    console.error(
      `Metric "${metricName}" is not allowlisted. Allowed: ${Object.keys(ALLOWLISTED_METRICS).join(", ")}`,
    );
    process.exitCode = 1;
    return;
  }
  if (!targetFile) {
    console.error("Target file required. Use --file or provide program.md");
    process.exitCode = 1;
    return;
  }
  let filePath: string;
  try {
    filePath = resolveInside(projectPath, targetFile);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
    return;
  }
  if (!existsSync(filePath)) {
    console.error(`File not found inside project: ${targetFile}`);
    process.exitCode = 1;
    return;
  }

  let findings: Finding[] = senseProject(projectPath).findings.filter(
    (f) => f.file === targetFile && f.severity !== "info",
  );
  if (findings.length === 0) {
    findings = [makeFinding({
      rule: "autofix-metric-goal",
      category: "maintainability",
      severity: "low",
      file: targetFile,
      line: 1,
      message: goal,
      evidence: `metric ${metricName}`,
      confidence: "low",
      source: "autofix",
    })];
  }

  const config = getConfig();
  const receipt = await runPatchLoop({
    project: projectPath,
    findings,
    goal,
    constraints,
    targetFiles: [targetFile],
    apply: values.apply as boolean,
    allowCriticalApply: values["allow-critical-apply"] as boolean,
    allowDirty: values["allow-dirty"] as boolean,
    // Autofix exists to fix a failing metric, so baseline failure is
    // judged as no-new-failures rather than a refusal.
    allowBaselineFailure: true,
    maxAttempts: Math.min(5, Math.max(1, parseInt(values["max-attempts"] as string, 10) || 3)),
    verifyMetrics: [metricName],
    llm: async (prompt: string) => {
      if (!isConfigured()) {
        throw new Error("No LLM provider configured. Run `reflex setup` to choose one, or set REFLEX_LLM_PROVIDER and REFLEX_LLM_API_KEY where needed.");
      }
      return callLLM(prompt);
    },
    providerLabel: `${config.provider ?? "none"} (${config.model ?? "no model"})`,
  });

  if (values.json) {
    console.log(JSON.stringify(receipt, null, 2));
  } else {
    console.log(`\nAutofix: ${receipt.decision.toUpperCase()}`);
    for (const reason of receipt.decisionReasons) console.log(`  ${reason}`);
    console.log(`  Receipt: ${receipt.receiptPath}\n`);
  }
  process.exitCode = receipt.decision === "rejected" ? 1 : 0;
}

if (import.meta.main) {
  main().catch((error) => {
    console.error((error as Error).message);
    process.exit(1);
  });
}
