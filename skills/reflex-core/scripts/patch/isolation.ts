/**
 * Isolation: git worktree on a reflex/* branch, or a copied temp tree
 * for non-git projects. The user tree is never the scratch space.
 */
import { cpSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { runFile } from "../safety.ts";

export interface Isolation {
  kind: "git-worktree" | "temp-copy";
  /** Isolation root (repo toplevel for git, copy root otherwise). */
  root: string;
  /** Project directory inside the isolation root. */
  projectDir: string;
  branch: string | null;
  cleanup: (keep: boolean) => void;
}

function git(root: string, args: string[]): { stdout: string; stderr: string; status: number } {
  return runFile("git", args, { cwd: root, timeoutMs: 60_000 });
}

export function gitToplevel(project: string): string | null {
  const result = git(project, ["rev-parse", "--show-toplevel"]);
  if (result.status !== 0) return null;
  const top = result.stdout.trim();
  return top === "" ? null : resolve(top);
}

/** Porcelain status lines, ignoring Reflex's own artifact directory. */
export function dirtyEntries(repoRoot: string): string[] {
  const result = git(repoRoot, ["status", "--porcelain"]);
  if (result.status !== 0) return [];
  return result.stdout
    .split("\n")
    .filter((line) => line.trim() !== "")
    .filter((line) => !/^\?\? \.reflex\//.test(line) && !/^\?\? .*\/\.reflex\//.test(line));
}

export function createIsolation(project: string, id: string, attempt: number): Isolation {
  const top = gitToplevel(project);
  const parent = mkdtempSync(join(tmpdir(), "reflex-patch-"));
  if (top) {
    const branch = `reflex/patch-${id}-${attempt}`;
    const worktreePath = join(parent, "worktree");
    const added = git(top, ["worktree", "add", "-b", branch, worktreePath, "HEAD"]);
    if (added.status !== 0) {
      rmSync(parent, { recursive: true, force: true });
      throw new Error(`git worktree add failed: ${added.stderr.trim().slice(0, 300)}`);
    }
    const prefix = relative(top, project);
    return {
      kind: "git-worktree",
      root: worktreePath,
      projectDir: prefix === "" ? worktreePath : join(worktreePath, prefix),
      branch,
      cleanup: (keep: boolean) => {
        if (keep) return;
        // The diff and reasons are already captured in the receipt, so
        // removing the worktree discards nothing unreported.
        git(top, ["worktree", "remove", "--force", worktreePath]);
        git(top, ["branch", "-D", branch]);
        rmSync(parent, { recursive: true, force: true });
      },
    };
  }
  const copyRoot = join(parent, "project");
  cpSync(project, copyRoot, {
    recursive: true,
    dereference: false,
    filter: (src: string) => {
      const name = basename(src);
      if (src !== project && [".git", "node_modules", ".reflex", ".reflex-backup"].includes(name)) {
        return false;
      }
      try {
        if (src !== project && lstatSync(src).isSymbolicLink()) return false;
      } catch {
        return false;
      }
      return true;
    },
  });
  return {
    kind: "temp-copy",
    root: copyRoot,
    projectDir: copyRoot,
    branch: null,
    cleanup: (keep: boolean) => {
      if (!keep) rmSync(parent, { recursive: true, force: true });
    },
  };
}
