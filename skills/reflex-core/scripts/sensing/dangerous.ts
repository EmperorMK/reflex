/**
 * Dangerous-patterns detector: eval, shell execution, XSS sinks, SQL
 * concatenation, weak randomness, disabled TLS, prototype pollution.
 */
import { downgradeSeverity } from "../findings.ts";
import type { Confidence, Severity } from "../findings.ts";
import type { RuleHit, ScannedFile } from "./types.ts";

export function stripLineComment(line: string): string {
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

export function dangerousHits(file: ScannedFile, line: string): RuleHit[] {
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
