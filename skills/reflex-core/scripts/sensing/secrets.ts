/**
 * Secrets detector: known token shapes, fallback secrets, generic
 * assignments, env files. Evidence is redacted; test and fixture
 * findings are downgraded, not hidden.
 */
import { downgradeSeverity, redactSecretValue } from "../findings.ts";
import type { Confidence, Severity } from "../findings.ts";
import type { RuleHit, ScannedFile } from "./types.ts";

const PLACEHOLDER_VALUE =
  /(example|placeholder|changeme|change-me|your[-_]|xxx+|<[^>]+>|\$\{|process\.env|redacted|sample|dummy|fake|test[-_]?key|not[-_]?a[-_]?secret|insert|replace)/i;

function isPlaceholder(value: string): boolean {
  return PLACEHOLDER_VALUE.test(value) || /^(.)\1+$/.test(value);
}

export function secretHits(file: ScannedFile, line: string): RuleHit[] {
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
