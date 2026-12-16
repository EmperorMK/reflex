#!/usr/bin/env bun
/**
 * Reflex Security Scan - the security-category view of the Phase 1
 * sensing engine. Same detectors, same Finding shape, same scoring
 * as reflex check; this is not a separate regex pile.
 *
 * Exit codes: 0 = no critical/high security findings,
 * 1 = critical/high security findings, 2 = usage error.
 */

import { parseArgs } from "node:util";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { cloneGitHubRepo, isGitHubRef, type ClonedRepo } from "../../reflex-core/scripts/safety.ts";
import { senseProject } from "../../reflex-core/scripts/sensing.ts";
import { applyMemoryToResult } from "../../reflex-core/scripts/memory.ts";
import { exitCodeForFindings, formatFindingsReport } from "../../reflex-core/scripts/findings.ts";

const HELP = `
Reflex Security Scan - security findings from the local sensing engine

Usage:
  reflex security [path] [options]

Options:
  -p, --project <dir>   Target project directory, owner/repo, or GitHub URL
  --json                Output { findings, summary, measured, unmeasured, score }
  --verbose             Show all findings with fix hints
  --no-memory           Disable outcome memory (Phase 3 behavior)
  --no-suppress         Show suppressed findings in the gate and score
  -h, --help            Show this help

Exit codes: 0 ok, 1 critical/high security findings, 2 usage error.
Detectors: secrets (redacted evidence), dangerous code patterns.
No CVE database is consulted; dependency CVE coverage is unmeasured.
`;

function main(): void {
  let values: Record<string, unknown>;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      options: {
        project: { type: "string", short: "p" },
        json: { type: "boolean", default: false },
        verbose: { type: "boolean", default: false },
        "no-memory": { type: "boolean", default: false },
        "no-suppress": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: true,
      strict: true,
    });
    values = parsed.values as Record<string, unknown>;
    positionals = parsed.positionals;
  } catch (error) {
    console.error(`Usage error: ${(error as Error).message}`);
    console.error(HELP);
    process.exitCode = 2;
    return;
  }

  if (values.help) {
    console.log(HELP);
    return;
  }
  if (positionals.length > 1) {
    console.error("Usage error: expected at most one project path");
    process.exitCode = 2;
    return;
  }

  let projectArg = (values.project as string | undefined) ?? positionals[0] ?? process.cwd();
  let cloned: ClonedRepo | null = null;
  try {
    if (isGitHubRef(projectArg)) {
      if (!values.json) console.error(`Fetching ${projectArg} from GitHub (read-only clone)...`);
      cloned = cloneGitHubRepo(projectArg);
      projectArg = cloned.dir;
    }
    const projectPath = resolve(projectArg);
    if (!existsSync(projectPath)) {
      console.error(`Usage error: project not found: ${projectPath}`);
      process.exitCode = 2;
      return;
    }
    const result = applyMemoryToResult(
      projectPath,
      senseProject(projectPath, { categories: ["security"] }),
      {
        noSuppress: values["no-suppress"] as boolean,
        record: cloned === null,
        recordResolved: false,
        config: values["no-memory"] ? { enabled: false } : undefined,
      },
    );
    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatFindingsReport("REFLEX SECURITY SCAN", result, values.verbose as boolean));
      if (result.memory.enabled && result.memory.suppressed > 0) {
        console.log(
          `  Memory: ${result.memory.suppressed} suppressed finding(s) excluded from the gate.`,
        );
      }
    }
    process.exitCode = exitCodeForFindings(result.findings);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 2;
  } finally {
    cloned?.cleanup();
  }
}

if (import.meta.main) main();
