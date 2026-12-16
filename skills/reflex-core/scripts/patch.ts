/**
 * Reflex verified patch loop (Phase 2).
 *
 * Given findings, produce a patch in isolation (git worktree on a
 * reflex/* branch, or a copied temp tree for non-git projects), prove
 * it resolves the targeted findings without regressing allowlisted
 * verification commands, and only then propose or apply it with a
 * structured receipt. The user's working tree is never the scratch
 * space: it is touched only by a verified diff that still applies
 * cleanly, and only under the approval tiers below.
 *
 * Rules that never bend:
 * - LLM output must be a unified diff. Whole-file replacement is rejected.
 * - Diff context must match exactly; a failed hunk aborts the attempt.
 * - Paths stay inside the isolation tree; lockfiles, CI config, and
 *   secret files are off limits unless explicitly allowed by flag.
 * - Verification commands come from the Phase 0 allowlist by name.
 * - autoApprove in any input file grants nothing.
 * - Receipts and stored diffs are secret-redacted.
 */

import { createHash } from "node:crypto";
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  redactSecretsInText, sortFindings, type Finding, type Severity,
} from "./findings.ts";
import { senseProject, type SensingResult } from "./sensing.ts";
import {
  ALLOWLISTED_METRICS, resolveInside, runAllowlistedMetric, runFile,
} from "./safety.ts";

export type PatchDecision = "proposed" | "applied" | "rejected";

export interface VerificationRun {
  metric: string;
  status: number;
  timedOut: boolean;
  /** Parsed failure count where measurable (bun test fails, tsc errors). */
  failures: number | null;
  outputTail: string;
}

export interface AttemptRecord {
  attempt: number;
  source: string;
  outcome: "verified" | "rejected" | "error";
  reasons: string[];
  diff: string;
  filesTouched: string[];
  changedLines: number;
  verification: VerificationRun[];
  findingsBefore: number;
  findingsAfter: number | null;
  targetedResolved: number;
  newCriticalHigh: number;
}

export interface PatchReceipt {
  id: string;
  createdAt: string;
  finishedAt: string;
  project: string;
  isolation: "git-worktree" | "temp-copy" | "none";
  branch: string | null;
  worktreePath: string | null;
  worktreeKept: boolean;
  goal: string;
  findingsTargeted: Finding[];
  baseline: {
    score: number | null;
    findings: number;
    verification: VerificationRun[];
    baselineFailed: boolean;
  };
  attempts: AttemptRecord[];
  decision: PatchDecision;
  decisionReasons: string[];
  provider: string;
  filesTouched: string[];
  diff: string;
  artifactDir: string;
  receiptPath: string;
  summaryPath: string;
  diffPath: string | null;
}

export interface PatchOptions {
  project: string;
  findings: Finding[];
  goal?: string;
  constraints?: string[];
  /** Files the LLM may touch. Defaults to the files named by findings. */
  targetFiles?: string[];
  apply?: boolean;
  allowDirty?: boolean;
  allowBaselineFailure?: boolean;
  allowCriticalApply?: boolean;
  allowSensitiveFiles?: boolean;
  keepWorktree?: boolean;
  maxAttempts?: number;
  maxFiles?: number;
  maxChangedLines?: number;
  timeBudgetMs?: number;
  artifactDir?: string;
  /** Allowlisted metric names. Defaults to project-signal selection. */
  verifyMetrics?: string[];
  /** Only mechanical codemods, never call the LLM. */
  codemodsOnly?: boolean;
  /** Skip mechanical codemods and go straight to the LLM. */
  skipCodemods?: boolean;
  /** Auto-apply verified low/medium codemod patches without --apply. */
  autoApplyMechanical?: boolean;
  /** Injected LLM for tests. Receives the prompt, returns raw output. */
  llm?: (prompt: string) => Promise<string>;
  providerLabel?: string;
}

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 0, high: 1, medium: 2, low: 3, info: 4,
};

const SENSITIVE_BASENAMES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb",
  "Cargo.lock", "Gemfile.lock", "poetry.lock", "composer.lock",
]);

export function isSensitivePath(rel: string): boolean {
  const posix = rel.split(sep).join("/");
  const base = basename(posix);
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (posix.startsWith(".github/workflows/")) return true;
  if (/^\.env($|\.)/.test(base) && !base.endsWith(".example")) return true;
  if (/\.(pem|key|p12|pfx)$/i.test(base)) return true;
  if (base === "id_rsa" || base === "id_ed25519") return true;
  return false;
}

/* ------------------------------------------------------------------ */
/* Unified diff parsing and application                                */
/* ------------------------------------------------------------------ */

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: Array<{ kind: "context" | "add" | "remove"; text: string }>;
}

export interface DiffFile {
  oldPath: string;
  newPath: string;
  hunks: DiffHunk[];
}

