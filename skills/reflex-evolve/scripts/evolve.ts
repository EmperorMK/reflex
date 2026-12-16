#!/usr/bin/env bun
/**
 * Reflex Evolve - prescription executor, Phase 0 safety gates.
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
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { callLLMWithContext, getConfig, isConfigured } from "../../reflex-core/scripts/llm-client.ts";
import {
  ALLOWLISTED_METRICS, resolveInside, runAllowlistedMetric,
} from "../../reflex-core/scripts/safety.ts";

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

Output ONLY a JSON object:
{"files": [{"path": "<relative path from the list above>", "content": "<full new file content>"}]}
Only include files you actually change. Do not invent paths.`;
}

function parseProposal(response: string, projectPath: string, allowed: string[]): Array<{ path: string; content: string }> {
  const match = response.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("LLM proposal was not valid JSON; aborting without writing");
  const parsed = JSON.parse(match[0]) as { files?: Array<{ path?: unknown; content?: unknown }> };
  if (!Array.isArray(parsed.files) || parsed.files.length === 0) {
    throw new Error("LLM proposal has no files; aborting without writing");
  }
  const allowedSet = new Set(allowed);
  return parsed.files.map((file) => {
    if (typeof file.path !== "string" || typeof file.content !== "string") {
      throw new Error("LLM proposal has a malformed file entry; aborting without writing");
    }
    const contained = resolveInside(projectPath, file.path);
    if (!allowedSet.has(contained)) {
      throw new Error(`LLM proposal targets a file outside the prescription: ${file.path}`);
    }
    return { path: contained, content: file.content };
  });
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
      help: { type: "boolean", short: "h", default: false },
    },
    strict: false,
  });

  if (values.help) {
    console.log(`
Reflex Evolve - prescription executor (dry-run by default)

Usage:
  reflex evolve --prescription <file> [--project <dir>] [--apply]

Options:
  --prescription <file>  Path to prescription JSON (schema-validated)
  -p, --project <dir>    Target project (default: current directory)
  --apply                Actually write changes. Without this flag the
                         run is a dry-run proposal and writes nothing
                         in the project.
  --output <file>        Proposal artifact path (dry-run)
  --verbose              Show detailed output
  -h, --help             Show this help

Safety:
  - autoApprove inside a prescription grants nothing.
  - metricCommand inside a prescription is ignored, never executed.
    Only metricName naming an allowlisted metric (${Object.keys(ALLOWLISTED_METRICS).join(", ")}) may run.
  - Writes target only prescribed files inside the project, capped by
    blast radius, with backups preserved under .reflex-backup/.
`);
    return;
  }

  const prescriptionPath = values.prescription as string | undefined;
  if (!prescriptionPath) {
    console.error("Error: --prescription <file> is required");
    process.exitCode = 1;
    return;
  }
  if (!existsSync(prescriptionPath)) {
    console.error(`Error: Prescription not found: ${prescriptionPath}`);
    process.exitCode = 1;
    return;
  }

  const projectPath = resolve(values.project as string);
  const apply = values.apply as boolean;

  let prescription: Prescription;
  try {
    prescription = validatePrescription(JSON.parse(readFileSync(prescriptionPath, "utf-8")));
  } catch (error) {
    console.error(`Invalid prescription: ${(error as Error).message}`);
    process.exitCode = 1;
    return;
  }

  if ("metricCommand" in prescription) {
    console.error("Warning: prescription.metricCommand is ignored and will never be executed.");
  }
  if (prescription.autoApprove) {
    console.error("Note: prescription.autoApprove grants nothing; --apply is the only approval.");
  }

  const cap = Math.min(
    prescription.governorRules?.blastRadius ?? 5,
    parseInt(process.env.REFLEX_MAX_FILES_PER_CYCLE ?? "5", 10) || 5,
  );

  let targetFiles: string[];
  try {
    targetFiles = expandTargetFiles(projectPath, prescription.targetFiles, cap);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
    return;
  }
  if (targetFiles.length === 0) {
    console.error("No prescribed target files exist inside the project. Nothing to do.");
    process.exitCode = 1;
    return;
  }

  console.log(`Prescription: ${basename(prescriptionPath)}`);
  console.log(`Metric: ${prescription.metric}`);
  console.log(`Mode: ${apply ? "APPLY (explicit --apply)" : "dry-run proposal (default)"}`);
  console.log(`Target files (${targetFiles.length}/${cap}):`);
  for (const file of targetFiles) console.log(`  - ${relative(projectPath, file)}`);

  if (!isConfigured()) {
    console.error("LLM not configured. Use local Ollama (default) or set REFLEX_LLM_PROVIDER and REFLEX_LLM_API_KEY.");
    process.exitCode = 1;
    return;
  }
  const config = getConfig();
  console.log(`LLM: ${config.provider} (${config.model})`);

  const prompt = generateFixPrompt(prescription, projectPath, targetFiles);
  let response: string;
  try {
    response = await callLLMWithContext(prompt, projectPath);
  } catch (error) {
    console.error(
      `LLM call failed (${config.provider} at ${config.endpoint}): ${(error as Error).message}. ` +
        "No project files were modified. Start Ollama locally or set REFLEX_LLM_PROVIDER and REFLEX_LLM_API_KEY.",
    );
    process.exitCode = 1;
    return;
  }

  let proposal: Array<{ path: string; content: string }>;
  try {
    proposal = parseProposal(response, projectPath, targetFiles);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
    return;
  }

  const artifact = {
    prescription: prescription.id ?? basename(prescriptionPath),
    generated: new Date().toISOString(),
    applied: apply,
    files: proposal.map((f) => ({
      path: relative(projectPath, f.path),
      beforeBytes: readFileSync(f.path, "utf-8").length,
      afterBytes: f.content.length,
      content: f.content,
    })),
  };

  if (!apply) {
    const outputPath = (values.output as string) || resolve(process.cwd(), "reflex-proposal.json");
    writeFileSync(outputPath, JSON.stringify(artifact, null, 2));
    console.log(`Dry run: proposal written to ${outputPath}. No project files were modified.`);
    console.log("Review it, then re-run with --apply to write the changes.");
    return;
  }

  // Apply: back up every touched file first, preserve the backup.
  const backupDir = join(projectPath, ".reflex-backup", `reflex-backup-${Date.now()}`);
  for (const file of proposal) {
    const rel = relative(projectPath, file.path);
    const backupPath = join(backupDir, rel);
    mkdirSync(dirname(backupPath), { recursive: true });
    copyFileSync(file.path, backupPath);
  }
  console.log(`Backup preserved at ${backupDir}`);

  const metricName = prescription.metricName;
  const runMetric = (): number | null => {
    if (!metricName) return null;
    if (!(metricName in ALLOWLISTED_METRICS)) {
      console.error(`Warning: metricName "${metricName}" is not allowlisted; skipping metric run.`);
      return null;
    }
    const result = runAllowlistedMetric(metricName, projectPath);
    return result.status === 0 ? 1 : 0;
  };

  const before = runMetric();
  for (const file of proposal) {
    writeFileSync(file.path, file.content);
    console.log(`Wrote ${relative(projectPath, file.path)}`);
  }
  const after = runMetric();

  if (before !== null && after !== null && after < before) {
    console.error("Allowlisted metric regressed. Restoring from backup.");
    for (const file of proposal) {
      copyFileSync(join(backupDir, relative(projectPath, file.path)), file.path);
    }
    console.error(`Restored. Backup kept at ${backupDir}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Applied ${proposal.length} file(s). Backup kept at ${backupDir}`);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error((error as Error).message);
    process.exit(1);
  });
}
