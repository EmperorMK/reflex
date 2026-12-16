/**
 * Offline dependency risk: lockfile, ranges, remote URLs, install
 * scripts. No registry or CVE lookups are made.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeFinding } from "../findings.ts";
import type { Finding } from "../findings.ts";

export function readJsonLoose(path: string): Record<string, unknown> | null {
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