export interface ParsedDiff {
  files: DiffFile[];
  changedLines: number;
  raw: string;
}

function cleanDiffPath(path: string): string {
  let p = path.trim().split("\t")[0].trim();
  if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
  if (p.startsWith("a/") || p.startsWith("b/")) p = p.slice(2);
  return p;
}

/**
 * Parse a unified diff from LLM output. Anything that is not a diff,
 * including JSON whole-file replacement proposals, is rejected.
 */
export function parseUnifiedDiff(output: string): ParsedDiff {
  let text = output.trim();
  const fence = text.match(/```(?:diff|patch)?\s*\n([\s\S]*?)```/);
  if (fence) text = fence[1].trim();
  if (text.startsWith("{") || text.startsWith("[")) {
    throw new Error(
      "Whole-file or JSON replacement output is rejected; a unified diff is required",
    );
  }
  const start = text.search(/^(diff --git |--- )/m);
  if (start === -1) {
    throw new Error("LLM output is not a unified diff; aborting without writing");
  }
  text = text.slice(start);
  if (/^Binary files .* differ$/m.test(text) || /^GIT binary patch$/m.test(text)) {
    throw new Error("Binary patches are rejected");
  }

  const lines = text.split("\n");
  const files: DiffFile[] = [];
  let current: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let changedLines = 0;

  const finishHunk = (): void => {
    if (!current || !hunk) return;
    const oldSeen = hunk.lines.filter((l) => l.kind !== "add").length;
    const newSeen = hunk.lines.filter((l) => l.kind !== "remove").length;
    if (oldSeen !== hunk.oldCount || newSeen !== hunk.newCount) {
      throw new Error(
        `Malformed hunk for ${current.newPath}: header counts ${hunk.oldCount}/${hunk.newCount}, body ${oldSeen}/${newSeen}`,
      );
    }
    current.hunks.push(hunk);
    hunk = null;
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      finishHunk();
      current = null;
      continue;
    }
    if (line.startsWith("--- ")) {
      finishHunk();
      current = { oldPath: cleanDiffPath(line.slice(4)), newPath: "", hunks: [] };
      files.push(current);
      continue;
    }
    if (line.startsWith("+++ ")) {
      if (!current) throw new Error("Malformed diff: +++ without ---");
      current.newPath = cleanDiffPath(line.slice(4));
      continue;
    }
    const hunkHeader = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunkHeader) {
      if (!current || current.newPath === "") {
        throw new Error("Malformed diff: hunk without file header");
      }
      finishHunk();
      hunk = {
        oldStart: parseInt(hunkHeader[1], 10),
        oldCount: hunkHeader[2] === undefined ? 1 : parseInt(hunkHeader[2], 10),
        newStart: parseInt(hunkHeader[3], 10),
        newCount: hunkHeader[4] === undefined ? 1 : parseInt(hunkHeader[4], 10),
        lines: [],
      };
      continue;
    }
    if (hunk) {
      if (line.startsWith("\\")) continue; // "\ No newline at end of file"
      const marker = line[0];
      if (marker === " " || line === "") {
        hunk.lines.push({ kind: "context", text: line.slice(1) });
      } else if (marker === "+") {
        hunk.lines.push({ kind: "add", text: line.slice(1) });
        changedLines += 1;
      } else if (marker === "-") {
        hunk.lines.push({ kind: "remove", text: line.slice(1) });
        changedLines += 1;
      } else {
        finishHunk();
      }
    }
  }
  finishHunk();

  if (files.length === 0 || files.some((f) => f.hunks.length === 0)) {
    throw new Error("Unified diff contains no hunks; aborting without writing");
  }
  for (const file of files) {
    if (file.oldPath === "/dev/null" || file.newPath === "/dev/null") {
      throw new Error("File creation and deletion patches are rejected in Phase 2");
    }
    if (file.oldPath !== file.newPath) {
      throw new Error(`Renames are rejected in Phase 2: ${file.oldPath} -> ${file.newPath}`);
    }
  }
  return { files, changedLines, raw: text };
}

export interface ApplyDiffOptions {
  maxFiles?: number;
  maxChangedLines?: number;
  allowSensitiveFiles?: boolean;
  /** Restrict touched files to this project-relative set when provided. */
  allowedFiles?: string[];
  dryRun?: boolean;
}

export interface ApplyDiffResult {
  filesTouched: string[];
  changedLines: number;
  newContents: Map<string, string>;
}

/**
 * Validate and apply a parsed diff inside root. All files are computed
 * first; nothing is written unless every hunk context matches exactly.
 */
