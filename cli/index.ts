#!/usr/bin/env bun
/**
 * Reflex CLI - Unified entry point
 * 
 * Your code's reflex. Quality on automatic.
 */

import { resolve, dirname } from "node:path";
import { existsSync } from "node:fs";

// Resolve from cli/ directory to parent (where skills are)
const REFLEX_ROOT = dirname(dirname(import.meta.path));
const SKILLS_DIR = resolve(REFLEX_ROOT, "skills");

const LOGO = `
██████╗ ███████╗███████╗██╗     ███████╗██╗  ██╗
██╔══██╗██╔════╝██╔════╝██║     ██╔════╝╚██╗██╔╝
██████╔╝█████╗  █████╗  ██║     █████╗   ╚███╔╝ 
██╔══██╗██╔══╝  ██╔══╝  ██║     ██╔══╝   ██╔██╗ 
██║  ██║███████╗██║     ███████╗███████╗██╔╝ ██╗
╚═╝  ╚═╝╚══════╝╚═╝     ╚══════╝╚══════╝╚═╝  ╚═╝
`;

const COMMANDS: Record<string, string> = {
  // Analysis
  introspect: `${SKILLS_DIR}/reflex-introspect/scripts/introspect.ts`,
  prescribe: `${SKILLS_DIR}/reflex-prescribe/scripts/prescribe.ts`,
  evolve: `${SKILLS_DIR}/reflex-evolve/scripts/evolve.ts`,
  patch: `${SKILLS_DIR}/reflex-evolve/scripts/patch.ts`,
  swarm: `${SKILLS_DIR}/reflex-swarm/scripts/swarm.ts`,
  interview: `${SKILLS_DIR}/reflex-interview/scripts/interview.ts`,
  eval: `${SKILLS_DIR}/reflex-eval/scripts/evaluate.ts`,
  unstuck: `${SKILLS_DIR}/reflex-unstuck/scripts/unstuck.ts`,
  loop: `${SKILLS_DIR}/reflex-loop/scripts/autofix.ts`,
  security: `${SKILLS_DIR}/reflex-security/scripts/scan.ts`,
  plan: `${SKILLS_DIR}/reflex-planner/scripts/plan.ts`,
  setup: `${SKILLS_DIR}/reflex-wizard/scripts/wizard.ts`,
  wizard: `${SKILLS_DIR}/reflex-wizard/scripts/wizard.ts`,
  personas: `${SKILLS_DIR}/reflex-unstuck/scripts/unstuck.ts`,
  "full-cycle": resolve(REFLEX_ROOT, "cli/full-cycle.ts"),
  // Beginner-friendly aliases
  check: `${SKILLS_DIR}/reflex-introspect/scripts/introspect.ts`,
  fix: `${SKILLS_DIR}/reflex-evolve/scripts/fix-it.ts`,
  ask: resolve(REFLEX_ROOT, "cli/ask.ts"),
  simulate: `${SKILLS_DIR}/reflex-simulate/scripts/simulate.ts`,
  memory: `${SKILLS_DIR}/reflex-memory/scripts/memory.ts`,
  context: `${SKILLS_DIR}/reflex-context/scripts/context.ts`,
  "pre-commit": `${SKILLS_DIR}/reflex-evolve/scripts/pre-commit.ts`,
  analytics: `${SKILLS_DIR}/reflex-introspect/scripts/analytics.ts`,
  risk: `${SKILLS_DIR}/reflex-introspect/scripts/risk-score.ts`,
  graph: `${SKILLS_DIR}/reflex-introspect/scripts/knowledge-graph.ts`,
  llm: `${SKILLS_DIR}/reflex-core/scripts/llm-client.ts`,
  explain: `${SKILLS_DIR}/reflex-introspect/scripts/plain-speak.ts`,
  "test-gen": `${SKILLS_DIR}/reflex-evolve/scripts/test-gen.ts`,
  webhook: resolve(REFLEX_ROOT, "github-app/src/server.ts"),
};

