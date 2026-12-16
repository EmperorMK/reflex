/**
 * Unified diff parsing, validation, and application. Whole-file
 * replacement is rejected; context must match exactly; paths stay
 * inside the root; sensitive files are off limits without a flag.
 * All files are computed before anything is written.
 */
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { basename, sep } from "node:path";
import { resolveInside } from "../safety.ts";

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
