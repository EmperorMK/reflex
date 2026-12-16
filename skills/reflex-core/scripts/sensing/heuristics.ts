/**
 * Labelled heuristics: long files, branch density, deep nesting, any
 * density, empty catch blocks. Real signals, approximate meaning.
 */
import { makeFinding } from "../findings.ts";
import type { Finding } from "../findings.ts";
import { stripLineComment } from "./dangerous.ts";
import type { ScannedFile } from "./types.ts";

/** Labelled heuristics: real signals, approximate meaning, low or medium confidence. */
export function heuristicFindings(file: ScannedFile): Finding[] {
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
