/**
 * Mechanical codemods: small, safe, labelled deterministic fixes that
 * need no LLM (fallback secrets become env-only, empty catch blocks
 * log the error).
 */
import { existsSync, readFileSync } from "node:fs";
import type { Finding } from "../findings.ts";
import { resolveInside } from "../safety.ts";
import { makeUnifiedDiff } from "./diff.ts";

/** Rules with a mechanical codemod. Codemod-eligible findings skip the LLM. */
export const CODEMOD_RULES: ReadonlySet<string> = new Set([
  "secret-hardcoded-fallback",
  "reliability-empty-catch",
]);

export function isCodemodEligible(finding: Finding): boolean {
  return CODEMOD_RULES.has(finding.rule);
}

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
