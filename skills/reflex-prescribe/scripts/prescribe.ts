#!/usr/bin/env bun
/**
 * Reflex Prescribe - turns Phase 1 findings into a prescription.
 *
 * Input is the findings JSON from reflex check / introspect (or a
 * project path, sensed directly). Findings are consumed in severity
 * order; the prescription targets the real files named by the top
 * findings, capped by the blast-radius limit. Prescriptions carry no
 * shell commands and grant no approval: evolve is dry-run by default
 * and --apply is the only approval.
 */

import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { senseProject } from "../../reflex-core/scripts/sensing.ts";
import { MemoryStore } from "../../reflex-core/scripts/memory/store.ts";
import {
  sortFindings,
  type Category,
  type Finding,
} from "../../reflex-core/scripts/findings.ts";

export const PLAYBOOKS: Record<string, { name: string; category: Category; severity: string }> = {
  A: { name: "Correctness Fixes", category: "correctness", severity: "WARNING" },
  B: { name: "Correctness Overhaul", category: "correctness", severity: "CRITICAL" },
  C: { name: "Test Gap Closure", category: "tests", severity: "WARNING" },
  D: { name: "Critical Path Testing", category: "tests", severity: "CRITICAL" },
  E: { name: "Reliability Hardening", category: "reliability", severity: "WARNING" },
  F: { name: "Reliability Overhaul", category: "reliability", severity: "CRITICAL" },
  G: { name: "Maintainability Cleanup", category: "maintainability", severity: "WARNING" },
  H: { name: "Maintainability Refactor", category: "maintainability", severity: "CRITICAL" },
  I: { name: "Dependency Risk Reduction", category: "dependencies", severity: "WARNING" },
  J: { name: "Dependency Overhaul", category: "dependencies", severity: "CRITICAL" },
  K: { name: "Security Patch", category: "security", severity: "WARNING" },
  L: { name: "Security Overhaul", category: "security", severity: "CRITICAL" },
};

function playbookFor(finding: Finding): string {
  const critical = finding.severity === "critical" || finding.severity === "high";
  for (const [id, playbook] of Object.entries(PLAYBOOKS)) {
    if (playbook.category !== finding.category) continue;
    if ((playbook.severity === "CRITICAL") === critical) return id;
  }
  return "A";
}

export interface Prescription {
  id: string;
  playbook: string;
  playbookName: string;
  metric: Category;
  currentValue: number;
  targetValue: number;
  autoApprove: false;
  severity: string;
  goal: string;
  constraints: string[];
  targetFiles: string[];
  metricName: string | null;
  maxIterations: number;
  governorRules: { blastRadius: number; regressionThreshold: number };
  findings: Finding[];
}

/**
 * Build a prescription from severity-ordered findings. Null when
 * there is nothing to prescribe. An optional bounded history
 * adjustment (local memory plus opt-in cross-project transfer)
 * reorders peers within a severity; severity still dominates.
 */
export function prescribeFromFindings(
  input: Finding[],
  blastRadius = 5,
  adjustmentFor?: (finding: Finding) => number,
): Prescription | null {
  const sorted = sortFindings(input).filter((f) => f.severity !== "info");
  const severityRank = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
  const findings = adjustmentFor
    ? [...sorted].sort((a, b) => {
        const bySeverity = severityRank[a.severity] - severityRank[b.severity];
        if (bySeverity !== 0) return bySeverity;
        return adjustmentFor(b) - adjustmentFor(a);
      })
    : sorted;
  if (findings.length === 0) return null;
  const top = findings[0];
  const playbookId = playbookFor(top);
  const playbook = PLAYBOOKS[playbookId];

  const targetFiles: string[] = [];
  for (const finding of findings) {
    if (!targetFiles.includes(finding.file)) targetFiles.push(finding.file);
    if (targetFiles.length >= blastRadius) break;
  }
  const targeted = findings.filter((f) => targetFiles.includes(f.file)).slice(0, 20);
  const topRules = [...new Set(targeted.slice(0, 5).map((f) => f.rule))].join(", ");
  const id = `rx-${createHash("sha256")
    .update(targeted.map((f) => f.id).join("|"))
    .digest("hex")
    .slice(0, 12)}`;

  return {
    id,
    playbook: playbookId,
    playbookName: playbook.name,
    metric: top.category,
    currentValue: findings.length,
    targetValue: 0,
    autoApprove: false,
    severity: top.severity.toUpperCase(),
    goal: `Address ${targeted.length} ${top.category} findings (${topRules}) in ${targetFiles.join(", ")}`,
    constraints: [
      "Fix the listed findings with the smallest change that resolves each one",
      "Maintain existing functionality; do not change unrelated code",
      "Use the project's existing patterns and conventions",
      "Never introduce shell command strings, eval, or hardcoded secrets",
    ],
    targetFiles,
    metricName: top.category === "correctness" ? "typecheck"
      : top.category === "tests" ? "bun-test"
      : null,
    maxIterations: 10,
    governorRules: { blastRadius, regressionThreshold: 0.02 },
    findings: targeted,
  };
}

