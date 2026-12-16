/**
 * Reflex sensing engine (Phase 1): real, deterministic detectors.
 *
 * Read-only and offline. Detectors never execute target project code,
 * never touch the network, and stay inside the project root. The only
 * external process is the TypeScript compiler (tsc --noEmit) when the
 * target has a tsconfig and typescript is available locally; that runs
 * the compiler, not target code, with a secret-scrubbed environment.
 *
 * Honesty rules:
 * - Anything not measured is listed in `unmeasured` with a reason.
 * - No CVE database is consulted, so dependency findings cover only
 *   offline-observable risk (lockfile, ranges, URLs, install scripts).
 * - Heuristic signals are labelled as heuristics with low or medium
 *   confidence. There are no invented metric constants.
 */

import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import {
  CATEGORIES,
  computeScore,
  dedupeFindings,
  downgradeSeverity,
  makeFinding,
  redactSecretValue,
  sortFindings,
  summarizeFindings,
  type Category,
  type Confidence,
  type Finding,
  type FindingsSummary,
  type Severity,
} from "./findings.ts";
import { resolveInside, runFile } from "./safety.ts";

export interface Unmeasured {
  category: Category;
  detector: string;
  reason: string;
}

export interface CategoryMetric {
  name: Category;
  /** Number of findings in this category. */
  value: number;
  target: number;
  weight: number;
  status: string;
  /** 100 minus capped severity deduction for this category, 0 when unmeasured. */
  score: number;
  details: string;
  measured: boolean;
}

export interface SensingSummary extends FindingsSummary {
  scannedFiles: number;
  skippedFiles: number;
  truncated: boolean;
  linesOfCode: number;
  sourceFiles: number;
  testFiles: number;
  /** Tested source files / source files, null when there are no source files. */
  testFileRatio: number | null;
  todoCount: number;
}

export interface SensingResult {
  project: string;
  findings: Finding[];
  summary: SensingSummary;
  measured: Category[];
  unmeasured: Unmeasured[];
  score: number | null;
  /** Compatibility aliases for Phase 0 consumers. */
  compositeScore: number;
  metrics: CategoryMetric[];
  weakestMetric: string;
}

export interface SenseOptions {
  maxFiles?: number;
  maxFileBytes?: number;
  runTypecheck?: boolean;
  categories?: Category[];
}

const DEFAULT_MAX_FILES = 2000;
const DEFAULT_MAX_FILE_BYTES = 512 * 1024;

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "vendor", "coverage",
  ".reflex-backup", ".reflex", ".next", ".turbo", "target", "__pycache__", ".cache",
]);

const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const TEXT_EXTS = new Set([
  ...CODE_EXTS, ".json", ".yml", ".yaml", ".toml", ".md", ".txt",
  ".sh", ".py", ".rb", ".go", ".rs", ".java", ".php", ".env",
]);
const SKIP_FILE_SUFFIXES = [".min.js", ".min.css", ".map", ".lock", "bun.lock", "bun.lockb"];

