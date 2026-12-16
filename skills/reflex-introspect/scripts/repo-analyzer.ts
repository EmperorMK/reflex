#!/usr/bin/env bun
/**
 * Reflex Repo Analyzer - read-only GitHub repository analysis.
 * Clones into a fresh temp directory with argument-array git, runs
 * read-only introspect, and cleans up. Target code is never executed.
 */

import { parseArgs } from "node:util";
import { dirname, resolve } from "node:path";
import { cloneGitHubRepo, runBunScript } from "../../reflex-core/scripts/safety.ts";

const { values, positionals } = parseArgs({
  options: {
    json: { type: "boolean", default: false },
    verbose: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  strict: false,
  allowPositionals: true,
});

if (values.help) {
  console.log(`
Reflex Repo Analyzer

Usage:
  bun repo-analyzer.ts <github-url-or-shorthand> [--json]
`);
  process.exit(0);
}

const input = positionals[0];
if (!input) {
  console.error("Error: No repository specified");
  process.exit(1);
}

let cloned;
try {
  cloned = cloneGitHubRepo(input);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

try {
  const introspectScript = resolve(dirname(import.meta.path), "introspect.ts");
  const args = ["--project", cloned.dir, ...(values.json ? ["--json"] : [])];
  const result = runBunScript(introspectScript, args, { inherit: true });
  process.exitCode = result.status;
} finally {
  cloned.cleanup();
}
