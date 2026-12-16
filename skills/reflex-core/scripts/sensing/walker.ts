/**
 * Project walker: contained, gitignore-aware, capped file collection.
 * Read-only; symlinks are skipped, never followed.
 */
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import type { ScannedFile, WalkResult } from "./types.ts";

export const DEFAULT_MAX_FILES = 2000;
export const DEFAULT_MAX_FILE_BYTES = 512 * 1024;

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "vendor", "coverage",
  ".reflex-backup", ".reflex", ".next", ".turbo", "target", "__pycache__", ".cache",
]);

export const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const TEXT_EXTS = new Set([
  ...CODE_EXTS, ".json", ".yml", ".yaml", ".toml", ".md", ".txt",
  ".sh", ".py", ".rb", ".go", ".rs", ".java", ".php", ".env",
]);
const SKIP_FILE_SUFFIXES = [".min.js", ".min.css", ".map", ".lock", "bun.lock", "bun.lockb"];
export function toPosix(path: string): string {
  return path.split(sep).join("/");
}

export function isTestPath(rel: string): boolean {
  return /\.(test|spec)\.[tj]sx?$/.test(rel) || /(^|\/)__tests__\//.test(rel) || /(^|\/)tests?\//.test(rel);
}

export function isFixturePath(rel: string): boolean {
  return /(^|\/)(fixtures?|__fixtures__|testdata|examples?)\//.test(rel);
}

/** Basic .gitignore support: names, directory patterns, *.ext, path prefixes. Negations are not supported. */
function loadGitignore(root: string): string[] {
  const path = join(root, ".gitignore");
  if (!existsSync(path)) return [];
  try {
    return readFileSync(path, "utf-8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#") && !line.startsWith("!"));
  } catch {
    return [];
  }
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`);
}

function isIgnored(rel: string, patterns: string[]): boolean {
  const segments = rel.split("/");
  for (const raw of patterns) {
    const pattern = raw.replace(/^\//, "");
    if (pattern.endsWith("/")) {
      const dir = pattern.slice(0, -1);
      if (segments.includes(dir)) return true;
      continue;
    }
    if (pattern.includes("/")) {
      if (globToRegExp(pattern).test(rel)) return true;
      if (rel.startsWith(`${pattern}/`)) return true;
      continue;
    }
    const re = globToRegExp(pattern);
    if (segments.some((segment) => re.test(segment))) return true;
  }
  return false;
}

export function walkProject(root: string, maxFiles: number, maxFileBytes: number): WalkResult {
  const ignorePatterns = loadGitignore(root);
  const files: ScannedFile[] = [];
  let skippedFiles = 0;
  let truncated = false;

  const walk = (dir: string): void => {
    if (truncated) return;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      const abs = join(dir, entry);
      const rel = toPosix(relative(root, abs));
      let stat;
      try {
        stat = lstatSync(abs);
      } catch {
        skippedFiles += 1;
        continue;
      }
      if (stat.isSymbolicLink()) {
        skippedFiles += 1;
        continue;
      }
      if (stat.isDirectory()) {
        if (SKIP_DIRS.has(entry) || isIgnored(rel, ignorePatterns)) continue;
        walk(abs);
        continue;
      }
      if (!stat.isFile()) continue;
      const lower = entry.toLowerCase();
      const ext = extname(lower);
      const isEnvFile = lower === ".env" || lower.startsWith(".env.");
      if (!isEnvFile && !TEXT_EXTS.has(ext)) {
        skippedFiles += 1;
        continue;
      }
      if (SKIP_FILE_SUFFIXES.some((suffix) => lower.endsWith(suffix))) {
        skippedFiles += 1;
        continue;
      }
      if (isIgnored(rel, ignorePatterns)) {
        skippedFiles += 1;
        continue;
      }
      if (stat.size > maxFileBytes) {
        skippedFiles += 1;
        continue;
      }
      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }
      let content: string;
      try {
        content = readFileSync(abs, "utf-8");
      } catch {
        skippedFiles += 1;
        continue;
      }
      if (content.includes("\u0000")) {
        skippedFiles += 1;
        continue;
      }
      files.push({
        rel,
        abs,
        content,
        lines: content.split("\n"),
        isCode: CODE_EXTS.has(ext),
        isTest: isTestPath(rel),
        isFixture: isFixturePath(rel),
      });
    }
  };
  walk(root);
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { files, skippedFiles, truncated };
}