interface ScannedFile {
  rel: string;
  abs: string;
  content: string;
  lines: string[];
  isCode: boolean;
  isTest: boolean;
  isFixture: boolean;
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function isTestPath(rel: string): boolean {
  return /\.(test|spec)\.[tj]sx?$/.test(rel) || /(^|\/)__tests__\//.test(rel) || /(^|\/)tests?\//.test(rel);
}

function isFixturePath(rel: string): boolean {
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

interface WalkResult {
  files: ScannedFile[];
  skippedFiles: number;
  truncated: boolean;
}

function walkProject(root: string, maxFiles: number, maxFileBytes: number): WalkResult {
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

const PLACEHOLDER_VALUE =
  /(example|placeholder|changeme|change-me|your[-_]|xxx+|<[^>]+>|\$\{|process\.env|redacted|sample|dummy|fake|test[-_]?key|not[-_]?a[-_]?secret|insert|replace)/i;

function isPlaceholder(value: string): boolean {
  return PLACEHOLDER_VALUE.test(value) || /^(.)\1+$/.test(value);
}

interface RuleHit {
  rule: string;
  category: Category;
  severity: Severity;
  confidence: Confidence;
  source: string;
  message: string;
  evidence: string;
  column: number;
  fixHint?: string;
}

function secretHits(file: ScannedFile, line: string): RuleHit[] {
  const hits: RuleHit[] = [];
  const downgrade = file.isTest || file.isFixture ? 2 : 0;
  const push = (
    rule: string,
    severity: Severity,
    confidence: Confidence,
    message: string,
    evidence: string,
    column: number,
    fixHint: string,
  ): void => {
    hits.push({
      rule, category: "security", severity: downgradeSeverity(severity, downgrade),
      confidence, source: "secrets", message, evidence, column, fixHint,
    });
  };

  const privateKey = /^-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/.exec(line.trim());
  if (privateKey) {
    push("secret-private-key", "critical", "high", "Private key material committed in source",
      "-----BEGIN PRIVATE KEY----- (redacted)", 1,
      "Remove the key, rotate it, and load it from a secret store or environment variable.");
    return hits;
  }

  const known: Array<{ rule: string; pattern: RegExp; label: string }> = [
    { rule: "secret-aws-access-key", pattern: /\b(AKIA[0-9A-Z]{16})\b/, label: "AWS access key id" },
    { rule: "secret-github-token", pattern: /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/, label: "GitHub token" },
    { rule: "secret-slack-token", pattern: /\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/, label: "Slack token" },
  ];
  for (const { rule, pattern, label } of known) {
    const match = pattern.exec(line);
    if (match && !isPlaceholder(match[1])) {
      push(rule, "critical", "high", `Hardcoded ${label} in source`,
        `${label}: ${redactSecretValue(match[1])}`, match.index + 1,
        "Revoke and rotate this credential, then load it from the environment or a secret store.");
    }
  }
  if (hits.length > 0) return hits;

  const bearer = /\bBearer\s+([A-Za-z0-9._~+/=-]{16,})/.exec(line);
  if (bearer && !isPlaceholder(bearer[1]) && !line.includes("${")) {
    push("secret-bearer-token", "high", "medium", "Hardcoded bearer token in source",
      `Bearer ${redactSecretValue(bearer[1])}`, bearer.index + 1,
      "Move the token to the environment or a secret store and rotate it.");
    return hits;
  }

  const basicAuth = /[a-z][a-z0-9+.-]*:\/\/([^/\s:@]+):([^@\s/]{4,})@/i.exec(line);
  if (basicAuth && !isPlaceholder(basicAuth[2])) {
    push("secret-url-credentials", "high", "high", "Credentials embedded in a URL",
      `URL credentials for user ${basicAuth[1]}: ${redactSecretValue(basicAuth[2])}`,
      basicAuth.index + 1,
      "Remove credentials from the URL and rotate the password.");
    return hits;
  }

  // Fallback secrets: process.env.X || "literal" or SECRET || "literal".
  const fallback =
    /(?:process\.env\.([A-Za-z0-9_]+)|([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY)[A-Za-z0-9_]*))\s*(?:\|\||\?\?)\s*["'`]([^"'`]{4,})["'`]/.exec(line);
  if (fallback) {
    const name = fallback[1] ?? fallback[2] ?? "";
    const numericConfig = /(_MAX_TOKENS|_TOKEN_COUNT|_TOKENS)$/.test(name) || /^\d+(\.\d+)?$/.test(fallback[3]);
    if (!numericConfig && fallback[3].length >= 8 &&
        /(SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE|AUTH)/i.test(name) && !isPlaceholder(fallback[3])) {
      push("secret-hardcoded-fallback", "critical", "high",
        `Hardcoded fallback secret for ${name}: the literal is used whenever the environment variable is unset`,
        `${name} fallback: ${redactSecretValue(fallback[3])}`, fallback.index + 1,
        "Fail closed when the secret is unset. Never ship a fallback credential.");
      return hits;
    }
  }

  // Generic assignments in code and config.
  const assignment =
    /\b(api[_-]?key|secret|password|passwd|pwd|access[_-]?token|auth[_-]?token|token)\b\s*[:=]\s*["'`]([^"'`\s]{8,})["'`]/i.exec(line);
  if (assignment && !isPlaceholder(assignment[2])) {
    push("secret-hardcoded-assignment", "high", "medium",
      `Hardcoded ${assignment[1]} value in source`,
      `${assignment[1]} = "${redactSecretValue(assignment[2])}"`, assignment.index + 1,
      "Load secrets from the environment or a secret store and rotate this value.");
    return hits;
  }

  // Unquoted KEY=value in env-style files.
  if (/(^|\/)\.env(\.|$)/.test(file.rel) && !file.rel.endsWith(".example")) {
    const envAssign = /^([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY|PRIVATE)[A-Z0-9_]*)\s*=\s*([^\s"']{8,})$/.exec(line.trim());
    if (envAssign && !isPlaceholder(envAssign[2])) {
      push("secret-env-file", "high", "medium",
        `Secret ${envAssign[1]} present in a committed env file`,
        `${envAssign[1]}=${redactSecretValue(envAssign[2])}`, 1,
        "Keep env files out of version control and rotate this value.");
    }
  }
  return hits;
}

function stripLineComment(line: string): string {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("#")) return "";
  return line;
}

/** True when index sits inside a single or double quoted string on this line. */
function isInsideQuotedString(line: string, index: number): boolean {
  let quote: string | null = null;
  for (let i = 0; i < index && i < line.length; i += 1) {
    const ch = line[i];
    if (quote !== null) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    }
  }
  return quote !== null;
}

function dangerousHits(file: ScannedFile, line: string): RuleHit[] {
  if (!file.isCode) return [];
  const code = stripLineComment(line);
  if (code === "") return [];
  const hits: RuleHit[] = [];
  const downgrade = file.isTest || file.isFixture ? 2 : 0;
  const push = (
    rule: string,
    severity: Severity,
    confidence: Confidence,
    message: string,
    column: number,
    fixHint: string,
  ): void => {
    hits.push({
      rule, category: "security", severity: downgradeSeverity(severity, downgrade),
      confidence, source: "dangerous-patterns", message,
      evidence: line.trim().slice(0, 120), column, fixHint,
    });
  };

  const evalMatch = /\beval\s*\(\s*([^)]*)/.exec(code);
  if (evalMatch && !isInsideQuotedString(code, evalMatch.index)) {
    const arg = evalMatch[1].trim();
    const literalOnly = /^["'`][^"'`]*["'`]$/.test(arg) && !arg.includes("${");
    push("dangerous-eval", literalOnly ? "medium" : "critical", "high",
      literalOnly ? "eval() called with a string literal" : "eval() executes dynamically built code",
      evalMatch.index + 1, "Remove eval. Parse data with JSON.parse or a real parser instead.");
  }

  const functionMatch = /\b(?:new\s+)?Function\s*\(\s*([^)]*)/.exec(code);
  if (functionMatch && !isInsideQuotedString(code, functionMatch.index) && !/^\s*(type|interface)\b/.test(code)) {
    const arg = functionMatch[1].trim();
    const literalOnly = /^["'`][^"'`]*["'`]$/.test(arg) && !arg.includes("${");
    push("dangerous-function-constructor", literalOnly ? "medium" : "high", "high",
      "Function constructor compiles code at runtime, equivalent to eval",
      functionMatch.index + 1, "Replace dynamic code generation with a lookup table or real function.");
  }

  const shellTrue = /\bshell\s*:\s*true\b/.exec(code);
  if (shellTrue && !isInsideQuotedString(code, shellTrue.index)) {
    push("dangerous-shell-true", "high", "high",
      "Child process spawned through a shell (shell option enabled): arguments are exposed to shell injection",
      shellTrue.index + 1,
      "Spawn with an argument array and the shell disabled so metacharacters stay inert.");
  }

  const execInterp =
    /\b(exec|execSync|spawn|spawnSync|execFile|execFileSync)\s*\(([^;]*)/.exec(code);
  if (execInterp && (/`[^`]*\$\{/.test(execInterp[2]) || /["'`]\s*\+/.test(execInterp[2]))) {
    const isExec = execInterp[1].startsWith("exec") && !execInterp[1].startsWith("execFile");
    push("dangerous-exec-interpolation", isExec ? "critical" : "high", "high",
      `${execInterp[1]}() called with an interpolated or concatenated command string`,
      execInterp.index + 1,
      "Use an argument array with a fixed executable; never build command strings from data.");
  }

  const innerHtml = /\.(innerHTML|outerHTML)\s*\+?=\s*(.+)$/.exec(code);
  if (innerHtml && !isInsideQuotedString(code, innerHtml.index)) {
    const rhs = innerHtml[2].trim();
    const literalOnly = /^["'`][^"'`]*["'`];?$/.test(rhs) && !rhs.includes("${");
    if (!literalOnly) {
      push("dangerous-innerhtml", "high", "medium",
        `${innerHtml[1]} assigned from a variable or template: XSS sink if the value contains user input`,
        innerHtml.index + 1, "Use textContent, or sanitize with a vetted sanitizer before insertion.");
    }
  }
  const dangerousHtml = /dangerouslySetInnerHTML\s*[:=]/.exec(code);
  if (dangerousHtml && !isInsideQuotedString(code, dangerousHtml.index)) {
    push("dangerous-innerhtml", "high", "medium",
      "dangerouslySetInnerHTML bypasses React escaping: XSS sink if the HTML contains user input",
      dangerousHtml.index + 1, "Render text nodes, or sanitize with a vetted sanitizer first.");
  }
  const docWrite = /\bdocument\.write(?:ln)?\s*\(\s*([^)]*)/.exec(code);
  if (docWrite && !isInsideQuotedString(code, docWrite.index) && !/^["'`][^"'`]*["'`]$/.test(docWrite[1].trim())) {
    push("dangerous-document-write", "medium", "medium",
      "document.write() with dynamic content: XSS sink and parser blocking",
      docWrite.index + 1, "Build DOM nodes and set textContent instead.");
  }

  const sqlCall = /\b(query|execute|raw)\s*\(\s*(`[^`]*\$\{|"[^"]*"\s*\+|'[^']*'\s*\+)/.exec(code);
  const sqlConcat =
    /["'`](?:\s*)(?:SELECT\b[^"'`]*\bFROM\b|INSERT\s+INTO\b|UPDATE\s+\w+\s+SET\b|DELETE\s+FROM\b)[^"'`]*(?:\$\{|["'`]\s*\+)/i.exec(code);
  if (sqlCall || sqlConcat) {
    const match = sqlCall ?? sqlConcat;
    push("dangerous-sql-concatenation", "critical", "high",
      "SQL built by string interpolation or concatenation: SQL injection sink",
      (match?.index ?? 0) + 1,
      "Use parameterized queries or prepared statements; never interpolate values into SQL.");
  }

  if (/\bMath\.random\s*\(/.test(code) &&
      /(token|secret|password|session|auth|otp|nonce|salt|api[_-]?key|csrf|reset)/i.test(code)) {
    push("dangerous-math-random-security", "high", "medium",
      "Math.random used in a security context: it is predictable and must not generate tokens or secrets",
      code.indexOf("Math.random") + 1,
      "Use crypto.randomBytes or crypto.getRandomValues for security values.");
  }

  const tls = /\brejectUnauthorized\s*:\s*false\b/.exec(code) ??
    /\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0\b/.exec(code);
  if (tls && !isInsideQuotedString(code, tls.index)) {
    push("dangerous-tls-verification-disabled", "high", "high",
      "TLS certificate verification disabled: connections can be intercepted",
      tls.index + 1, "Remove the override and fix the certificate chain instead.");
  }

  const proto = /\[\s*["']__proto__["']\s*\]\s*=/.exec(code) ??
    /\bObject\.assign\s*\([^,]+,\s*JSON\.parse\s*\(/.exec(code);
  if (proto && !isInsideQuotedString(code, proto.index)) {
    push("dangerous-prototype-pollution", "high", "medium",
      "Possible prototype pollution sink: untrusted keys merged or assigned into an object",
      proto.index + 1,
      "Reject __proto__, constructor, and prototype keys, or merge into a null-prototype object.");
  }

  return hits;
}

/** Scan one file's text for secret, dangerous-pattern, and marker findings. Exported for tests. */
export function scanText(rel: string, content: string): Finding[] {
  const file: ScannedFile = {
    rel,
    abs: rel,
    content,
    lines: content.split("\n"),
    isCode: CODE_EXTS.has(extname(rel.toLowerCase())),
    isTest: isTestPath(rel),
    isFixture: isFixturePath(rel),
  };
  return scanFile(file);
}

function scanFile(file: ScannedFile): Finding[] {
  const findings: Finding[] = [];
  let todoSeen = 0;
  file.lines.forEach((line, index) => {
    const lineNumber = index + 1;
    for (const hit of [...secretHits(file, line), ...dangerousHits(file, line)]) {
      findings.push(makeFinding({ ...hit, file: file.rel, line: lineNumber }));
    }
    if (file.isCode) {
      const marker = /\b(TODO|FIXME|HACK|XXX)\b[:\s]?(.*)$/.exec(line);
      if (marker && todoSeen < 50) {
        todoSeen += 1;
        findings.push(makeFinding({
          rule: `marker-${marker[1].toLowerCase()}`,
          category: "maintainability",
          severity: marker[1] === "TODO" ? "info" : "low",
          file: file.rel,
          line: lineNumber,
          column: marker.index + 1,
          message: `${marker[1]} marker${marker[2].trim() ? `: ${marker[2].trim().slice(0, 80)}` : ""}`,
          evidence: line.trim().slice(0, 120),
          confidence: "high",
          source: "markers",
        }));
      }
      if (file.isTest) {
        const skipped = /\b(?:describe|it|test)\.skip\s*\(|\b(?:xit|xtest|xdescribe)\s*\(/.exec(line);
        if (skipped) {
          findings.push(makeFinding({
            rule: "tests-skipped",
            category: "tests",
            severity: "medium",
            file: file.rel,
            line: lineNumber,
            column: skipped.index + 1,
            message: "Skipped test: coverage that looks present but never runs",
            evidence: line.trim().slice(0, 120),
            confidence: "high",
            source: "test-signals",
            fixHint: "Fix and unskip the test, or delete it so the gap is visible.",
          }));
        }
      }
    }
  });

  if (file.isCode && !file.isTest) {
    findings.push(...heuristicFindings(file));
  }
  if (file.isTest && file.isCode && !/\b(?:describe|it|test)\s*\(/.test(file.content)) {
    findings.push(makeFinding({
      rule: "tests-empty-file",
      category: "tests",
      severity: "low",
      file: file.rel,
      line: 1,
      message: "Test file contains no test cases",
      evidence: `${file.lines.length} lines, no describe/it/test calls`,
      confidence: "high",
      source: "test-signals",
      fixHint: "Add real assertions or remove the empty test file.",
    }));
  }
  return findings;
}

/** Labelled heuristics: real signals, approximate meaning, low or medium confidence. */
function heuristicFindings(file: ScannedFile): Finding[] {
  const findings: Finding[] = [];
  const lineCount = file.lines.length;
  if (lineCount > 800) {
    findings.push(makeFinding({
      rule: "heuristic-long-file",
      category: "maintainability",
      severity: lineCount > 1500 ? "medium" : "low",
      file: file.rel,
      line: 1,
      message: `Heuristic: file is ${lineCount} lines, which usually means several responsibilities in one place`,
      evidence: `${lineCount} lines`,
      confidence: "low",
      source: "heuristics",
      fixHint: "Consider splitting by responsibility; verify by reading, this is a size heuristic only.",
    }));
  }

  let branches = 0;
  let maxIndent = 0;
  let maxIndentLine = 1;
  let anyCount = 0;
  let firstAnyLine = 0;
  file.lines.forEach((line, index) => {
    const code = stripLineComment(line);
    branches += (code.match(/\b(if|for|while|case|catch)\b/g) ?? []).length;
    branches += (code.match(/&&|\|\|/g) ?? []).length;
    const indent = /^(\s*)\S/.exec(line)?.[1].replace(/\t/g, "  ").length ?? 0;
    if (indent > maxIndent) {
      maxIndent = indent;
      maxIndentLine = index + 1;
    }
    const anyMatches = code.match(/:\s*any\b|\bas\s+any\b|<\s*any\s*>|any\[\]/g) ?? [];
    if (anyMatches.length > 0 && firstAnyLine === 0) firstAnyLine = index + 1;
    anyCount += anyMatches.length;
  });

  if (lineCount > 200 && branches > 60) {
    findings.push(makeFinding({
      rule: "heuristic-branch-density",
      category: "reliability",
      severity: branches > 120 ? "medium" : "low",
      file: file.rel,
      line: 1,
      message: `Heuristic: about ${branches} branch points in ${lineCount} lines; dense branching is where untested paths hide`,
      evidence: `${branches} branch keywords/operators, ${lineCount} lines`,
      confidence: "low",
      source: "heuristics",
      fixHint: "Extract decision logic into small tested functions. This is a density heuristic, not cyclomatic complexity.",
    }));
  }
  if (maxIndent >= 28) {
    findings.push(makeFinding({
      rule: "heuristic-deep-nesting",
      category: "maintainability",
      severity: "low",
      file: file.rel,
      line: maxIndentLine,
      message: `Heuristic: nesting reaches about ${Math.round(maxIndent / 2)} levels deep here`,
      evidence: file.lines[maxIndentLine - 1].trim().slice(0, 120),
      confidence: "low",
      source: "heuristics",
      fixHint: "Use early returns or extract the inner block into a named function.",
    }));
  }
  if (anyCount >= 5) {
    findings.push(makeFinding({
      rule: "heuristic-any-density",
      category: "correctness",
      severity: "low",
      file: file.rel,
      line: firstAnyLine,
      message: `Heuristic: ${anyCount} explicit any usages in this file weaken type checking`,
      evidence: `${anyCount} any usages, first at line ${firstAnyLine}`,
      confidence: "medium",
      source: "heuristics",
      fixHint: "Replace any with unknown plus narrowing, or a real type.",
    }));
  }

  const emptyCatch = /catch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
  let catchMatch: RegExpExecArray | null;
  while ((catchMatch = emptyCatch.exec(file.content)) !== null) {
    const line = file.content.slice(0, catchMatch.index).split("\n").length;
    findings.push(makeFinding({
      rule: "reliability-empty-catch",
      category: "reliability",
      severity: "medium",
      file: file.rel,
      line,
      message: "Empty catch block silently swallows errors",
      evidence: "catch block with no handling",
      confidence: "high",
      source: "heuristics",
      fixHint: "Handle, log with context, or rethrow. If ignoring is deliberate, say why in a comment.",
    }));
  }
  return findings;
}

function readJsonLoose(path: string): Record<string, unknown> | null {
  try {
    const raw = readFileSync(path, "utf-8")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/,(\s*[}\]])/g, "$1");
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function lineOfKey(content: string, key: string): number {
  const lines = content.split("\n");
  const index = lines.findIndex((line) => line.includes(`"${key}"`));
  return index >= 0 ? index + 1 : 1;
}

const LOCKFILES = ["bun.lock", "bun.lockb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"];

/**
 * Offline dependency risk only. No registry or CVE lookups are made;
 * CVE coverage is reported unmeasured by the caller.
 */
export function dependencyFindings(root: string): { findings: Finding[]; measured: boolean; reason?: string } {
  const packagePath = join(root, "package.json");
  if (!existsSync(packagePath)) {
    return { findings: [], measured: false, reason: "No package.json; only npm-style dependency risk is measured" };
  }
  const content = readFileSync(packagePath, "utf-8");
  const pkg = readJsonLoose(packagePath);
  if (!pkg) {
    return {
      measured: true,
      findings: [makeFinding({
        rule: "dependencies-invalid-package-json",
        category: "dependencies",
        severity: "high",
        file: "package.json",
        line: 1,
        message: "package.json is not parseable JSON",
        evidence: "JSON parse failed",
        confidence: "high",
        source: "dependencies",
        fixHint: "Fix the JSON syntax; tooling cannot reason about dependencies until it parses.",
      })],
    };
  }

  const findings: Finding[] = [];
  const depGroups: Array<[string, Record<string, string>]> = [];
  for (const group of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const value = pkg[group];
    if (value && typeof value === "object") {
      depGroups.push([group, value as Record<string, string>]);
    }
  }
  const totalDeps = depGroups.reduce((sum, [, deps]) => sum + Object.keys(deps).length, 0);

  if (totalDeps > 0 && !LOCKFILES.some((lock) => existsSync(join(root, lock)))) {
    findings.push(makeFinding({
      rule: "dependencies-missing-lockfile",
      category: "dependencies",
      severity: "medium",
      file: "package.json",
      line: 1,
      message: `${totalDeps} dependencies declared but no lockfile found (${LOCKFILES.join(", ")})`,
      evidence: "no lockfile at project root",
      confidence: "high",
      source: "dependencies",
      fixHint: "Commit a lockfile so installs are reproducible and reviewable.",
    }));
  }

  for (const [group, deps] of depGroups) {
    for (const [name, range] of Object.entries(deps).sort()) {
      if (typeof range !== "string") continue;
      const line = lineOfKey(content, name);
      if (range === "*" || range === "latest" || range === "x" || range === "") {
        findings.push(makeFinding({
          rule: "dependencies-unpinned-range",
          category: "dependencies",
          severity: group === "dependencies" ? "high" : "medium",
          file: "package.json",
          line,
          message: `${group} entry ${name} uses an unpinned range (${range || "empty"}): any future version can land without review`,
          evidence: `"${name}": "${range}"`,
          confidence: "high",
          source: "dependencies",
          fixHint: "Pin to a reviewed version range and commit the lockfile.",
        }));
      } else if (/^(https?:|git\+|git:|github:)/.test(range)) {
        findings.push(makeFinding({
          rule: "dependencies-remote-url",
          category: "dependencies",
          severity: range.startsWith("http:") ? "high" : "medium",
          file: "package.json",
          line,
          message: `${group} entry ${name} resolves from a remote URL instead of the registry: provenance and integrity are weaker`,
          evidence: `"${name}": "${range.split(":")[0]}:..."`,
          confidence: "high",
          source: "dependencies",
          fixHint: "Prefer a registry version with integrity hashes, or vendor the code deliberately.",
        }));
      } else if (/^(file:|link:|portal:)/.test(range)) {
        findings.push(makeFinding({
          rule: "dependencies-local-path",
          category: "dependencies",
          severity: "low",
          file: "package.json",
          line,
          message: `${group} entry ${name} resolves from a local path: installs differ per machine`,
          evidence: `"${name}": "${range.split(":")[0]}:..."`,
          confidence: "high",
          source: "dependencies",
          fixHint: "Use a workspace protocol or publish the package if others must install this project.",
        }));
      }
    }
  }

  const scripts = (pkg.scripts ?? {}) as Record<string, unknown>;
  for (const script of ["preinstall", "install", "postinstall", "prepare"]) {
    if (typeof scripts[script] === "string") {
      findings.push(makeFinding({
        rule: "dependencies-install-script",
        category: "dependencies",
        severity: script === "prepare" ? "low" : "medium",
        file: "package.json",
        line: lineOfKey(content, script),
        message: `Install lifecycle script "${script}" runs code on every install: review it like production code`,
        evidence: `"${script}": (command redacted from evidence)`,
        confidence: "high",
        source: "dependencies",
        fixHint: "Keep install scripts minimal, deterministic, and free of network calls.",
      }));
    }
  }
  return { findings, measured: true };
}

/** Parse tsc diagnostic output into findings. Exported for tests. */
export function parseTscDiagnostics(output: string, root: string): Finding[] {
  const findings: Finding[] = [];
  const pattern = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(output)) !== null) {
    const [, filePart, linePart, columnPart, level, code, message] = match;
    const abs = resolve(root, filePart);
    let rel: string;
    try {
      rel = toPosix(relative(root, resolveInside(root, relative(root, abs))));
    } catch {
      continue;
    }
    findings.push(makeFinding({
      rule: `typescript-${code.toLowerCase()}`,
      category: "correctness",
      severity: level === "error" ? "high" : "medium",
      file: rel,
      line: Number(linePart),
      column: Number(columnPart),
      message: `TypeScript ${code}: ${message.trim()}`,
      evidence: `${code} at ${rel}:${linePart}:${columnPart}`,
      confidence: "high",
      source: "typescript",
      fixHint: "Fix the type error at this location; run tsc --noEmit to reproduce.",
    }));
    if (findings.length >= 200) break;
  }
  return findings;
}

function typescriptFindings(
  root: string,
  hasTypeScriptFiles: boolean,
): { findings: Finding[]; measured: boolean; reason?: string } {
  const tsconfigPath = join(root, "tsconfig.json");
  if (!existsSync(tsconfigPath)) {
    const findings: Finding[] = [];
    if (hasTypeScriptFiles) {
      findings.push(makeFinding({
        rule: "typescript-missing-tsconfig",
        category: "correctness",
        severity: "low",
        file: "tsconfig.json",
        line: 1,
        message: "TypeScript files present but no tsconfig.json: compiler settings are implicit",
        evidence: "no tsconfig.json at project root",
        confidence: "high",
        source: "typescript",
        fixHint: "Add a tsconfig.json with strict mode enabled.",
      }));
    }
    return { findings, measured: false, reason: "No tsconfig.json; tsc diagnostics not measured" };
  }

  const findings: Finding[] = [];
  const tsconfig = readJsonLoose(tsconfigPath);
  const options = (tsconfig?.compilerOptions ?? {}) as Record<string, unknown>;
  if (options.strict !== true) {
    findings.push(makeFinding({
      rule: "typescript-strict-disabled",
      category: "correctness",
      severity: "low",
      file: "tsconfig.json",
      line: 1,
      message: "tsconfig does not enable strict mode: a family of type checks is off",
      evidence: `strict: ${String(options.strict ?? "unset")}`,
      confidence: "high",
      source: "typescript",
      fixHint: "Enable strict mode, fixing fallout incrementally if needed.",
    }));
  }

  const reflexRoot = resolve(dirname(import.meta.path), "../../..");
  const candidates = [
    join(root, "node_modules/typescript/bin/tsc"),
    join(reflexRoot, "node_modules/typescript/bin/tsc"),
  ];
  const tscPath = candidates.find((candidate) => existsSync(candidate));
  if (!tscPath) {
    return {
      findings,
      measured: false,
      reason: "typescript package not available locally; tsc diagnostics not measured",
    };
  }

  const result = runFile("bun", [tscPath, "--noEmit", "-p", tsconfigPath], {
    cwd: root,
    timeoutMs: 120_000,
  });
  const diagnostics = parseTscDiagnostics(`${result.stdout}\n${result.stderr}`, root);
  if (result.status === 0 || diagnostics.length > 0) {
    return { findings: [...findings, ...diagnostics], measured: true };
  }
  const firstLine = `${result.stdout}\n${result.stderr}`.trim().split("\n")[0] ?? "tsc failed";
  return {
    findings,
    measured: false,
    reason: `tsc did not produce diagnostics: ${firstLine.slice(0, 120)}`,
  };
}

function testSignalFindings(files: ScannedFile[]): { findings: Finding[]; ratio: number | null; sourceCount: number; testCount: number } {
  const sourceFiles = files.filter(
    (f) => f.isCode && !f.isTest && !f.isFixture && !f.rel.endsWith(".d.ts"),
  );
  const testFiles = files.filter((f) => f.isCode && f.isTest);
  const testBases = new Set<string>();
  for (const test of testFiles) {
    const base = basename(test.rel).replace(/\.(test|spec)\.[tj]sx?$/, "");
    testBases.add(base);
  }
  const untested = sourceFiles.filter((source) => {
    const base = basename(source.rel).replace(/\.[tj]sx?$/, "");
    if (["index", "main", "config", "types", "mod"].includes(base)) return false;
    return !testBases.has(base);
  });
  const ratio = sourceFiles.length === 0
    ? null
    : (sourceFiles.length - untested.length) / sourceFiles.length;

  const findings: Finding[] = [];
  if (sourceFiles.length > 0 && testFiles.length === 0) {
    findings.push(makeFinding({
      rule: "tests-none-found",
      category: "tests",
      severity: "medium",
      file: untested[0]?.rel ?? sourceFiles[0].rel,
      line: 1,
      message: `No test files found for ${sourceFiles.length} source files (heuristic pairing by file name)`,
      evidence: `${sourceFiles.length} source files, 0 test files`,
      confidence: "medium",
      source: "test-signals",
      fixHint: "Add tests for the riskiest modules first; pairing here is by file name only.",
    }));
  }
  for (const source of untested.slice(0, 10)) {
    findings.push(makeFinding({
      rule: "tests-untested-file",
      category: "tests",
      severity: "low",
      file: source.rel,
      line: 1,
      message: "Heuristic: no test file with a matching name for this source file",
      evidence: `no ${basename(source.rel).replace(/\.[tj]sx?$/, "")}.test.* or .spec.* found`,
      confidence: "medium",
      source: "test-signals",
      fixHint: "Add a matching test file, or confirm coverage lives under a different name.",
    }));
  }
  return { findings, ratio, sourceCount: sourceFiles.length, testCount: testFiles.length };
}

export function senseProject(rootInput: string, options: SenseOptions = {}): SensingResult {
  const root = resolve(rootInput);
  const wanted = options.categories ? new Set(options.categories) : null;
  const wants = (category: Category): boolean => wanted === null || wanted.has(category);

  const { files, skippedFiles, truncated } = walkProject(
    root,
    options.maxFiles ?? DEFAULT_MAX_FILES,
    options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
  );

  let findings: Finding[] = [];
  for (const file of files) findings.push(...scanFile(file));

  const measured = new Set<Category>();
  const unmeasured: Unmeasured[] = [];
  const codeFiles = files.filter((f) => f.isCode);

  if (files.length > 0) measured.add("security");
  else unmeasured.push({ category: "security", detector: "secrets", reason: "No scannable files found" });

  if (codeFiles.length > 0) {
    measured.add("reliability");
    measured.add("maintainability");
  } else {
    unmeasured.push({ category: "reliability", detector: "heuristics", reason: "No code files found" });
    unmeasured.push({ category: "maintainability", detector: "markers", reason: "No code files found" });
  }

  const hasTypeScriptFiles = files.some((f) => /\.(ts|tsx)$/.test(f.rel));
  if (wants("correctness")) {
    if (options.runTypecheck === false) {
      unmeasured.push({ category: "correctness", detector: "typescript", reason: "Typecheck disabled by caller" });
    } else {
      const ts = typescriptFindings(root, hasTypeScriptFiles);
      findings.push(...ts.findings);
      if (ts.measured) measured.add("correctness");
      else unmeasured.push({ category: "correctness", detector: "typescript", reason: ts.reason ?? "not measured" });
    }
  }

  if (wants("dependencies")) {
    const deps = dependencyFindings(root);
    findings.push(...deps.findings);
    if (deps.measured) measured.add("dependencies");
    else unmeasured.push({ category: "dependencies", detector: "dependencies", reason: deps.reason ?? "not measured" });
    unmeasured.push({
      category: "dependencies",
      detector: "cve-database",
      reason: "No offline CVE database; known-vulnerability coverage is not measured",
    });
  }

  const testSignals = testSignalFindings(files);
  if (wants("tests")) {
    findings.push(...testSignals.findings);
    if (testSignals.sourceCount > 0) measured.add("tests");
    else unmeasured.push({ category: "tests", detector: "test-signals", reason: "No source files found" });
  }

  unmeasured.push({
    category: "reliability",
    detector: "runtime-analysis",
    reason: "No runtime or dynamic analysis in Phase 1; target code is never executed",
  });

  findings = sortFindings(dedupeFindings(findings));
  if (wanted) findings = findings.filter((f) => wanted.has(f.category));
  const measuredList = CATEGORIES.filter((c) => measured.has(c) && wants(c));
  const score = computeScore(findings, measuredList);
  const summary: SensingSummary = {
    ...summarizeFindings(findings),
    scannedFiles: files.length,
    skippedFiles,
    truncated,
    linesOfCode: codeFiles.reduce((sum, f) => sum + f.lines.length, 0),
    sourceFiles: testSignals.sourceCount,
    testFiles: testSignals.testCount,
    testFileRatio: testSignals.ratio,
    todoCount: findings.filter((f) => f.rule.startsWith("marker-")).length,
  };

  const metrics: CategoryMetric[] = CATEGORIES.map((category) => {
    const inCategory = findings.filter((f) => f.category === category);
    const isMeasured = measuredList.includes(category);
    const categoryScore = isMeasured ? (computeScore(inCategory, [category]) ?? 0) : 0;
    return {
      name: category,
      value: inCategory.length,
      target: 0,
      weight: 1,
      status: !isMeasured ? "unmeasured" : inCategory.some((f) => f.severity === "critical" || f.severity === "high")
        ? "critical"
        : inCategory.length > 0 ? "warning" : "healthy",
      score: categoryScore,
      details: isMeasured
        ? `${inCategory.length} findings in ${category}`
        : "Not measured; see unmeasured list",
      measured: isMeasured,
    };
  });
  const measuredMetrics = metrics.filter((m) => m.measured);
  const weakest = measuredMetrics.reduce<CategoryMetric | null>(
    (min, m) => (min === null || m.score < min.score ? m : min),
    null,
  );

  return {
    project: root,
    findings,
    summary,
    measured: measuredList,
    unmeasured: unmeasured.filter((u) => wants(u.category)),
    score,
    compositeScore: score ?? 0,
    metrics,
    weakestMetric: weakest?.name ?? "none",
  };
}
