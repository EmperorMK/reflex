#!/usr/bin/env bun
/**
 * Reflex Patch - verified patch loop CLI (Phase 2).
 *
 * Default is propose-only: the patch is produced and verified in an
 * isolated git worktree (or temp copy), and a receipt plus diff land
 * in .reflex/. The working tree changes only with --apply, and
 * critical/high patches stay propose-only unless
 * --allow-critical-apply is also passed.
 */

import { parseArgs } from "node:util";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { callLLM, getConfig, isConfigured } from "../../reflex-core/scripts/llm-client.ts";
import { sortFindings, type Finding } from "../../reflex-core/scripts/findings.ts";
import { senseProject } from "../../reflex-core/scripts/sensing.ts";
import { runPatchLoop, type PatchReceipt } from "../../reflex-core/scripts/patch.ts";
import { validatePrescription } from "./evolve.ts";

export const PATCH_HELP = `
Reflex Patch - verified patch loop (propose-only by default)

Usage:
  reflex patch --project <dir> [options]
  reflex patch --prescription <file> --project <dir> [options]

Options:
  -p, --project <dir>        Target project (default: current directory)
  --prescription <file>      Prescription JSON with embedded findings
  --scorecard <file>         Findings JSON from reflex check --json
  --apply                    Apply the verified patch to the working tree
  --allow-critical-apply     Allow --apply for critical/high findings
  --allow-dirty              Patch from HEAD despite uncommitted changes
  --allow-baseline-failure   Proceed when baseline verification fails
                             (regression judged as no new failures)
  --allow-sensitive-files    Allow touching lockfiles, CI, secret files
  --keep-worktree            Keep the isolation worktree for inspection
  --codemods-only            Mechanical fixes only, never call the LLM
  --no-codemods             Skip mechanical fixes, go straight to the LLM
  --max-attempts <n>         Patch attempts (default 3, capped at 5)
  --metric <name>            Allowlisted verification metric, repeatable
                             (bun-test, typecheck)
  --artifact-dir <dir>       Receipt/diff directory (default <project>/.reflex)
  --json                     Print the receipt as JSON
  -h, --help                 Show this help

Isolation: git worktree on a reflex/* branch, or a temp copy for
non-git projects. Verification: targeted findings resolved, no new
critical/high, allowlisted metrics held against baseline. Every
attempt writes a secret-redacted receipt to the artifact directory.
autoApprove in any input file grants nothing.
`;

export interface PatchCliValues {
  project?: string;
  prescription?: string;
  scorecard?: string;
  apply?: boolean;
  "allow-critical-apply"?: boolean;
  "allow-dirty"?: boolean;
  "allow-baseline-failure"?: boolean;
  "allow-sensitive-files"?: boolean;
  "keep-worktree"?: boolean;
  "codemods-only"?: boolean;
  "no-codemods"?: boolean;
  "max-attempts"?: string;
  metric?: string[];
  "artifact-dir"?: string;
  json?: boolean;
  help?: boolean;
  [key: string]: unknown;
}

