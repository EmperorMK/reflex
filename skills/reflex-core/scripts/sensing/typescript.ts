/**
 * TypeScript detector: real tsc --noEmit diagnostics when the target
 * has a tsconfig and typescript is available locally. Runs the
 * compiler, not target code, with a secret-scrubbed environment.
 */
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { makeFinding } from "../findings.ts";
import type { Finding } from "../findings.ts";
import { resolveInside, runFile } from "../safety.ts";
import { readJsonLoose } from "./dependencies.ts";
import { toPosix } from "./walker.ts";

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

export function typescriptFindings(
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

  const reflexRoot = resolve(dirname(import.meta.path), "../../../..");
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