const help = LOGO + `
Your code's reflex. Quality on automatic.

Usage:
  reflex <command> [options]

Commands:
  check          Deterministic findings gate (exit 1 on critical/high)
  fix            Report issues and recommendations (report-only)
  introspect     Read-only findings report (unmeasured categories listed)
  prescribe      Generate improvement prescription
  evolve         Prescription through the verified patch loop
  patch          Verified patch loop (propose-only by default)
  swarm          Specialist agents under one governor (propose-only by default)
  security       Security findings (exit 1 on critical/high)
  plan           Generate improvement plan
  interview      Socratic requirements interview
  eval           Three-stage verification pipeline
  unstuck        Get unstuck with lateral-thinking personas
  personas       List Reflex personas (alias for unstuck)
  setup          Choose an LLM provider (all options, no default)
  wizard         Alias for setup
  loop           Single-file verified patch loop
  full-cycle     Run complete self-enhancement cycle
  simulate       Simulate code execution scenarios
  memory         Manage incident memory
  context        Query local context memory
  pre-commit     Quality gate checks for staged files
  analytics      Track score history (--record, --weekly, --monthly)
  risk           Calculate change risk score
  graph          Map codebase module relationships
  llm            Show LLM configuration (--config, --test)
  explain        Plain-English metric explanation
  test-gen       Generate tests (dry-run by default, --apply writes)
  webhook        Run the local PR webhook server

Options:
  --project, -p   Target project directory or GitHub URL
  --json          Output { findings, summary, measured, unmeasured, score }
  --category      Limit check/introspect to one finding category
  --verbose       Show detailed output
  --dry-run       Generate but don't execute
  --help, -h      Show command-specific help

Environment:
  REFLEX_LLM_PROVIDER    LLM provider: ollama, openai, anthropic,
                         openai-compatible, or none. No default:
                         run 'reflex setup' to choose.
  REFLEX_LLM_API_KEY     API key for providers that need one
  REFLEX_LLM_MODEL       Model name override
  REFLEX_LLM_ENDPOINT    Provider base URL override
  REFLEX_SWARM_MODEL_SMALL / _LARGE  Specialist tier models
  REFLEX_SEEDS_DIR       Prescription output directory

Examples:
  reflex check ./my-app
  reflex check https://github.com/user/repo
  reflex fix --project ./my-app
  reflex full-cycle --project ./my-app
  reflex unstuck --problem "I keep hitting the same error"
  reflex personas --list
  reflex setup
  reflex setup --provider ollama --yes
  reflex setup --show

Exit codes for check/security: 0 ok, 1 critical/high findings, 2 usage error.
Exit codes for patch/swarm: 0 verified/proposed/applied, 1 rejected/vetoed/
conflict or LLM unavailable, 2 usage error.

Run 'reflex <command> --help' for command-specific options.
`;

async function main() {
  // Load typed config from the Reflex install root only. A target
  // project's config is never imported (that would execute its code).
  try {
    const configPath = resolve(REFLEX_ROOT, "reflex.config.ts");
    if (existsSync(configPath)) {
      const mod = (await import(configPath)) as { default?: unknown };
      const { applyConfigDefaults, defineConfig } = await import(
        resolve(SKILLS_DIR, "reflex-core/scripts/config.ts")
      );
      if (mod.default && typeof mod.default === "object") {
        const config = defineConfig(mod.default as Parameters<typeof defineConfig>[0]);
        // Precedence: env, then user config from `reflex setup`,
        // then this install config. When a user choice exists, the
        // install llm section must not be applied as env defaults,
        // or it would outrank the user choice in the LLM client.
        const { readUserProviderChoice } = await import(
          resolve(SKILLS_DIR, "reflex-core/scripts/provider.ts")
        );
        if (readUserProviderChoice()) config.llm = {};
        applyConfigDefaults(config);
      }
    }
  } catch {
    // A broken local config must not break --help; env still applies.
  }

  const args = process.argv.slice(2);
  
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    console.log(help);
    process.exit(0);
  }

  const command = args[0];
  const scriptPath = COMMANDS[command];

  if (!scriptPath) {
    console.error("Unknown command: " + command);
    console.log("\nAvailable commands:", Object.keys(COMMANDS).join(", "));
    process.exit(2);
  }

  if (!existsSync(scriptPath)) {
    console.error("Script not found: " + scriptPath);
    console.log("\nMake sure you're running from the reflex directory.");
    console.log("Try: bun run cli/index.ts <command>");
    process.exit(2);
  }

  // Handle bare arguments for check/introspect commands
  // If it's a GitHub URL or path without --project flag, add the flag
  let scriptArgs = args.slice(1);
  if ((command === "check" || command === "introspect" || command === "security" || command === "swarm") && scriptArgs.length > 0 && !scriptArgs[0].startsWith("-")) {
    scriptArgs = ["--project", scriptArgs[0], ...scriptArgs.slice(1)];
  }
  // check is the gate surface: critical/high findings exit non-zero.
  if (command === "check" && !scriptArgs.includes("--gate") && !scriptArgs.includes("--help") && !scriptArgs.includes("-h")) {
    scriptArgs = [...scriptArgs, "--gate"];
  }
  
  // Dispatch as a subprocess: skill scripts guard their entry points
  // with import.meta.main, and isolation keeps exit codes honest.
  const { runBunScript } = await import(
    resolve(SKILLS_DIR, "reflex-core/scripts/safety.ts")
  );
  const result = runBunScript(scriptPath, scriptArgs, {
    inherit: true,
    env: process.env,
    timeoutMs: 0,
  });
  process.exit(result.status);
}

main().catch((error) => { console.error(error); process.exit(1); });
