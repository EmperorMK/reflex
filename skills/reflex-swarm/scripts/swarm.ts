#!/usr/bin/env bun
/**
 * Reflex Swarm - specialist agent orchestration CLI (Phase 3).
 *
 * Findings are routed to one specialist per category under a single
 * governor policy; every agent executes only through the Phase 2
 * verified patch loop. Propose-only is the default. Codemod-eligible
 * findings skip the LLM, so codemod categories work with no model
 * running; LLM specialists need a provider chosen in
 * `reflex setup`, and failure degrades to skipped-with-reason.
 */

import { parseArgs } from "node:util";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { CATEGORIES, SEVERITIES, type Category, type Severity } from "../../reflex-core/scripts/findings.ts";
import { callLLM, getConfig, isConfigured } from "../../reflex-core/scripts/llm-client.ts";
import {
  runSwarm,
  swarmExitCode,
  type SwarmConfigOverrides,
  type SwarmReceipt,
} from "../../reflex-core/scripts/swarm.ts";

export const SWARM_HELP = `
Reflex Swarm - specialist agents under one governor (propose-only by default)

Usage:
  reflex swarm [path] [options]
  reflex swarm --project <dir> [options]

Options:
  -p, --project <dir>        Target project (default: current directory)
  --json                     Print the swarm receipt as JSON
  --category <name>          Limit to one category (repeatable, or comma list):
                             security, correctness, dependencies,
                             reliability, tests, maintainability
  --max-agents <n>           Governor cap on agents run
  --budget <n>               Governor cap on total LLM calls
                             (alias: --max-llm-calls)
  --max-attempts <n>         Governor cap on total patch attempts
  --concurrency <n>          Parallel agents (default 2; same-file
                             agents always serialize, --apply forces 1)
  --time-budget-ms <n>       Governor wall-time budget for the run
  --max-files <n>            Whole-run file blast-radius cap
  --max-changed-lines <n>    Whole-run changed-line blast-radius cap
  --severity-floor <level>   Lowest severity routed (default low)
  --apply                    Apply verified proposals (same tiers as
                             reflex patch: critical/high also need
                             --allow-critical-apply)
  --allow-critical-apply     Allow --apply for critical/high findings
  --allow-dirty              Patch from HEAD despite uncommitted changes
  --allow-baseline-failure   Proceed when baseline verification fails
  --allow-sensitive-files    Allow touching lockfiles, CI, secret files
  --codemods-only            Mechanical fixes only, never call the LLM
  --review-llm               LLM review on top of deterministic reviewer
                             checks (fail-closed)
  --metric <name>            Allowlisted verification metric, repeatable
                             (bun-test, typecheck)
  --artifact-dir <dir>       Receipt directory (default <project>/.reflex)
  --no-memory                Disable outcome memory (Phase 3 behavior)
  --no-suppress              Route suppressed findings too
  --cross-project            Opt into cross-project learning for this
                             run (off by default; aggregate-only)
  --no-cross-project         Force cross-project learning off
  -h, --help                 Show this help

Exit codes: 0 run completed with every executed agent verified (or
nothing to do, or policy skips only), 1 an agent was rejected,
vetoed, in conflict, or skipped because its LLM was unavailable or
failed, 2 usage error. Consistent with check (0/1/2) and patch
(rejected is 1).

Models: security and correctness use the large tier, the rest the
small tier. Set REFLEX_SWARM_MODEL_SMALL / REFLEX_SWARM_MODEL_LARGE
(or swarm.models in reflex.config.ts); unset tiers fall back to
REFLEX_LLM_MODEL, then the chosen provider's suggested model.
No provider is a default: run 'reflex setup' to choose one.
`;

export interface SwarmCliValues {
  project?: string;
  json?: boolean;
  category?: string[];
  "max-agents"?: string;
  budget?: string;
  "max-llm-calls"?: string;
  "max-attempts"?: string;
  concurrency?: string;
  "time-budget-ms"?: string;
  "max-files"?: string;
  "max-changed-lines"?: string;
  "severity-floor"?: string;
  apply?: boolean;
  "allow-critical-apply"?: boolean;
  "allow-dirty"?: boolean;
  "allow-baseline-failure"?: boolean;
  "allow-sensitive-files"?: boolean;
  "codemods-only"?: boolean;
  "review-llm"?: boolean;
  metric?: string[];
  "artifact-dir"?: string;
  "no-memory"?: boolean;
  "no-suppress"?: boolean;
  "cross-project"?: boolean;
  "no-cross-project"?: boolean;
  help?: boolean;
  [key: string]: unknown;
}

