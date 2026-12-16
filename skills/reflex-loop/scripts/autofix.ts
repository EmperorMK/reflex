#!/usr/bin/env bun
/**
 * Autofix Loop - single-metric optimization, Phase 0 safety gates.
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
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { generateFix, getConfig, isConfigured } from "../lib/llm-client.ts";
import {
  ALLOWLISTED_METRICS, resolveInside, runAllowlistedMetric,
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

function metricScore(metricName: string, projectPath: string): number {
  const result = runAllowlistedMetric(metricName, projectPath);
  return result.status === 0 ? 100 : 0;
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
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: false,
    allowPositionals: true,
  });

  if (values.help) {
    console.log(`
Autofix Loop - single-metric optimization (dry-run by default)

Usage:
  bun autofix.ts --file <path> [--metric bun-test|typecheck] [--apply]

Options:
  -p, --program <file>    Program definition file (goal, target files,
                          constraints, and a Metric naming an allowlisted
                          metric; bash blocks are ignored, never executed)
  -d, --project <dir>     Project directory
  -t, --target <score>    Target score (default: 100)
  -m, --metric <name>     Allowlisted metric: ${Object.keys(ALLOWLISTED_METRICS).join(", ")}
  -f, --file <path>       Target file inside the project
  --max-attempts <n>      Max iterations (default: 3, capped at 10)
  --apply                 Write changes. Without it, dry-run proposal only.
  --json                  Output as JSON
  -h, --help              Show this help
`);
    return;
  }

  const projectPath = resolve((values.project as string) || process.cwd());
  const apply = values.apply as boolean;
  const maxAttempts = Math.min(
    10,
    Math.max(1, parseInt(values["max-attempts"] as string, 10) || 3),
  );

  if (!isConfigured()) {
    console.error("LLM not configured. Use local Ollama (default) or set REFLEX_LLM_PROVIDER and REFLEX_LLM_API_KEY.");
    process.exitCode = 1;
    return;
  }
  const config = getConfig();

  let metricName = (values.metric as string) || "bun-test";
  let targetScore = parseInt((values.target as string) || "100", 10) || 100;
  let targetFile = (values.file as string) || "";
  let constraints: string[] = [];

  if (values.program) {
    const program = parseProgram(readFileSync(values.program as string, "utf-8"));
    if (program.hadBashBlock) {
      console.error("Warning: bash block in program.md is ignored and will never be executed.");
    }
    if (program.metricName) metricName = program.metricName;
    if (!values.target && program.target) {
      targetScore = parseInt(program.target, 10) || targetScore;
    }
    if (!targetFile) targetFile = program.targetFiles[0] ?? "";
    constraints = program.constraints;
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

  const originalContent = readFileSync(filePath, "utf-8");
  let currentScore = metricScore(metricName, projectPath);
  const baselineScore = currentScore;
  let attempts = 0;

  if (!values.json) {
    console.log(`\nAutofix Loop (${apply ? "APPLY" : "dry-run"})`);
    console.log(`  Metric: ${metricName} (allowlisted, pass=100 fail=0)`);
    console.log(`  Target: ${targetScore}, baseline: ${baselineScore}`);
    console.log(`  File: ${targetFile}`);
    console.log(`  Provider: ${config.provider}\n`);
  }

  while (attempts < maxAttempts && currentScore < targetScore) {
    attempts++;
    const currentContent = readFileSync(filePath, "utf-8");

    let proposal;
    try {
      proposal = await generateFix(
        { metric: metricName, targetScore, constraints },
        targetFile,
        currentContent,
        metricName,
        targetScore,
      );
    } catch (error) {
      console.error(`  Proposal aborted, no file written: ${(error as Error).message}`);
      break;
    }

    const change = proposal.files[0]?.changes[0];
    if (!change) {
      console.error("  Proposal had no change; aborting without writing.");
      break;
    }
    let newContent: string;
    if (change.type === "replace" && change.oldContent) {
      if (!currentContent.includes(change.oldContent)) {
        console.error("  Proposal oldContent not found in file; aborting without writing.");
        break;
      }
      newContent = currentContent.replace(change.oldContent, change.newContent);
    } else if (change.type === "insert" && change.location?.after) {
      const idx = currentContent.indexOf(change.location.after);
      if (idx === -1) {
        console.error("  Proposal insert anchor not found; aborting without writing.");
        break;
      }
      newContent =
        currentContent.slice(0, idx + change.location.after.length) +
        "\n" + change.newContent +
        currentContent.slice(idx + change.location.after.length);
    } else {
      console.error("  Proposal change shape not accepted in Phase 0; aborting without writing.");
      break;
    }

    if (!apply) {
      console.log(`  Dry run proposal: ${proposal.description}`);
      console.log(`  Would change ${targetFile} (${currentContent.length} -> ${newContent.length} bytes). Re-run with --apply to write.`);
      break;
    }

    writeFileSync(filePath, newContent);
    const newScore = metricScore(metricName, projectPath);
    if (!values.json) console.log(`  Attempt ${attempts}: score ${currentScore} -> ${newScore}`);
    if (newScore < currentScore) {
      writeFileSync(filePath, currentContent);
      console.log("  Regression: restored previous content.");
      break;
    }
    currentScore = newScore;
    if (newScore === baselineScore && attempts >= maxAttempts) break;
  }

  const result = {
    success: currentScore >= targetScore,
    applied: apply,
    metric: metricName,
    baselineScore,
    finalScore: currentScore,
    targetScore,
    attempts,
    provider: config.provider,
    model: config.model,
  };
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`\nFinal: ${currentScore} (baseline ${baselineScore}), attempts ${attempts}\n`);

  if (apply && currentScore < baselineScore) {
    writeFileSync(filePath, originalContent);
  }
  process.exitCode = result.success || !apply ? 0 : 1;
}

if (import.meta.main) {
  main().catch((error) => {
    console.error((error as Error).message);
    process.exit(1);
  });
}