export function applyDiff(root: string, diff: ParsedDiff, options: ApplyDiffOptions = {}): ApplyDiffResult {
  const maxFiles = options.maxFiles ?? 5;
  const maxChangedLines = options.maxChangedLines ?? 400;
  if (diff.files.length > maxFiles) {
    throw new Error(
      `Patch touches ${diff.files.length} files, over the blast-radius cap of ${maxFiles}`,
    );
  }
  if (diff.changedLines > maxChangedLines) {
    throw new Error(
      `Patch changes ${diff.changedLines} lines, over the blast-radius cap of ${maxChangedLines}`,
    );
  }
  const allowed = options.allowedFiles
    ? new Set(options.allowedFiles.map((f) => f.split(sep).join("/")))
    : null;

  const newContents = new Map<string, string>();
  for (const file of diff.files) {
    const rel = file.newPath.split(sep).join("/");
    if (rel.startsWith("/") || rel.split("/").includes("..")) {
      throw new Error(`Patch path escapes project root: ${file.newPath}`);
    }
    const abs = resolveInside(root, rel);
    if (allowed && !allowed.has(rel)) {
      throw new Error(`Patch targets a file outside the allowed set: ${rel}`);
    }
    if (!options.allowSensitiveFiles && isSensitivePath(rel)) {
      throw new Error(
        `Patch targets a sensitive file (lockfile, CI, or secret file): ${rel}. Pass the explicit allow flag to override.`,
      );
    }
    if (!existsSync(abs) || !lstatSync(abs).isFile()) {
      throw new Error(`Patch target does not exist: ${rel}`);
    }
    const original = readFileSync(abs, "utf-8");
    if (original.includes("\0")) {
      throw new Error(`Patch target is binary: ${rel}`);
    }
    const hadTrailingNewline = original.endsWith("\n");
    const originalLines = original.split("\n");
    if (hadTrailingNewline) originalLines.pop();

    const out: string[] = [];
    let cursor = 0; // 0-based index into originalLines
    for (const hunk of file.hunks) {
      const hunkStart = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
      if (hunkStart < cursor) {
        throw new Error(`Overlapping or out-of-order hunks in ${rel}`);
      }
      while (cursor < hunkStart) {
        out.push(originalLines[cursor]);
        cursor += 1;
      }
      for (const line of hunk.lines) {
        if (line.kind === "add") {
          out.push(line.text);
        } else {
          const actual = originalLines[cursor];
          if (actual !== line.text) {
            throw new Error(
              `Context mismatch in ${rel} at line ${cursor + 1}: patch expects ${JSON.stringify(line.text.slice(0, 80))}, file has ${JSON.stringify((actual ?? "<eof>").slice(0, 80))}. Aborting, nothing written.`,
            );
          }
          if (line.kind === "context") out.push(actual);
          cursor += 1;
        }
      }
    }
    while (cursor < originalLines.length) {
      out.push(originalLines[cursor]);
      cursor += 1;
    }
    newContents.set(rel, out.join("\n") + (hadTrailingNewline ? "\n" : ""));
  }

  if (!options.dryRun) {
    for (const [rel, content] of newContents) {
      writeFileSync(resolveInside(root, rel), content);
    }
  }
  return {
    filesTouched: [...newContents.keys()],
    changedLines: diff.changedLines,
    newContents,
  };
}

/** Build a unified diff for one file from old and new content (codemods). */
export function makeUnifiedDiff(rel: string, oldContent: string, newContent: string): string {
  const oldLines = oldContent.split("\n");
  const newLines = newContent.split("\n");
  if (oldContent.endsWith("\n")) oldLines.pop();
  if (newContent.endsWith("\n")) newLines.pop();
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const context = 3;
  const ctxStart = Math.max(0, prefix - context);
  const ctxEndOld = Math.min(oldLines.length, oldLines.length - suffix + context);
  const ctxEndNew = Math.min(newLines.length, newLines.length - suffix + context);
  const oldSlice = oldLines.slice(ctxStart, ctxEndOld);
  const newSlice = newLines.slice(ctxStart, ctxEndNew);
  const removed = oldLines.slice(prefix, oldLines.length - suffix);
  const added = newLines.slice(prefix, newLines.length - suffix);
  const lines: string[] = [
    `--- a/${rel}`,
    `+++ b/${rel}`,
    `@@ -${ctxStart + 1},${oldSlice.length} +${ctxStart + 1},${newSlice.length} @@`,
  ];
  for (const line of oldLines.slice(ctxStart, prefix)) lines.push(` ${line}`);
  for (const line of removed) lines.push(`-${line}`);
  for (const line of added) lines.push(`+${line}`);
  for (const line of oldLines.slice(oldLines.length - suffix, ctxEndOld)) lines.push(` ${line}`);
  return lines.join("\n");
}

/* ------------------------------------------------------------------ */
/* Mechanical codemods (small, safe, labelled)                         */
/* ------------------------------------------------------------------ */

export interface CodemodResult {
  name: string;
  diff: string;
  rules: string[];
}