export async function runPatchCli(values: PatchCliValues): Promise<number> {
  const project = resolve(values.project ?? process.cwd());
  if (!existsSync(project)) {
    console.error(`Usage error: project not found: ${project}`);
    return 2;
  }

  let findings: Finding[] = [];
  let goal: string | undefined;
  let constraints: string[] = [];
  let targetFiles: string[] | undefined;

  if (values.prescription) {
    if (!existsSync(values.prescription)) {
      console.error(`Usage error: prescription not found: ${values.prescription}`);
      return 2;
    }
    let prescription;
    try {
      prescription = validatePrescription(
        JSON.parse(readFileSync(values.prescription, "utf-8")),
      );
    } catch (error) {
      console.error(`Invalid prescription: ${(error as Error).message}`);
      return 2;
    }
    if ("metricCommand" in prescription) {
      console.error("Warning: prescription.metricCommand is ignored and will never be executed.");
    }
    if (prescription.autoApprove) {
      console.error("Note: prescription.autoApprove grants nothing; --apply is the only approval.");
    }
    goal = prescription.goal;
    constraints = prescription.constraints;
    targetFiles = prescription.targetFiles;
    const embedded = (prescription as { findings?: unknown }).findings;
    if (Array.isArray(embedded) && embedded.length > 0) {
      findings = embedded as Finding[];
    } else {
      findings = senseProject(project).findings.filter((f) =>
        targetFiles?.includes(f.file),
      );
    }
  } else if (values.scorecard) {
    if (!existsSync(values.scorecard)) {
      console.error(`Usage error: scorecard not found: ${values.scorecard}`);
      return 2;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(values.scorecard, "utf-8"));
    } catch {
      console.error(`Usage error: scorecard is not valid JSON: ${values.scorecard}`);
      return 2;
    }
    const candidate = (parsed as { findings?: unknown }).findings;
    if (!Array.isArray(candidate)) {
      console.error("Usage error: scorecard has no findings array");
      return 2;
    }
    findings = candidate as Finding[];
  } else {
    findings = senseProject(project).findings.filter((f) => f.severity !== "info");
  }

  findings = sortFindings(findings).slice(0, 20);
  if (findings.length === 0) {
    console.log("No actionable findings. Nothing to patch.");
    return 0;
  }

  const codemodsOnly = values["codemods-only"] === true;
  const config = getConfig();
  const receipt: PatchReceipt = await runPatchLoop({
    project,
    findings,
    goal,
    constraints,
    targetFiles,
    apply: values.apply === true,
    allowDirty: values["allow-dirty"] === true,
    allowBaselineFailure: values["allow-baseline-failure"] === true,
    allowCriticalApply: values["allow-critical-apply"] === true,
    allowSensitiveFiles: values["allow-sensitive-files"] === true,
    keepWorktree: values["keep-worktree"] === true,
    codemodsOnly,
    skipCodemods: values["no-codemods"] === true,
    maxAttempts:
      parseInt(values["max-attempts"] ?? process.env.REFLEX_PATCH_MAX_ATTEMPTS ?? "3", 10) || 3,
    maxFiles: parseInt(process.env.REFLEX_MAX_FILES_PER_CYCLE ?? "5", 10) || 5,
    maxChangedLines:
      parseInt(process.env.REFLEX_PATCH_MAX_CHANGED_LINES ?? "400", 10) || 400,
    timeBudgetMs:
      parseInt(process.env.REFLEX_PATCH_TIME_BUDGET_MS ?? "600000", 10) || 600_000,
    autoApplyMechanical: process.env.REFLEX_PATCH_AUTO_APPLY_MECHANICAL === "1",
    verifyMetrics: values.metric && values.metric.length > 0 ? values.metric : undefined,
    artifactDir: values["artifact-dir"] ? resolve(values["artifact-dir"]) : undefined,
    llm: codemodsOnly
      ? undefined
      : async (prompt: string) => {
          if (!isConfigured()) {
            throw new Error(
              "No LLM provider configured. Run `reflex setup` to choose one, or set REFLEX_LLM_PROVIDER and REFLEX_LLM_API_KEY where needed.",
            );
          }
          return callLLM(prompt);
        },
    providerLabel: codemodsOnly ? "codemod" : `${config.provider ?? "none"} (${config.model ?? "no model"})`,
  });

  if (values.json) {
    console.log(JSON.stringify(receipt, null, 2));
  } else {
    console.log(`\nReflex patch: ${receipt.decision.toUpperCase()}`);
    for (const reason of receipt.decisionReasons) console.log(`  ${reason}`);
    for (const attempt of receipt.attempts) {
      console.log(
        `  Attempt ${attempt.attempt} (${attempt.source}): ${attempt.outcome}` +
          (attempt.filesTouched.length > 0 ? `, files ${attempt.filesTouched.join(", ")}` : ""),
      );
    }
    console.log(`  Receipt: ${receipt.receiptPath}`);
    console.log(`  Summary: ${receipt.summaryPath}`);
    if (receipt.diffPath) console.log(`  Diff (redacted): ${receipt.diffPath}`);
    if (receipt.worktreeKept && receipt.worktreePath) {
      console.log(`  Worktree kept: ${receipt.worktreePath} (branch ${receipt.branch})`);
    }
    console.log("");
  }
  return receipt.decision === "rejected" ? 1 : 0;
}

async function main(): Promise<void> {
  let values: PatchCliValues;
  try {
    values = parseArgs({
      options: {
        project: { type: "string", short: "p" },
        prescription: { type: "string" },
        scorecard: { type: "string" },
        apply: { type: "boolean", default: false },
        "allow-critical-apply": { type: "boolean", default: false },
        "allow-dirty": { type: "boolean", default: false },
        "allow-baseline-failure": { type: "boolean", default: false },
        "allow-sensitive-files": { type: "boolean", default: false },
        "keep-worktree": { type: "boolean", default: false },
        "codemods-only": { type: "boolean", default: false },
        "no-codemods": { type: "boolean", default: false },
        "max-attempts": { type: "string" },
        metric: { type: "string", multiple: true },
        "artifact-dir": { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
    }).values as PatchCliValues;
  } catch (error) {
    console.error(`Usage error: ${(error as Error).message}`);
    console.error(PATCH_HELP);
    process.exitCode = 2;
    return;
  }
  if (values.help) {
    console.log(PATCH_HELP);
    return;
  }
  process.exitCode = await runPatchCli(values);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error((error as Error).message);
    process.exit(1);
  });
}
