#!/usr/bin/env bun
/**
 * Reflex Pre-commit - Quality gate before commit
 * 
 * Features from CodeRabbit CLI:
 * - Quick checks before commit
 * - Block commits that fail quality threshold
 * - Auto-fix what's safe to fix
 */

import { parseArgs } from "node:util";
import { runFile } from "../../reflex-core/scripts/safety.ts";
import { copyFileSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

function getStagedFiles(): string[] {
  const result = runFile("git", ["diff", "--cached", "--name-only"]);
  return result.status === 0
    ? result.stdout.trim().split("\n").filter((f) => f.length > 0)
    : [];
}

function getChangedLines(): number {
  const result = runFile("git", ["diff", "--cached", "--stat"]);
  const match = result.stdout.match(/(\d+) insertion/);
  return match ? parseInt(match[1], 10) : 0;
}

interface CheckResult {
  name: string;
  passed: boolean;
  message: string;
  autoFixable: boolean;
}

async function runChecks(files: string[]): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  
  // Check 1: TypeScript/JavaScript files
  const tsFiles = files.filter(f => /\.(ts|tsx|js|jsx)$/.test(f));
  
  if (tsFiles.length > 0) {
    // TypeScript check
    const tsc = runFile("bunx", ["tsc", "--noEmit"], { timeoutMs: 180_000 });
    results.push({
      name: "TypeScript",
      passed: tsc.status === 0,
      message: tsc.status === 0 ? "No type errors" : "Type errors found",
      autoFixable: false,
    });
    
    // ESLint check
    // Argument array: staged filenames can never inject shell syntax.
    const eslint = runFile("bunx", ["eslint", "--max-warnings", "0", ...tsFiles], { timeoutMs: 180_000 });
    results.push({
      name: "ESLint",
      passed: eslint.status === 0,
      message: eslint.status === 0 ? "No lint issues" : "Lint errors found",
      autoFixable: true,
    });
  }
  
  // Check 2: Test files
  const testFiles = files.filter(f => /\.(test|spec)\.(ts|tsx|js|jsx)$/.test(f));
  if (testFiles.length > 0) {
    const tests = runFile("bun", ["test"], { timeoutMs: 300_000 });
    results.push({
      name: "Tests",
      passed: tests.status === 0,
      message: tests.status === 0 ? "Tests passed" : "Tests failed",
      autoFixable: false,
    });
  }
  
  // Check 3: No console.log
  if (tsFiles.length > 0) {
    let hasConsole = false;
    for (const file of tsFiles) {
      if (existsSync(file)) {
        const content = readFileSync(file, 'utf-8');
        if (content.includes('console.log')) {
          hasConsole = true;
          break;
        }
      }
    }
    results.push({ 
      name: "No console.log", 
      passed: !hasConsole, 
      message: hasConsole ? "Remove console.log statements" : "No console.log found",
      autoFixable: false,
    });
  }
  
  // Check 4: No TODO/FIXME
  if (tsFiles.length > 0) {
    let hasTodos = false;
    for (const file of tsFiles) {
      if (existsSync(file)) {
        const content = readFileSync(file, 'utf-8');
        if (/\/\/\s*TODO|\/\/\s*FIXME/.test(content)) {
          hasTodos = true;
          break;
        }
      }
    }
    results.push({ 
      name: "No TODOs", 
      passed: !hasTodos, 
      message: hasTodos ? "Resolve TODO/FIXME comments" : "No TODOs found",
      autoFixable: false,
    });
  }
  
  // Check 5: Package.json changes
  if (files.includes('package.json')) {
    results.push({ 
      name: "Package.json", 
      passed: true, 
      message: "Review dependency changes manually",
      autoFixable: false,
    });
  }
  
  // Default pass if no checks ran
  if (results.length === 0) {
    results.push({ name: "No checks", passed: true, message: "No applicable checks", autoFixable: false });
  }
  
  return results;
}

