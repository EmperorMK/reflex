#!/usr/bin/env bun
/**
 * Reflex Evolve - prescription executor on the Phase 2 verified patch loop.
 *
 * Default is dry-run: validate the prescription, build a proposal
 * prompt from the real target file contents, and write a proposal
 * artifact. Nothing in the project is modified.
 *
 * Applying requires the explicit --apply flag. A prescription file can
 * never grant approval (autoApprove is ignored), can never supply a
 * shell command (metricCommand is ignored with a warning; only an
 * allowlisted metricName may run), and can only target files inside
 * the project, capped by the blast-radius limit. Backups of every
 * touched file are preserved, never deleted by this script.
 */

import { parseArgs } from "node:util";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { resolveInside } from "../../reflex-core/scripts/safety.ts";

export interface Prescription {
  id?: string;
  goal: string;
  metric: string;
  constraints: string[];
  targetFiles: string[];
  currentValue?: number;
  targetValue?: number;
  metricName?: string | null;
  governorRules?: { blastRadius?: number; regressionThreshold?: number };
  [key: string]: unknown;
}

export function validatePrescription(raw: unknown): Prescription {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Prescription must be a JSON object");
  }
  const p = raw as Record<string, unknown>;
  if (typeof p.goal !== "string" || p.goal.trim() === "") {
    throw new Error("Prescription.goal must be a non-empty string");
  }
  if (typeof p.metric !== "string" || p.metric.trim() === "") {
    throw new Error("Prescription.metric must be a non-empty string");
  }
  if (!Array.isArray(p.constraints) || !p.constraints.every((c) => typeof c === "string")) {
    throw new Error("Prescription.constraints must be an array of strings");
  }
  if (
    !Array.isArray(p.targetFiles) ||
    p.targetFiles.length === 0 ||
    !p.targetFiles.every((f) => typeof f === "string" && f.trim() !== "")
  ) {
    throw new Error("Prescription.targetFiles must be a non-empty array of paths");
  }
  if (p.metricName !== undefined && p.metricName !== null && typeof p.metricName !== "string") {
    throw new Error("Prescription.metricName must be a string naming an allowlisted metric");
  }
  return p as Prescription;
}

/** Expand targetFiles (literal paths or simple ** and * globs) inside the project. */
export function expandTargetFiles(projectPath: string, targetFiles: string[], cap: number): string[] {
  const found = new Set<string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === ".git" || entry === ".reflex-backup") continue;
      const full = join(dir, entry);
      const stat = statSync(full);
      if (stat.isDirectory()) walk(full);
      else found.add(full);
    }
  };

  const results: string[] = [];
  for (const target of targetFiles) {
    if (target.includes("*")) {
      const suffix = target.split("*").pop() ?? "";
      const prefix = target.split("*")[0].replace(/\/$/, "");
      const baseDir = resolveInside(projectPath, prefix === "" ? "." : prefix);
      if (!existsSync(baseDir)) continue;
      found.clear();
      walk(baseDir);
      for (const file of [...found].sort()) {
        if (suffix === "" || file.endsWith(suffix)) results.push(file);
      }
    } else {
      const contained = resolveInside(projectPath, target);
      if (existsSync(contained) && statSync(contained).isFile()) results.push(contained);
    }
  }
  const unique = [...new Set(results)];
  if (unique.length > cap) {
    throw new Error(
      `Prescription targets ${unique.length} files, over the blast-radius cap of ${cap}. Narrow targetFiles.`,
    );
  }
  return unique;
}

export function generateFixPrompt(prescription: Prescription, projectPath: string, files: string[]): string {
  const sections = files.map((file) => {
    const rel = relative(projectPath, file);
    const content = readFileSync(file, "utf-8");
    return `--- FILE: ${rel} ---\n${content.slice(0, 8000)}`;
  });
  return `You are a code fixer. Apply the following improvement.

Goal: ${prescription.goal}
Constraints:
${prescription.constraints.map((c) => `- ${c}`).join("\n")}

Current metric value: ${prescription.currentValue ?? "unknown"}
Target: ${prescription.targetValue ?? "unknown"}

Target files with their current contents:
${sections.join("\n\n")}

Output ONLY a unified diff (--- a/path, +++ b/path, @@ hunks with exact context).
Only include files you actually change. Do not invent paths. Whole-file
replacement and JSON output are rejected.`;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      prescription: { type: "string" },
      project: { type: "string", short: "p", default: process.cwd() },
      "dry-run": { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
      approve: { type: "boolean", default: false },
      output: { type: "string" },
      verbose: { type: "boolean", default: false },
      "allow-critical-apply": { type: "boolean", default: false },
      "allow-dirty": { type: "boolean", default: false },
      "allow-baseline-failure": { type: "boolean", default: false },
      "keep-worktree": { type: "boolean", default: false },
      "codemods-only": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: false,
  });

  if (values.help) {
    console.log(`
Reflex Evolve - prescription executor (verified patch loop, propose-only by default)

Usage:
  reflex evolve --prescription <file> [--project <dir>] [--apply]

The prescription runs through the Phase 2 patch loop: isolated git
worktree (or temp copy), diff-only patches, baseline and after
verification, receipts in .reflex/. Dry-run maps to propose-only.
--apply writes only a verified patch, and critical/high patches
also need --allow-critical-apply.

Safety:
  - autoApprove inside a prescription grants nothing.
  - metricCommand inside a prescription is ignored, never executed.
  - Whole-file replacement output is rejected.
`);
    return;
  }

  const prescriptionPath = values.prescription as string | undefined;
  if (!prescriptionPath) {
    console.error("Error: --prescription <file> is required");
    process.exitCode = 1;
    return;
  }
  // Dynamic import avoids a module cycle: patch.ts reuses
  // validatePrescription from this file.
  const { runPatchCli } = await import("./patch.ts");
  process.exitCode = await runPatchCli({
    prescription: prescriptionPath,
    project: values.project as string,
    apply: (values.apply as boolean) && !(values["dry-run"] as boolean),
    "allow-critical-apply": values["allow-critical-apply"] as boolean,
    "allow-dirty": values["allow-dirty"] as boolean,
    "allow-baseline-failure": values["allow-baseline-failure"] as boolean,
    "keep-worktree": values["keep-worktree"] as boolean,
    "codemods-only": values["codemods-only"] as boolean,
    "artifact-dir": values.output
      ? dirname(resolve(values.output as string))
      : undefined,
  });
}

if (import.meta.main) {
  main().catch((error) => {
    console.error((error as Error).message);
    process.exit(1);
  });
}