const HELP = `
Reflex Prescribe - prescription from real findings

Usage:
  reflex prescribe --scorecard <file> [options]
  reflex prescribe --project <dir> [options]

Options:
  --scorecard <file>   Findings JSON from reflex check / introspect --json
  -p, --project <dir>  Sense this project directly instead of reading a scorecard
  --seeds-dir <dir>    Directory for prescription output
  --output <file>      Output prescription JSON to file
  --json               Output as JSON (to stdout)
  --list-playbooks     List all available playbooks
  --no-memory          Ignore outcome memory (with --project)
  --cross-project      Opt into cross-project learning for this run
  --no-cross-project   Force cross-project learning off
  -h, --help           Show this help

Exit codes: 0 ok (including no findings), 2 usage error.
Prescriptions carry no shell commands and grant no approval.
`;

function listPlaybooks(): void {
  console.log("\nAvailable Playbooks:\n");
  console.log("ID | Name                         | Category        | Severity");
  console.log("---|------------------------------|-----------------|---------");
  for (const [id, playbook] of Object.entries(PLAYBOOKS)) {
    console.log(
      `${id.padEnd(3)}| ${playbook.name.padEnd(29)}| ${playbook.category.padEnd(16)}| ${playbook.severity}`,
    );
  }
  console.log("\nApproval is never granted by a prescription; evolve --apply is the only approval.\n");
}

function main(): void {
  let values: Record<string, unknown>;
  try {
    values = parseArgs({
      options: {
        scorecard: { type: "string" },
        project: { type: "string", short: "p" },
        "seeds-dir": { type: "string" },
        output: { type: "string" },
        json: { type: "boolean", default: false },
        "list-playbooks": { type: "boolean", default: false },
        "no-memory": { type: "boolean", default: false },
        "cross-project": { type: "boolean", default: false },
        "no-cross-project": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
    }).values as Record<string, unknown>;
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
  if (values["list-playbooks"]) {
    listPlaybooks();
    return;
  }

  let findings: Finding[];
  let adjustmentFor: ((finding: Finding) => number) | undefined;
  if (values.project) {
    const projectPath = resolve(values.project as string);
    if (!existsSync(projectPath)) {
      console.error(`Usage error: project not found: ${projectPath}`);
      process.exitCode = 2;
      return;
    }
    findings = senseProject(projectPath).findings;
    if (!values["no-memory"]) {
      const memory = MemoryStore.open(projectPath, {
        config: values["cross-project"]
          ? { crossProject: true }
          : values["no-cross-project"]
            ? { crossProject: false }
            : undefined,
      });
      if (memory.enabled) {
        findings = memory.partition(findings).active;
        adjustmentFor = memory.adjustmentFn();
      }
    }
  } else if (values.scorecard) {
    const scorecardPath = values.scorecard as string;
    if (!existsSync(scorecardPath)) {
      console.error(`Usage error: scorecard not found: ${scorecardPath}`);
      process.exitCode = 2;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(scorecardPath, "utf-8"));
    } catch {
      console.error(`Usage error: scorecard is not valid JSON: ${scorecardPath}`);
      process.exitCode = 2;
      return;
    }
    const candidate = (parsed as { findings?: unknown }).findings;
    if (!Array.isArray(candidate)) {
      console.error(
        "Usage error: scorecard has no findings array. Re-run: reflex introspect --json > scorecard.json",
      );
      process.exitCode = 2;
      return;
    }
    findings = candidate as Finding[];
  } else {
    console.error("Usage error: --scorecard <file> or --project <dir> is required");
    console.error(HELP);
    process.exitCode = 2;
    return;
  }

  const prescription = prescribeFromFindings(findings, 5, adjustmentFor);
  if (!prescription) {
    if (values.json) {
      console.log(JSON.stringify({ prescription: null, findings: 0, message: "No actionable findings" }, null, 2));
    } else {
      console.log("\nNo actionable findings. Nothing to prescribe.\n");
    }
    return;
  }

  const json = JSON.stringify(prescription, null, 2);
  if (values.output) {
    writeFileSync(values.output as string, `${json}\n`);
  } else if (!values.json) {
    const seedsDir = (values["seeds-dir"] as string | undefined) ??
      process.env.REFLEX_SEEDS_DIR ??
      resolve(process.env.HOME ?? "/root", "Seeds/reflex");
    mkdirSync(seedsDir, { recursive: true });
    const outputPath = resolve(seedsDir, `${prescription.id}.json`);
    writeFileSync(outputPath, `${json}\n`);
    console.log(`Prescription saved to: ${outputPath}`);
  }

  if (values.json) {
    console.log(json);
    return;
  }
  console.log("\n========================================");
  console.log("  REFLEX PRESCRIPTION");
  console.log("========================================");
  console.log(`  Playbook: ${prescription.playbook} (${prescription.playbookName})`);
  console.log(`  Category: ${prescription.metric}, severity ${prescription.severity}`);
  console.log(`  Goal: ${prescription.goal}`);
  console.log(`  Target files: ${prescription.targetFiles.join(", ")}`);
  console.log("  Approval: explicit evolve --apply required");
  console.log("========================================\n");
}

if (import.meta.main) main();