function parseNonNegativeInt(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Usage error: ${flag} must be a non-negative integer, got "${value}"`);
  }
  return parsed;
}

export async function runSwarmCli(values: SwarmCliValues): Promise<number> {
  const project = resolve(values.project ?? process.cwd());
  if (!existsSync(project)) {
    console.error(`Usage error: project not found: ${project}`);
    return 2;
  }

  let categories: Category[] | undefined;
  if (values.category && values.category.length > 0) {
    const names = values.category.flatMap((value) => value.split(",")).map((v) => v.trim());
    for (const name of names) {
      if (!(CATEGORIES as string[]).includes(name)) {
        console.error(
          `Usage error: unknown category "${name}". Valid: ${CATEGORIES.join(", ")}`,
        );
        return 2;
      }
    }
    categories = names as Category[];
  }
  const severityFloor = values["severity-floor"];
  if (severityFloor !== undefined && !(SEVERITIES as string[]).includes(severityFloor)) {
    console.error(
      `Usage error: unknown severity floor "${severityFloor}". Valid: ${SEVERITIES.join(", ")}`,
    );
    return 2;
  }

  let config: SwarmConfigOverrides;
  try {
    config = {
      categories,
      maxAgents: parseNonNegativeInt(values["max-agents"], "--max-agents"),
      maxLlmCalls: parseNonNegativeInt(
        values.budget ?? values["max-llm-calls"],
        "--budget",
      ),
      maxAttempts: parseNonNegativeInt(values["max-attempts"], "--max-attempts"),
      concurrency: parseNonNegativeInt(values.concurrency, "--concurrency"),
      timeBudgetMs: parseNonNegativeInt(values["time-budget-ms"], "--time-budget-ms"),
      maxFiles: parseNonNegativeInt(values["max-files"], "--max-files"),
      maxChangedLines: parseNonNegativeInt(values["max-changed-lines"], "--max-changed-lines"),
      severityFloor: severityFloor as Severity | undefined,
      reviewLlm: values["review-llm"] === true ? true : undefined,
    };
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }

  const codemodsOnly = values["codemods-only"] === true;
  const provider = getConfig();
  const receipt: SwarmReceipt = await runSwarm({
    project,
    config,
    apply: values.apply === true,
    allowCriticalApply: values["allow-critical-apply"] === true,
    allowDirty: values["allow-dirty"] === true,
    allowBaselineFailure: values["allow-baseline-failure"] === true,
    allowSensitiveFiles: values["allow-sensitive-files"] === true,
    codemodsOnly,
    verifyMetrics: values.metric && values.metric.length > 0 ? values.metric : undefined,
    artifactDir: values["artifact-dir"] ? resolve(values["artifact-dir"]) : undefined,
    noMemory: values["no-memory"] === true,
    noSuppress: values["no-suppress"] === true,
    memoryConfig:
      values["cross-project"] === true
        ? { crossProject: true }
        : values["no-cross-project"] === true
          ? { crossProject: false }
          : undefined,
    defaultModel: provider.model ?? undefined,
    providerLabel: provider.provider ?? "none",
    llmForRole: codemodsOnly
      ? undefined
      : (_role, model) => async (prompt: string) => {
          if (!isConfigured()) {
            throw new Error(
              "No LLM provider configured. Run `reflex setup` to choose one, or set REFLEX_LLM_PROVIDER and REFLEX_LLM_API_KEY where needed.",
            );
          }
          // Raw: the bounded, secret-redacted specialist prompt is the
          // whole prompt. No memory or context injection.
          return callLLM(prompt, { model, raw: true });
        },
    reviewLlmFn: codemodsOnly
      ? undefined
      : async (prompt: string) => {
          if (!isConfigured()) {
            throw new Error(
              "No LLM provider configured. Run `reflex setup` to choose one, or set REFLEX_LLM_PROVIDER and REFLEX_LLM_API_KEY where needed.",
            );
          }
          return callLLM(prompt, { raw: true });
        },
  });

  if (values.json) {
    console.log(JSON.stringify(receipt, null, 2));
  } else {
    console.log(
      `\nReflex swarm: ${receipt.findingsTotal} finding(s), ` +
        `${receipt.totals.agentsRun} agent(s) run, ${receipt.totals.agentsSkipped} skipped, ` +
        `${receipt.totals.llmCalls} LLM call(s)`,
    );
    if (receipt.agents.length === 0) {
      console.log("  No findings routed to specialists. Nothing to propose.");
    }
    for (const agent of receipt.agents) {
      console.log(
        `  ${agent.role} (${agent.tier} tier, ${agent.model}, ${agent.source}): ` +
          `${agent.outcome.toUpperCase()}` +
          (agent.filesTouched.length > 0 ? `, files ${agent.filesTouched.join(", ")}` : "") +
          `, LLM calls ${agent.llmCalls}`,
      );
      for (const reason of agent.reasons) console.log(`    ${reason}`);
      if (agent.review) console.log(`    review: ${agent.review.verdict}`);
    }
    for (const decision of receipt.governorLog) {
      if (decision.decision === "skip" || decision.decision === "serialize") {
        console.log(`  governor ${decision.decision} ${decision.subject}: ${decision.reason}`);
      }
    }
    if (
      receipt.memory.enabled &&
      (receipt.memory.suppressed > 0 ||
        receipt.memory.historyInformed ||
        receipt.memory.suppressionFileErrors > 0)
    ) {
      console.log(
        `  Memory: ${receipt.memory.suppressed} suppressed finding(s)` +
          (receipt.memory.historyInformed ? ", ranking history-informed" : "") +
          (receipt.memory.suppressionFileErrors > 0
            ? `, ${receipt.memory.suppressionFileErrors} suppressions.md parse error(s), entries not applied`
            : ""),
      );
    }
    for (const suggestion of receipt.memory.crossProject.suggestions) {
      console.log(
        `  Suggestion (advisory, not applied): ${suggestion.rule} was declined or ` +
          `explicitly suppressed in ${suggestion.projects} other project(s). ` +
          `To suppress here: ${suggestion.command}`,
      );
    }
    console.log(`  Receipt: ${receipt.receiptPath}`);
    console.log(`  Summary: ${receipt.summaryPath}`);
    console.log("");
  }
  return swarmExitCode(receipt);
}

async function main(): Promise<void> {
  let values: SwarmCliValues;
  try {
    values = parseArgs({
      options: {
        project: { type: "string", short: "p" },
        json: { type: "boolean", default: false },
        category: { type: "string", multiple: true },
        "max-agents": { type: "string" },
        budget: { type: "string" },
        "max-llm-calls": { type: "string" },
        "max-attempts": { type: "string" },
        concurrency: { type: "string" },
        "time-budget-ms": { type: "string" },
        "max-files": { type: "string" },
        "max-changed-lines": { type: "string" },
        "severity-floor": { type: "string" },
        apply: { type: "boolean", default: false },
        "allow-critical-apply": { type: "boolean", default: false },
        "allow-dirty": { type: "boolean", default: false },
        "allow-baseline-failure": { type: "boolean", default: false },
        "allow-sensitive-files": { type: "boolean", default: false },
        "codemods-only": { type: "boolean", default: false },
        "review-llm": { type: "boolean", default: false },
        metric: { type: "string", multiple: true },
        "artifact-dir": { type: "string" },
        "no-memory": { type: "boolean", default: false },
        "no-suppress": { type: "boolean", default: false },
        "cross-project": { type: "boolean", default: false },
        "no-cross-project": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
    }).values as SwarmCliValues;
  } catch (error) {
    console.error(`Usage error: ${(error as Error).message}`);
    console.error(SWARM_HELP);
    process.exitCode = 2;
    return;
  }
  if (values.help) {
    console.log(SWARM_HELP);
    return;
  }
  process.exitCode = await runSwarmCli(values);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error((error as Error).message);
    process.exit(1);
  });
}
