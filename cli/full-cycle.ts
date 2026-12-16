#!/usr/bin/env bun
/**
 * Reflex Full Cycle - Complete self-enhancement loop
 * 
 * Runs: introspect → prescribe → evolve
 */

import { parseArgs } from "node:util";
import { cloneGitHubRepo, isGitHubRef, runBunScript, type ClonedRepo } from "../skills/reflex-core/scripts/safety.ts";
import { resolve, dirname, join } from "node:path";
import { existsSync, mkdirSync, writeFileSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const REFLEX_ROOT = dirname(dirname(import.meta.path));
const SKILLS_DIR = join(REFLEX_ROOT, "skills");

function runScript(
  skill: string,
  script: string,
  args: string[],
  keepEnv = false,
): { stdout: string; stderr: string; exitCode: number } {
  const scriptPath = skill === "cli"
    ? join(REFLEX_ROOT, "cli", script)
    : join(SKILLS_DIR, skill, "scripts", script);
  const result = runBunScript(scriptPath, args, {
    timeoutMs: 300_000,
    env: keepEnv ? process.env : undefined,
  });
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status };
}

// === MAIN EXECUTION ===

const { values } = parseArgs({
  options: {
    project: { type: "string", short: "p", default: process.cwd() },
    max: { type: "string", default: "1" },
    "dry-run": { type: "boolean", default: false },
    apply: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  strict: false,
});

if (values.help) {
  console.log(`
Reflex Full Cycle - Complete self-enhancement loop

Usage:
  reflex full-cycle [options]

Options:
  -p, --project <path>   Target project directory or GitHub URL
  --max <number>         Maximum improvement cycles (default: 1)
  --dry-run              Generate fixes but don't apply them
  --json                 Output JSON format
  -h, --help             Show this help

Process:
  1. Introspect - Deterministic findings (unmeasured categories listed)
  2. Prescribe - Select a playbook prescription
  3. Evolve - Dry-run proposal by default; writes only with --apply
  4. Verify - Re-introspect after an applied cycle

Without --apply nothing in the target project is modified.
`);
  process.exit(0);
}

let projectArg = values.project as string;
let cloned: ClonedRepo | null = null;

if (isGitHubRef(projectArg)) {
  console.log(`Analyzing project: ${projectArg}`);
  console.error("Fetching from GitHub (read-only clone)...");
  try {
    cloned = cloneGitHubRepo(projectArg);
    projectArg = cloned.dir;
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}

const project = resolve(projectArg);
const maxCycles = parseInt(values.max as string) || 1;
const dryRun = values["dry-run"] as boolean;

if (!existsSync(project)) {
  console.error(`Project not found: ${project}`);
  process.exit(1);
}

console.log("\n" + "=".repeat(60));
console.log("Reflex Full Cycle");
console.log("=".repeat(60));
console.log(`Project: ${project}`);
console.log(`Max cycles: ${maxCycles}`);
console.log(`Dry run: ${dryRun}`);
console.log("=".repeat(60) + "\n");

// Create temp directory for scorecards
const tempDir = mkdtempSync(join(tmpdir(), "reflex-"));
let cycleCount = 0;
let improved = true;

while (cycleCount < maxCycles && improved) {
  cycleCount++;
  console.log(`\n${"=".repeat(60)}`);
  console.log(`CYCLE ${cycleCount}/${maxCycles}`);
  console.log("=".repeat(60) + "\n");
  
  // Step 1: Introspect
  console.log("--- Step 1: Introspect ---\n");
  
  const scorecardPath = join(tempDir, `scorecard-${cycleCount}.json`);
  const introspectResult = runScript("reflex-introspect", "introspect.ts", [
    "--project", project,
    "--json",
  ]);
  
  if (introspectResult.exitCode !== 0) {
    console.error("Introspect failed:", introspectResult.stderr);
    break;
  }
  
  // Save scorecard
  writeFileSync(scorecardPath, introspectResult.stdout);
  
  let scorecard: { compositeScore: number; weakestMetric: string };
  try {
    scorecard = JSON.parse(introspectResult.stdout);
  } catch {
    console.error("Failed to parse introspect output");
    break;
  }
  
  console.log(`Composite score: ${scorecard.compositeScore}/100`);
  console.log(`Weakest metric: ${scorecard.weakestMetric}`);
  
  // Check if we're already at target
  if (scorecard.compositeScore >= 95) {
    console.log("\nTarget score reached (95+). Stopping.");
    improved = false;
    break;
  }
  
  // Step 2: Prescribe
  console.log("\n--- Step 2: Prescribe ---\n");
  
  const prescriptionPath = join(tempDir, `prescription-${cycleCount}.json`);
  const prescribeResult = runScript("reflex-prescribe", "prescribe.ts", [
    "--scorecard", scorecardPath,
    "--output", prescriptionPath,
    "--json",
  ]);
  
  if (prescribeResult.exitCode !== 0) {
    console.error("Prescribe failed:", prescribeResult.stderr);
    break;
  }
  
  let prescription: { id: string; playbook: string; playbookName: string; autoApprove?: boolean; goal: string; targetFiles?: string[]; prescription?: null };
  try {
    prescription = JSON.parse(prescribeResult.stdout);
  } catch {
    console.error("Failed to parse prescribe output");
    break;
  }
  if (!prescription.id) {
    console.log("\nNo actionable findings. Nothing to prescribe. Stopping.");
    improved = false;
    break;
  }
  
  console.log(`Playbook: ${prescription.playbook} - ${prescription.playbookName}`);
  console.log(`Auto-approve: ${prescription.autoApprove ? "Yes" : "No"}`);
  
  const apply = (values.apply as boolean) && !dryRun;
  if (apply && !prescription.autoApprove) {
    console.log("\nGovernor: prescription is not auto-approved; --apply still requires");
    console.log("you to review the dry-run proposal first. Running proposal only.");
  }
  
  // Step 3: Evolve
  console.log("\n--- Step 3: Evolve ---\n");
  
  if (!apply) {
    console.log("Dry run (default): generating proposal, writing nothing in the project");
    const proposalResult = runScript("reflex-evolve", "evolve.ts", [
      "--prescription", prescriptionPath,
      "--project", project,
      "--output", join(tempDir, `proposal-${cycleCount}.json`),
    ], true);
    console.log(proposalResult.stdout);
    if (proposalResult.exitCode !== 0) console.error(proposalResult.stderr);
    console.log("\nProposed fix:");
    console.log(`  Playbook: ${prescription.playbookName}`);
    console.log(`  Target: ${prescription.goal}`);
    console.log(`  Files: ${prescription.targetFiles?.join(", ") || "N/A"}`);
    improved = false;
  } else {
    const evolveResult = runScript("reflex-evolve", "evolve.ts", [
      "--prescription", prescriptionPath,
      "--project", project,
      "--apply",
    ], true);
    
    if (evolveResult.exitCode !== 0) {
      console.error("Evolve failed:", evolveResult.stderr);
      improved = false;
      break;
    }
    
    console.log(evolveResult.stdout);
    
    // Step 4: Verify (re-introspect)
    console.log("\n--- Step 4: Verify ---\n");
    
    const verifyScorecardPath = join(tempDir, `scorecard-${cycleCount}-verify.json`);
    const verifyResult = runScript("reflex-introspect", "introspect.ts", [
      "--project", project,
      "--json",
    ]);
    
    if (verifyResult.exitCode !== 0) {
      console.error("Verify failed:", verifyResult.stderr);
      break;
    }
    
    let verifyScorecard: { compositeScore: number };
    try {
      verifyScorecard = JSON.parse(verifyResult.stdout);
    } catch {
      console.error("Failed to parse verify output");
      break;
    }
    
    const delta = verifyScorecard.compositeScore - scorecard.compositeScore;
    
    console.log(`Previous score: ${scorecard.compositeScore}`);
    console.log(`New score: ${verifyScorecard.compositeScore}`);
    console.log(`Delta: ${delta >= 0 ? "+" : ""}${delta}`);
    
    if (delta < -2) {
      console.log("\nRegression detected (>2 point drop). Evolve backups are preserved");
      console.log("under .reflex-backup/ in the project; restore from there to revert.");
      console.log("Full-cycle does not silently claim a revert it did not perform.");
      improved = false;
    } else if (delta > 0) {
      console.log("\nImprovement confirmed. Continuing...");
    } else {
      console.log("\nNo change. Stopping.");
      improved = false;
    }
  }
}

console.log("\n" + "=".repeat(60));
console.log("FULL CYCLE COMPLETE");
console.log("=".repeat(60));
console.log(`Cycles run: ${cycleCount}`);
console.log(`Project: ${project}`);
console.log("=".repeat(60) + "\n");

// Cleanup temp scorecards and any cloned directory
try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
cloned?.cleanup();
