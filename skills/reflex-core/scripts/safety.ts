/**
 * Reflex safety helpers (Phase 0).
 *
 * One place for the rules every autonomous path must obey:
 * - writes stay inside the project root
 * - commands run as argument arrays, never through a shell
 * - target-project commands get an environment scrubbed of secrets
 * - metric commands come from a fixed allowlist, never from JSON or markdown
 * - GitHub clones validate owner/repo and land in a fresh mkdtemp directory
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

const SECRET_KEY_PATTERN = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|PRIVATE)/i;

/** Copy of the environment with secret-looking variables removed. */
export function scrubEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (SECRET_KEY_PATTERN.test(key)) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

/**
 * Resolve `target` inside `root`, rejecting absolute paths and `..` escapes
 * that land outside the project. Returns the absolute contained path.
 */
export function resolveInside(root: string, target: string): string {
  const rootAbs = resolve(root);
  const resolved = resolve(rootAbs, target);
  if (resolved !== rootAbs && !resolved.startsWith(rootAbs + sep)) {
    throw new Error(`Path escapes project root: ${target}`);
  }
  return resolved;
}

export interface RunResult {
  stdout: string;
  stderr: string;
  status: number;
  timedOut?: boolean;
}

/**
 * Run a command as an argument array. No shell is ever involved, so
 * metacharacters in arguments are inert. Environment is scrubbed of
 * secrets unless the caller explicitly passes its own.
 */
export function runFile(
  file: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): RunResult {
  const result = spawnSync(file, args, {
    cwd: options.cwd,
    encoding: "utf-8",
    timeout: options.timeoutMs ?? 120_000,
    env: options.env ?? scrubEnv(),
    shell: false,
  });
  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    status: result.status ?? 1,
    timedOut: (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT",
  };
}

/** Run a Reflex-owned script with Bun, argument array only. */
export function runBunScript(
  scriptPath: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; inherit?: boolean } = {},
): RunResult {
  if (options.inherit) {
    const result = spawnSync("bun", ["run", scriptPath, ...args], {
      cwd: options.cwd,
      stdio: "inherit",
      timeout: options.timeoutMs ?? 300_000,
      env: options.env ?? process.env,
      shell: false,
    });
    return { stdout: "", stderr: "", status: result.status ?? 1 };
  }
  return runFile("bun", ["run", scriptPath, ...args], options);
}

/**
 * The only metric commands Reflex will ever run against a target project,
 * selected by name. A prescription or program file can name one of these;
 * it can never supply the command itself.
 */
export const ALLOWLISTED_METRICS: Record<string, { file: string; args: string[] }> = {
  "bun-test": { file: "bun", args: ["test"] },
  typecheck: { file: "bun", args: ["run", "typecheck"] },
};

export function runAllowlistedMetric(name: string, cwd: string, timeoutMs = 180_000): RunResult {
  const metric = ALLOWLISTED_METRICS[name];
  if (!metric) {
    throw new Error(
      `Metric "${name}" is not allowlisted. Allowed: ${Object.keys(ALLOWLISTED_METRICS).join(", ")}`,
    );
  }
  return runFile(metric.file, metric.args, { cwd, timeoutMs });
}

export interface GitHubRef {
  owner: string;
  repo: string;
  cloneUrl: string;
}

const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

/** Parse "owner/repo" or a github.com URL. Returns null for anything else. */
export function parseGitHubRef(input: string): GitHubRef | null {
  let owner = "";
  let repo = "";
  if (/^https?:\/\//.test(input)) {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      return null;
    }
    if (url.hostname !== "github.com") return null;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 2) return null;
    owner = parts[0];
    repo = parts[1].replace(/\.git$/, "");
  } else {
    const parts = input.split("/");
    if (parts.length !== 2) return null;
    owner = parts[0];
    repo = parts[1].replace(/\.git$/, "");
  }
  if (!OWNER_PATTERN.test(owner)) return null;
  if (!REPO_PATTERN.test(repo) || repo === "." || repo === "..") return null;
  return { owner, repo, cloneUrl: `https://github.com/${owner}/${repo}.git` };
}

/** True when the input looks like a GitHub reference rather than a local path. */
export function isGitHubRef(input: string): boolean {
  if (input.startsWith(".") || input.startsWith("/") || input.startsWith("~")) return false;
  return parseGitHubRef(input) !== null;
}

export interface ClonedRepo {
  dir: string;
  cleanup: () => void;
}

/**
 * Clone a GitHub repo read-only into a fresh mkdtemp directory.
 * Argument-array git invocation, validated owner/repo, scrubbed env.
 * Nothing from the cloned repo is ever executed by Reflex analysis.
 */
export function cloneGitHubRepo(input: string): ClonedRepo {
  const ref = parseGitHubRef(input);
  if (!ref) {
    throw new Error(`Invalid GitHub repository: ${input}. Use owner/repo or https://github.com/owner/repo`);
  }
  const base = mkdtempSync(join(tmpdir(), "reflex-repo-"));
  const dir = join(base, ref.repo);
  const result = runFile("git", ["clone", "--depth", "1", "--", ref.cloneUrl, dir], {
    timeoutMs: 120_000,
  });
  if (result.status !== 0) {
    rmSync(base, { recursive: true, force: true });
    throw new Error(`Failed to clone ${ref.owner}/${ref.repo}: ${result.stderr.trim().slice(0, 300)}`);
  }
  return {
    dir,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}
