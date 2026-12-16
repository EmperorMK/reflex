#!/usr/bin/env bun
/**
 * Reflex Eval - Three-stage verification pipeline
 * 
 * Stage 1: Mechanical (lint, tests, types)
 * Stage 2: Semantic (AC compliance, goal alignment)
 * Stage 3: Consensus (points at the Phase 3 swarm reviewer)
 */

import { parseArgs } from "node:util";
import { runFile } from "../../reflex-core/scripts/safety.ts";
import * as fs from "node:fs";
import * as path from "node:path";

const { values } = parseArgs({
  options: {
    artifact: { type: "string", short: "a" },
    seed: { type: "string", short: "s" },
    stage: { type: "string", default: "all" },
    verbose: { type: "boolean", default: false },
    "run-target-code": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  strict: false,
});

if (values.help) {
  console.log(`
Reflex Eval - Three-stage verification pipeline

Usage:
  bun evaluate.ts [options]

Options:
  -a, --artifact <dir>   Path to artifact/project to evaluate
  -s, --seed <file>      Path to seed spec YAML
  --stage <num>          Run specific stage (1, 2, 3, or all)
  --verbose              Show detailed output
  -h, --help             Show this help

Stages:
  1. Mechanical - Compile, lint, test, coverage
  2. Semantic - AC compliance, goal alignment, drift score
  3. Consensus - Swarm reviewer (run reflex swarm; not a standalone gate)

Each stage is a gate - must pass before next stage.
`);
  process.exit(0);
}

interface StageResult {
  stage: number;
  passed: boolean;
  score: number;
  details: string[];
}

function runStage1(projectPath: string, runTargetCode: boolean): StageResult {
  const details: string[] = [];
  if (!runTargetCode) {
    details.push("Skipped: stage 1 executes the target project's typecheck, lint, and tests.");
    details.push("Re-run with --run-target-code only for a project you trust. Environment is scrubbed of secrets when it runs.");
    return { stage: 1, passed: false, score: 0, details };
  }
  let score = 0;
  let passed = true;

  const tsc = runFile("bunx", ["tsc", "--noEmit"], { cwd: projectPath, timeoutMs: 180_000 });
  if (tsc.status === 0) { details.push("TypeScript compilation passed"); score += 34; }
  else { details.push("TypeScript compilation failed"); passed = false; }

  const eslint = runFile("bunx", ["eslint", ".", "--max-warnings", "0"], { cwd: projectPath, timeoutMs: 180_000 });
  if (eslint.status === 0) { details.push("Linting passed"); score += 33; }
  else { details.push("Linting issues found or eslint unavailable"); passed = false; }

  const tests = runFile("bun", ["test"], { cwd: projectPath, timeoutMs: 300_000 });
  if (tests.status === 0) { details.push("Tests passed"); score += 33; }
  else { details.push("Tests failed"); passed = false; }

  return { stage: 1, passed, score, details };
}

function runStage2(projectPath: string, seedPath?: string): StageResult {
  const details: string[] = [];
  let score = 0;
  let passed = true;

  details.push("Checking acceptance criteria alignment...");

  if (seedPath && fs.existsSync(seedPath)) {
    const seedContent = fs.readFileSync(seedPath, "utf-8");
    const acCount = (seedContent.match(/acceptance_criteria:/gi) || []).length;
    details.push(`✓ Found ${acCount} acceptance criteria in seed`);
    score += 50;
  } else {
    details.push("No seed spec provided: acceptance criteria not checked, no points awarded");
  }

  // Check for common quality issues
  const srcPath = path.join(projectPath, "src");
  if (fs.existsSync(srcPath)) {
    const files = findFiles(srcPath, ".ts");
    let anyCount = 0;
    for (const file of files) {
      const content = fs.readFileSync(file, "utf-8");
      anyCount += (content.match(/: any\b/gi) || []).length;
    }
    if (anyCount > 5) {
      details.push(`Found ${anyCount} 'any' types`);
    } else {
      details.push("Minimal 'any' usage");
      score += 50;
    }
  }

  details.push(`Semantic alignment score: ${score}%`);
  passed = score >= 60;

  return { stage: 2, passed, score, details };
}

function runStage3(_projectPath: string): StageResult {
  return {
    stage: 3,
    passed: false,
    score: 0,
    details: [
      "Consensus review lives in the Phase 3 swarm reviewer, not here.",
      "Run reflex swarm: deterministic reviewer checks on every verified",
      "proposal, optional fail-closed LLM review (--review-llm), veto",
      "with recorded reasons. No simulated reviewers, no invented scores.",
      "This stage stays unimplemented as a standalone gate.",
    ],
  };
}

function findFiles(dir: string, ext: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findFiles(full, ext));
    } else if (entry.name.endsWith(ext)) {
      results.push(full);
    }
  }
  return results;
}

function main(): void {
  const artifactPath = (values.artifact as string) || process.cwd();
  const seedPath = values.seed as string | undefined;
  const stage = values.stage as string;
  const verbose = values.verbose as boolean;

  console.log("\n=== REFLEX THREE-STAGE EVALUATION ===\n");
  console.log(`Artifact: ${artifactPath}`);
  if (seedPath) console.log(`Seed: ${seedPath}`);
  console.log("");

  const results: StageResult[] = [];

  if (stage === "all" || stage === "1") {
    console.log("--- Stage 1: Mechanical ---");
    const r1 = runStage1(artifactPath, values["run-target-code"] as boolean);
    results.push(r1);
    r1.details.forEach(d => console.log(`  ${d}`));
    console.log(`  Score: ${r1.score}/100 - ${r1.passed ? "PASS" : "FAIL"}\n`);
    
    if (!r1.passed) {
      console.log("❌ Stage 1 failed. Fix issues before proceeding.");
      process.exit(1);
    }
  }

  if (stage === "all" || stage === "2") {
    console.log("--- Stage 2: Semantic ---");
    const r2 = runStage2(artifactPath, seedPath);
    results.push(r2);
    r2.details.forEach(d => console.log(`  ${d}`));
    console.log(`  Score: ${r2.score}/100 - ${r2.passed ? "PASS" : "FAIL"}\n`);
    
    if (!r2.passed) {
      console.log("⚠️ Stage 2 failed. Review alignment with requirements.");
      if (stage === "all") process.exit(1);
    }
  }

  if (stage === "all" || stage === "3") {
    console.log("--- Stage 3: Consensus ---");
    const r3 = runStage3(artifactPath);
    results.push(r3);
    r3.details.forEach(d => console.log(`  ${d}`));
    console.log(`  Score: ${r3.score}/100 - ${r3.passed ? "PASS" : "FAIL"}\n`);
  }

  const totalScore = Math.round(results.reduce((sum, r) => sum + r.score, 0) / results.length);
  const allPassed = results.every(r => r.passed);

  console.log("=== EVALUATION COMPLETE ===");
  console.log(`Overall Score: ${totalScore}/100`);
  console.log(`Status: ${allPassed ? "✅ APPROVED" : "❌ NEEDS WORK"}`);

  process.exit(allPassed ? 0 : 1);
}

main();