function generateReport(results: CheckResult[], files: string[]): string {
  const lines: string[] = [];
  
  lines.push("═".repeat(60));
  lines.push("  🔍 REFLEX PRE-COMMIT CHECK");
  lines.push("═".repeat(60));
  
  lines.push(`\n  Staged files: ${files.length}`);
  lines.push(`  Changed lines: ${getChangedLines()}`);
  
  lines.push("\n  Checks:");
  
  const passed = results.filter(r => r.passed);
  const failed = results.filter(r => !r.passed);
  
  for (const result of passed) {
    lines.push(`  ✅ ${result.name}: ${result.message}`);
  }
  
  for (const result of failed) {
    const fixFlag = result.autoFixable ? " (auto-fixable)" : "";
    lines.push(`  ❌ ${result.name}: ${result.message}${fixFlag}`);
  }
  
  lines.push("\n" + "─".repeat(60));
  
  if (failed.length === 0) {
    lines.push("  ✅ All checks passed! Safe to commit.");
  } else {
    lines.push(`  ❌ ${failed.length} check(s) failed.`);
    
    const autoFixable = failed.filter(r => r.autoFixable);
    if (autoFixable.length > 0) {
      lines.push("\n  Auto-fix with: reflex pre-commit --fix");
    }
  }
  
  lines.push("═".repeat(60));
  
  return lines.join("\n");
}

function installHook(): void {
  const gitDir = runFile("git", ["rev-parse", "--git-dir"]);
  if (gitDir.status !== 0) {
    console.error("Not a git repository; cannot install hook.");
    process.exit(1);
  }
  const hookPath = join(gitDir.stdout.trim(), "hooks", "pre-commit");
  if (existsSync(hookPath)) {
    const backupPath = `${hookPath}.reflex-backup-${Date.now()}`;
    copyFileSync(hookPath, backupPath);
    console.log(`Existing hook backed up to: ${backupPath}`);
  }
  const hookContent = `#!/bin/sh
# Reflex pre-commit hook
reflex pre-commit
status=$?
if [ $status -ne 0 ]; then
  echo "Reflex pre-commit checks failed. Fix issues before committing."
  exit 1
fi
`;
  writeFileSync(hookPath, hookContent, { mode: 0o755 });
  console.log(`\nPre-commit hook installed at: ${hookPath}\n`);
}

// Main
const { values } = parseArgs({
  options: {
    install: { type: "boolean", default: false },
    fix: { type: "boolean", default: false },
    force: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  strict: false,
});

if (values.help) {
  console.log(`
Reflex Pre-commit - Quality gate before commit

Usage:
  reflex pre-commit [options]

Options:
  --install    Install as git pre-commit hook
  --fix        Auto-fix what's safe to fix
  --force      Bypass failed checks (use with caution)
  -h, --help   Show this help

Examples:
  reflex pre-commit              # Run checks
  reflex pre-commit --install    # Install git hook
  reflex pre-commit --fix        # Fix and re-check
`);
  process.exit(0);
}

if (values.install) {
  installHook();
  process.exit(0);
}

const stagedFiles = getStagedFiles();

if (stagedFiles.length === 0) {
  console.log("\n  No staged files to check.\n");
  process.exit(0);
}

const results = await runChecks(stagedFiles);

// Auto-fix if requested
if (values.fix) {
  const toFix = results.filter(r => !r.passed && r.autoFixable);
  
  for (const fix of toFix) {
    if (fix.name === "ESLint") {
      console.log(`\n  Auto-fixing ESLint issues...`);
      const fixFiles = stagedFiles.filter((f) => /\.(ts|tsx|js|jsx)$/.test(f));
      const fixResult = runFile("bunx", ["eslint", "--fix", ...fixFiles], { timeoutMs: 180_000 });
      console.log(
        fixResult.status === 0
          ? "  Fixed ESLint issues\n"
          : "  Some issues could not be auto-fixed\n",
      );
    }
  }
  
  // Re-run checks after fix
  const newResults = await runChecks(stagedFiles);
  console.log(generateReport(newResults, stagedFiles));
  
  if (newResults.every(r => r.passed) || values.force) {
    process.exit(0);
  } else {
    process.exit(1);
  }
}

console.log(generateReport(results, stagedFiles));

if (results.every(r => r.passed) || values.force) {
  process.exit(0);
} else {
  process.exit(1);
}