const FALLBACK_SECRET_RE =
  /((?:process\.env\.[A-Za-z0-9_]+)|(?:[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY)[A-Za-z0-9_]*))\s*(?:\|\||\?\?)\s*["'`][^"'`]{8,}["'`]/g;
const EMPTY_CATCH_RE = /catch\s*(?:\(([^)]*)\))?\s*\{\s*\}/g;

/**
 * Deterministic fixes that need no LLM:
 * - secret-hardcoded-fallback: drop the literal fallback, env-only.
 * - reliability-empty-catch: log the caught error instead of swallowing.
 * Returns null when no targeted finding is codemod-fixable.
 */
export function codemodDiff(root: string, findings: Finding[]): CodemodResult | null {
  const byFile = new Map<string, Finding[]>();
  for (const finding of findings) {
    if (finding.rule !== "secret-hardcoded-fallback" && finding.rule !== "reliability-empty-catch") {
      continue;
    }
    const list = byFile.get(finding.file) ?? [];
    list.push(finding);
    byFile.set(finding.file, list);
  }
  if (byFile.size === 0) return null;

  const diffs: string[] = [];
  const rules = new Set<string>();
  for (const [rel, fileFindings] of [...byFile.entries()].sort()) {
    const abs = resolveInside(root, rel);
    if (!existsSync(abs)) continue;
    const original = readFileSync(abs, "utf-8");
    let updated = original;
    if (fileFindings.some((f) => f.rule === "secret-hardcoded-fallback")) {
      const next = updated.replace(FALLBACK_SECRET_RE, "$1");
      if (next !== updated) rules.add("secret-hardcoded-fallback");
      updated = next;
    }
    if (fileFindings.some((f) => f.rule === "reliability-empty-catch")) {
      const next = updated.replace(EMPTY_CATCH_RE, (_m, param: string | undefined) => {
        const name = param?.trim() ? param.trim() : "error";
        return `catch (${name}) { console.error("Reflex: caught error", ${name}); }`;
      });
      if (next !== updated) rules.add("reliability-empty-catch");
      updated = next;
    }
    if (updated !== original) diffs.push(makeUnifiedDiff(rel, original, updated));
  }
  if (diffs.length === 0) return null;
  return {
    name: `codemod:${[...rules].sort().join("+")}`,
    diff: diffs.join("\n"),
    rules: [...rules],
  };
}

/* ------------------------------------------------------------------ */
/* Isolation                                                           */
/* ------------------------------------------------------------------ */

interface Isolation {
  kind: "git-worktree" | "temp-copy";
  /** Isolation root (repo toplevel for git, copy root otherwise). */
  root: string;
  /** Project directory inside the isolation root. */
  projectDir: string;
  branch: string | null;
  cleanup: (keep: boolean) => void;
}

function git(root: string, args: string[]): { stdout: string; stderr: string; status: number } {
  return runFile("git", args, { cwd: root, timeoutMs: 60_000 });
}

export function gitToplevel(project: string): string | null {
  const result = git(project, ["rev-parse", "--show-toplevel"]);
  if (result.status !== 0) return null;
  const top = result.stdout.trim();
  return top === "" ? null : resolve(top);
}

/** Porcelain status lines, ignoring Reflex's own artifact directory. */
export function dirtyEntries(repoRoot: string): string[] {
  const result = git(repoRoot, ["status", "--porcelain"]);
  if (result.status !== 0) return [];
  return result.stdout
    .split("\n")
    .filter((line) => line.trim() !== "")
    .filter((line) => !/^\?\? \.reflex\//.test(line) && !/^\?\? .*\/\.reflex\//.test(line));
}

function createIsolation(project: string, id: string, attempt: number): Isolation {
  const top = gitToplevel(project);
  const parent = mkdtempSync(join(tmpdir(), "reflex-patch-"));
  if (top) {
    const branch = `reflex/patch-${id}-${attempt}`;
    const worktreePath = join(parent, "worktree");
    const added = git(top, ["worktree", "add", "-b", branch, worktreePath, "HEAD"]);
    if (added.status !== 0) {
      rmSync(parent, { recursive: true, force: true });
      throw new Error(`git worktree add failed: ${added.stderr.trim().slice(0, 300)}`);
    }
    const prefix = relative(top, project);
    return {
      kind: "git-worktree",
      root: worktreePath,
      projectDir: prefix === "" ? worktreePath : join(worktreePath, prefix),
      branch,
      cleanup: (keep: boolean) => {
        if (keep) return;
        // The diff and reasons are already captured in the receipt, so
        // removing the worktree discards nothing unreported.
        git(top, ["worktree", "remove", "--force", worktreePath]);
        git(top, ["branch", "-D", branch]);
        rmSync(parent, { recursive: true, force: true });
      },
    };
  }
  const copyRoot = join(parent, "project");
  cpSync(project, copyRoot, {
    recursive: true,
    dereference: false,
    filter: (src: string) => {
      const name = basename(src);
      if (src !== project && [".git", "node_modules", ".reflex", ".reflex-backup"].includes(name)) {
        return false;
      }
      try {
        if (src !== project && lstatSync(src).isSymbolicLink()) return false;
      } catch {
        return false;
      }
      return true;
    },
  });
  return {
    kind: "temp-copy",
    root: copyRoot,
    projectDir: copyRoot,
    branch: null,
    cleanup: (keep: boolean) => {
      if (!keep) rmSync(parent, { recursive: true, force: true });
    },
  };
}

/* ------------------------------------------------------------------ */
/* Verification                                                        */
/* ------------------------------------------------------------------ */

export function selectVerifyMetrics(project: string, explicit?: string[]): string[] {
  if (explicit && explicit.length > 0) {
    for (const name of explicit) {
      if (!(name in ALLOWLISTED_METRICS)) {
        throw new Error(
          `Metric "${name}" is not allowlisted. Allowed: ${Object.keys(ALLOWLISTED_METRICS).join(", ")}`,
        );
      }
    }
    return [...new Set(explicit)];
  }
  const metrics: string[] = [];
  let scripts: Record<string, string> = {};
  const pkgPath = join(project, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { scripts?: Record<string, string> };
      scripts = pkg.scripts ?? {};
    } catch {
      scripts = {};
    }
  }
  if (scripts.typecheck || existsSync(join(project, "tsconfig.json"))) metrics.push("typecheck");
  if (scripts.test || existsSync(join(project, "bunfig.toml"))) metrics.push("bun-test");
  return metrics;
}

export function countFailures(metric: string, output: string): number | null {
  if (metric === "bun-test") {
    const match = output.match(/(\d+)\s+fail\b/);
    return match ? parseInt(match[1], 10) : null;
  }
  if (metric === "typecheck") {
    const matches = output.match(/error TS\d+/g);
    return matches ? matches.length : null;
  }
  return null;
}

function runVerification(metrics: string[], cwd: string, timeoutMs: number): VerificationRun[] {
  return metrics.map((metric) => {
    const result = runAllowlistedMetric(metric, cwd, timeoutMs);
    const output = `${result.stdout}\n${result.stderr}`;
    return {
      metric,
      status: result.status,
      timedOut: result.timedOut === true,
      failures: countFailures(metric, output),
      outputTail: redactSecretsInText(output.trim().slice(-800)),
    };
  });
}

/** Regression check: pass-to-fail, timeout, or measurable failure growth. */
export function verificationRegressed(
  baseline: VerificationRun[],
  after: VerificationRun[],
): string[] {
  const reasons: string[] = [];
  const afterByMetric = new Map(after.map((r) => [r.metric, r]));
  for (const base of baseline) {
    const next = afterByMetric.get(base.metric);
    if (!next) {
      reasons.push(`Verification metric ${base.metric} did not run after patch`);
      continue;
    }
    if (next.timedOut && !base.timedOut) {
      reasons.push(`Verification metric ${base.metric} timed out after patch`);
    }
    if (base.status === 0 && next.status !== 0) {
      reasons.push(`Verification metric ${base.metric} regressed: passed before, fails after`);
    } else if (
      base.failures !== null && next.failures !== null && next.failures > base.failures
    ) {
      reasons.push(
        `Verification metric ${base.metric} failures grew: ${base.failures} before, ${next.failures} after`,
      );
    }
  }
  return reasons;
}

function targetedKey(finding: Finding): string {
  return `${finding.rule}|${finding.file}`;
}

function buildPrompt(
  goal: string,
  constraints: string[],
  findings: Finding[],
  root: string,
  targetFiles: string[],
): string {
  const sections: string[] = [];
  let budget = 24_000;
  for (const rel of targetFiles) {
    const abs = resolveInside(root, rel);
    if (!existsSync(abs)) continue;
    const content = readFileSync(abs, "utf-8").slice(0, Math.min(8000, budget));
    budget -= content.length;
    sections.push(`--- FILE: ${rel} ---\n${content}`);
    if (budget <= 0) break;
  }
  const findingLines = findings.map(
    (f) => `- [${f.severity}] ${f.rule} at ${f.file}:${f.line}: ${f.message}${f.fixHint ? ` Fix hint: ${f.fixHint}` : ""}`,
  );
  return `You are a code fixer working inside an isolated worktree. Fix the findings below with the smallest correct change.

Goal: ${goal}
Constraints:
${constraints.map((c) => `- ${c}`).join("\n") || "- Smallest change that resolves each finding"}

Findings:
${findingLines.join("\n")}

Target files with current contents:
${sections.join("\n\n")}

Output ONLY a unified diff (--- a/path, +++ b/path, @@ hunks with exact context lines).
Rules:
- Only touch these files: ${targetFiles.join(", ")}
- Context lines must match the file contents exactly.
- No whole-file replacement, no JSON, no explanation, no code fences with prose.
- Never introduce shell command strings, eval, or hardcoded secrets.`;
}

/* ------------------------------------------------------------------ */
/* The loop                                                            */
/* ------------------------------------------------------------------ */

export async function runPatchLoop(options: PatchOptions): Promise<PatchReceipt> {
  const startedAt = Date.now();
  const project = resolve(options.project);
  const findings = sortFindings(options.findings);
  const goal = options.goal ?? `Resolve ${findings.length} finding(s)`;
  const constraints = options.constraints ?? [];
  const maxAttempts = Math.min(5, Math.max(1, options.maxAttempts ?? 3));
  const maxFiles = options.maxFiles ?? 5;
  const maxChangedLines = options.maxChangedLines ?? 400;
  const timeBudgetMs = options.timeBudgetMs ?? 600_000;
  const artifactDir = resolve(options.artifactDir ?? join(project, ".reflex"));
  const id = createHash("sha256")
    .update(`${project}|${findings.map((f) => f.id).join("|")}|${startedAt}`)
    .digest("hex")
    .slice(0, 12);
  const targetFiles = [
    ...new Set(
      (options.targetFiles ?? findings.map((f) => f.file)).map((f) => f.split(sep).join("/")),
    ),
  ].slice(0, maxFiles);

  const receipt: PatchReceipt = {
    id,
    createdAt: new Date(startedAt).toISOString(),
    finishedAt: "",
    project,
    isolation: "none",
    branch: null,
    worktreePath: null,
    worktreeKept: false,
    goal,
    findingsTargeted: findings,
    baseline: { score: null, findings: 0, verification: [], baselineFailed: false },
    attempts: [],
    decision: "rejected",
    decisionReasons: [],
    provider: options.providerLabel ?? (options.llm ? "injected-llm" : "codemod"),
    filesTouched: [],
    diff: "",
    artifactDir,
    receiptPath: join(artifactDir, `receipt-${id}.json`),
    summaryPath: join(artifactDir, `receipt-${id}.md`),
    diffPath: null,
  };

  const finish = (): PatchReceipt => {
    receipt.finishedAt = new Date().toISOString();
    receipt.diff = redactSecretsInText(receipt.diff);
    for (const attempt of receipt.attempts) {
      attempt.diff = redactSecretsInText(attempt.diff);
    }
    mkdirSync(artifactDir, { recursive: true });
    if (receipt.diff.trim() !== "") {
      receipt.diffPath = join(artifactDir, `patch-${id}.diff`);
      writeFileSync(receipt.diffPath, `${receipt.diff}\n`);
    }
    writeFileSync(receipt.receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    writeFileSync(receipt.summaryPath, formatReceiptSummary(receipt));
    return receipt;
  };

  if (!existsSync(project)) {
    receipt.decisionReasons.push(`Project not found: ${project}`);
    return finish();
  }
  if (findings.length === 0) {
    receipt.decisionReasons.push("No findings targeted; nothing to patch");
    return finish();
  }

  const top = gitToplevel(project);
  if (top && !options.allowDirty) {
    const dirty = dirtyEntries(top);
    if (dirty.length > 0) {
      receipt.decisionReasons.push(
        `Working tree has uncommitted changes (${dirty.length} entr${dirty.length === 1 ? "y" : "ies"}); ` +
          "commit or stash them, or pass --allow-dirty to patch from HEAD. Nothing was modified.",
      );
      return finish();
    }
  }

  let metrics: string[];
  try {
    metrics = selectVerifyMetrics(project, options.verifyMetrics);
  } catch (error) {
    receipt.decisionReasons.push((error as Error).message);
    return finish();
  }

  const targetedKeys = new Set(findings.map(targetedKey));
  let verifiedDiff: ParsedDiff | null = null;
  let verifiedSource = "";
  let baselineSensing: SensingResult | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (Date.now() - startedAt > timeBudgetMs) {
      receipt.decisionReasons.push(`Time budget of ${timeBudgetMs}ms exhausted before attempt ${attempt}`);
      break;
    }
    const record: AttemptRecord = {
      attempt,
      source: "unknown",
      outcome: "error",
      reasons: [],
      diff: "",
      filesTouched: [],
      changedLines: 0,
      verification: [],
      findingsBefore: 0,
      findingsAfter: null,
      targetedResolved: 0,
      newCriticalHigh: 0,
    };
    receipt.attempts.push(record);

    let isolation: Isolation;
    try {
      isolation = createIsolation(project, id, attempt);
    } catch (error) {
      record.reasons.push((error as Error).message);
      break;
    }
    receipt.isolation = isolation.kind;
    receipt.branch = isolation.branch;
    receipt.worktreePath = isolation.root;
    let keepIsolation = false;

    try {
      const isoProject = isolation.projectDir;
      // Reproduce first: baseline sensing and verification in isolation.
      const baseline = senseProject(isoProject);
      if (attempt === 1) {
        baselineSensing = baseline;
        receipt.baseline.score = baseline.score;
        receipt.baseline.findings = baseline.findings.length;
      }
      record.findingsBefore = baseline.findings.length;
      const present = baseline.findings.filter((f) => targetedKeys.has(targetedKey(f)));
      if (present.length === 0) {
        record.outcome = "rejected";
        record.reasons.push("Targeted findings are not present in the isolated tree; nothing to patch");
        break;
      }

      const baselineVerification = runVerification(metrics, isoProject, 180_000);
      if (attempt === 1) {
        receipt.baseline.verification = baselineVerification;
        receipt.baseline.baselineFailed = baselineVerification.some((r) => r.status !== 0);
      }
      if (baselineVerification.some((r) => r.status !== 0) && !options.allowBaselineFailure) {
        record.outcome = "rejected";
        record.reasons.push(
          "Baseline verification already fails (" +
            baselineVerification.filter((r) => r.status !== 0).map((r) => r.metric).join(", ") +
            "); fix that first or pass --allow-baseline-failure to judge by no-new-failures",
        );
        break;
      }

      // Produce a diff: codemod first when applicable, else the LLM.
      let diffText: string | null = null;
      const codemod = attempt === 1 && !options.skipCodemods ? codemodDiff(isoProject, findings) : null;
      if (codemod) {
        record.source = codemod.name;
        diffText = codemod.diff;
      } else if (options.codemodsOnly) {
        record.outcome = "rejected";
        record.reasons.push("No mechanical codemod applies to these findings and --codemods-only forbids the LLM");
        break;
      } else {
        record.source = receipt.provider;
        if (!options.llm) {
          record.reasons.push("No LLM available for patch generation; nothing was modified");
          break;
        }
        const prompt = buildPrompt(goal, constraints, findings, isoProject, targetFiles);
        try {
          diffText = await options.llm(prompt);
        } catch (error) {
          record.reasons.push(
            `LLM call failed: ${(error as Error).message}. No files were modified. ` +
              "Start Ollama locally or set REFLEX_LLM_PROVIDER and REFLEX_LLM_API_KEY.",
          );
          break;
        }
      }

      let parsed: ParsedDiff;
      try {
        parsed = parseUnifiedDiff(diffText ?? "");
        const applied = applyDiff(isoProject, parsed, {
          maxFiles,
          maxChangedLines,
          allowSensitiveFiles: options.allowSensitiveFiles,
          allowedFiles: targetFiles,
        });
        record.diff = parsed.raw;
        record.filesTouched = applied.filesTouched;
        record.changedLines = applied.changedLines;
      } catch (error) {
        record.outcome = "rejected";
        record.reasons.push((error as Error).message);
        continue;
      }

      // Verify after: sensing delta plus allowlisted verification.
      const after = senseProject(isoProject);
      record.findingsAfter = after.findings.length;
      const afterKeys = new Set(after.findings.map(targetedKey));
      record.targetedResolved = [...targetedKeys].filter((k) => !afterKeys.has(k)).length;
      const baselineIds = new Set(baseline.findings.map((f) => f.id));
      const newCriticalHigh = after.findings.filter(
        (f) => (f.severity === "critical" || f.severity === "high") && !baselineIds.has(f.id),
      );
      record.newCriticalHigh = newCriticalHigh.length;

      const afterVerification = runVerification(metrics, isoProject, 180_000);
      record.verification = afterVerification;

      const reasons: string[] = [];
      if (record.targetedResolved === 0) {
        reasons.push("Patch did not resolve any targeted finding");
      }
      if (newCriticalHigh.length > 0) {
        reasons.push(
          `Patch introduced ${newCriticalHigh.length} new critical/high finding(s): ` +
            newCriticalHigh.map((f) => `${f.rule} at ${f.file}:${f.line}`).join(", "),
        );
      }
      reasons.push(...verificationRegressed(baselineVerification, afterVerification));

      if (reasons.length > 0) {
        record.outcome = "rejected";
        record.reasons.push(...reasons);
        keepIsolation = options.keepWorktree === true;
        continue;
      }

      record.outcome = "verified";
      record.reasons.push(
        `Resolved ${record.targetedResolved} targeted finding group(s), no new critical/high, verification held`,
      );
      verifiedDiff = parsed;
      verifiedSource = record.source;
      receipt.diff = parsed.raw;
      receipt.filesTouched = record.filesTouched;
      keepIsolation = options.keepWorktree === true;
      receipt.worktreeKept = keepIsolation;
      break;
    } finally {
      isolation.cleanup(keepIsolation);
      if (!keepIsolation) {
        // Path was removed; keep the record honest. The branch name and
        // diff remain in the receipt.
        receipt.worktreePath = null;
        receipt.worktreeKept = false;
      }
    }
  }

  if (!verifiedDiff) {
    if (receipt.decisionReasons.length === 0) {
      receipt.decisionReasons.push(
        `No verified patch after ${receipt.attempts.length} attempt(s); original tree untouched`,
      );
    }
    return finish();
  }

  // Approval tiers.
  const maxSeverity = findings.reduce<Severity>(
    (worst, f) => (SEVERITY_RANK[f.severity] < SEVERITY_RANK[worst] ? f.severity : worst),
    "info",
  );
  const isCodemod = verifiedSource.startsWith("codemod:");
  const tierAllowsAuto =
    isCodemod && options.autoApplyMechanical === true && SEVERITY_RANK[maxSeverity] >= SEVERITY_RANK.medium;
  const wantsApply = options.apply === true || tierAllowsAuto;

  if (!wantsApply) {
    receipt.decision = "proposed";
    receipt.decisionReasons.push(
      "Verified patch proposed only (default tier). Review the diff and receipt, then re-run with --apply.",
    );
    return finish();
  }
  if (
    (maxSeverity === "critical" || maxSeverity === "high") &&
    !options.allowCriticalApply &&
    !tierAllowsAuto
  ) {
    receipt.decision = "proposed";
    receipt.decisionReasons.push(
      `Verified patch targets ${maxSeverity} findings; critical/high patches are propose-only unless --allow-critical-apply is passed`,
    );
    return finish();
  }

  try {
    applyDiff(project, verifiedDiff, {
      maxFiles,
      maxChangedLines,
      allowSensitiveFiles: options.allowSensitiveFiles,
      allowedFiles: targetFiles,
    });
    receipt.decision = "applied";
    receipt.decisionReasons.push(
      tierAllowsAuto && options.apply !== true
        ? "Verified mechanical patch auto-applied under the low/medium codemod tier"
        : "Verified patch applied to the working tree; it applied cleanly to current state",
    );
  } catch (error) {
    receipt.decision = "proposed";
    receipt.decisionReasons.push(
      `Verified patch no longer applies cleanly to the working tree (${(error as Error).message}); proposed only, nothing written`,
    );
  }
  void baselineSensing;
  return finish();
}

export function formatReceiptSummary(receipt: PatchReceipt): string {
  const lines: string[] = [
    `# Reflex patch receipt ${receipt.id}`,
    "",
    `- Decision: **${receipt.decision}**`,
    `- Project: ${receipt.project}`,
    `- Isolation: ${receipt.isolation}${receipt.branch ? ` (branch ${receipt.branch})` : ""}${receipt.worktreeKept && receipt.worktreePath ? `, kept at ${receipt.worktreePath}` : ""}`,
    `- Provider/source: ${receipt.provider}`,
    `- Created: ${receipt.createdAt}`,
    `- Finished: ${receipt.finishedAt}`,
    "",
    "## Findings targeted",
    ...receipt.findingsTargeted.map(
      (f) => `- [${f.severity}] ${f.rule} at ${f.file}:${f.line}: ${f.message}`,
    ),
    "",
    "## Baseline",
    `- Score: ${receipt.baseline.score ?? "not measured"}, findings: ${receipt.baseline.findings}`,
    ...receipt.baseline.verification.map(
      (r) => `- ${r.metric}: status ${r.status}${r.failures !== null ? `, failures ${r.failures}` : ""}${r.timedOut ? ", timed out" : ""}`,
    ),
    "",
    "## Attempts",
  ];
  for (const attempt of receipt.attempts) {
    lines.push(
      `- Attempt ${attempt.attempt} (${attempt.source}): ${attempt.outcome}` +
        (attempt.filesTouched.length > 0 ? `, files ${attempt.filesTouched.join(", ")}` : "") +
        `, targeted resolved ${attempt.targetedResolved}, new critical/high ${attempt.newCriticalHigh}`,
    );
    for (const reason of attempt.reasons) lines.push(`  - ${reason}`);
    for (const run of attempt.verification) {
      lines.push(`  - verify ${run.metric}: status ${run.status}${run.failures !== null ? `, failures ${run.failures}` : ""}`);
    }
  }
  lines.push("", "## Decision reasons");
  for (const reason of receipt.decisionReasons) lines.push(`- ${reason}`);
  if (receipt.diff.trim() !== "") {
    lines.push("", "## Diff (secret-redacted)", "", "```diff", receipt.diff, "```");
  }
  lines.push("");
  return lines.join("\n");
}
