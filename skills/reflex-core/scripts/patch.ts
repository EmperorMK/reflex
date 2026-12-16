/**
 * Reflex verified patch loop (Phase 2).
 *
 * Given findings, produce a patch in isolation (git worktree on a
 * reflex/* branch, or a copied temp tree for non-git projects), prove
 * it resolves the targeted findings without regressing allowlisted
 * verification commands, and only then propose or apply it with a
 * structured receipt. The user's working tree is never the scratch
 * space: it is touched only by a verified diff that still applies
 * cleanly, and only under the approval tiers below.
 *
 * Rules that never bend:
 * - LLM output must be a unified diff. Whole-file replacement is rejected.
 * - Diff context must match exactly; a failed hunk aborts the attempt.
 * - Paths stay inside the isolation tree; lockfiles, CI config, and
 *   secret files are off limits unless explicitly allowed by flag.
 * - Verification commands come from the Phase 0 allowlist by name.
 * - autoApprove in any input file grants nothing.
 * - Receipts and stored diffs are secret-redacted.
 * - Prompts are bounded and secret-redacted (see patch/prompt.ts).
 *
 * Phase 3 split: implementations live in ./patch/ (diff, codemods,
 * isolation, verification, receipts, prompt, types). This file is the
 * loop orchestrator and re-export surface; existing imports keep
 * working unchanged. The swarm (swarm.ts) executes only through
 * runPatchLoop, with an optional reviewer veto before approval tiers.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  redactSecretsInText, sortFindings, type Finding, type Severity,
} from "./findings.ts";
import { codemodDiff } from "./patch/codemods.ts";
import { applyDiff, parseUnifiedDiff, type ParsedDiff } from "./patch/diff.ts";
import { createIsolation, dirtyEntries, gitToplevel, type Isolation } from "./patch/isolation.ts";
import { buildPrompt } from "./patch/prompt.ts";
import { formatReceiptSummary } from "./patch/receipts.ts";
import {
  SEVERITY_RANK,
  type AttemptRecord,
  type PatchOptions,
  type PatchReceipt,
} from "./patch/types.ts";
import {
  runVerification,
  selectVerifyMetrics,
  verificationRegressed,
} from "./patch/verification.ts";
import { senseProject, type SensingResult } from "./sensing.ts";
import { MemoryStore } from "./memory/store.ts";

export { CODEMOD_RULES, codemodDiff, isCodemodEligible, type CodemodResult } from "./patch/codemods.ts";
export {
  applyDiff,
  isSensitivePath,
  makeUnifiedDiff,
  parseUnifiedDiff,
  type ApplyDiffOptions,
  type ApplyDiffResult,
  type DiffFile,
  type DiffHunk,
  type ParsedDiff,
} from "./patch/diff.ts";
export { dirtyEntries, gitToplevel } from "./patch/isolation.ts";
export { buildPrompt, type PromptOptions } from "./patch/prompt.ts";
export { formatReceiptSummary } from "./patch/receipts.ts";
export type {
  AttemptRecord,
  PatchDecision,
  PatchOptions,
  PatchReceipt,
  ReviewProposal,
  ReviewVerdict,
  VerificationRun,
} from "./patch/types.ts";
export {
  countFailures,
  selectVerifyMetrics,
  verificationRegressed,
} from "./patch/verification.ts";

function targetedKey(finding: Finding): string {
  return `${finding.rule}|${finding.file}`;
}

export async function runPatchLoop(options: PatchOptions): Promise<PatchReceipt> {
  const startedAt = Date.now();
  const project = resolve(options.project);
  const findings = sortFindings(options.findings);
  const goal = options.goal ?? `Resolve ${findings.length} finding(s)`;
  const constraints = options.constraints ?? [];
  const maxAttempts = Math.min(5, Math.max(1, options.maxAttempts ?? 3));
  const maxFiles = options.maxFiles ?? 5;
  const maxChangedLines = options.maxChangedLines ?? 400;
  const timeBudgetMs = options.timeBudgetMs ?? 600_000;
  const artifactDir = resolve(options.artifactDir ?? join(project, ".reflex"));
  const id = createHash("sha256")
    .update(`${project}|${findings.map((f) => f.id).join("|")}|${startedAt}`)
    .digest("hex")
    .slice(0, 12);
  const targetFiles = [
    ...new Set(
      (options.targetFiles ?? findings.map((f) => f.file)).map((f) => f.split(sep).join("/")),
    ),
  ].slice(0, maxFiles);

  const receipt: PatchReceipt = {
    id,
    createdAt: new Date(startedAt).toISOString(),
    finishedAt: "",
    project,
    isolation: "none",
    branch: null,
    worktreePath: null,
    worktreeKept: false,
    goal,
    findingsTargeted: findings,
    baseline: { score: null, findings: 0, verification: [], baselineFailed: false },
    attempts: [],
    decision: "rejected",
    decisionReasons: [],
    provider: options.providerLabel ?? (options.llm ? "injected-llm" : "codemod"),
    filesTouched: [],
    diff: "",
    artifactDir,
    receiptPath: join(artifactDir, `receipt-${id}.json`),
    summaryPath: join(artifactDir, `receipt-${id}.md`),
    diffPath: null,
  };

  const finish = (): PatchReceipt => {
    receipt.finishedAt = new Date().toISOString();
    receipt.diff = redactSecretsInText(receipt.diff);
    for (const attempt of receipt.attempts) {
      attempt.diff = redactSecretsInText(attempt.diff);
    }
    mkdirSync(artifactDir, { recursive: true });
    if (receipt.diff.trim() !== "") {
      receipt.diffPath = join(artifactDir, `patch-${id}.diff`);
      writeFileSync(receipt.diffPath, `${receipt.diff}\n`);
    }
    writeFileSync(receipt.receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    writeFileSync(receipt.summaryPath, formatReceiptSummary(receipt));
    if (options.recordMemory !== false) {
      try {
        MemoryStore.open(project, {
          artifactDir,
          config: options.memoryConfig,
        }).recordPatchReceipt(receipt);
      } catch {
        // Memory recording never fails a patch run.
      }
    }
    return receipt;
  };

  if (!existsSync(project)) {
    receipt.decisionReasons.push(`Project not found: ${project}`);
    return finish();
  }
  if (findings.length === 0) {
    receipt.decisionReasons.push("No findings targeted; nothing to patch");
    return finish();
  }

  const top = gitToplevel(project);
  if (top && !options.allowDirty) {
    const dirty = dirtyEntries(top);
    if (dirty.length > 0) {
      receipt.decisionReasons.push(
        `Working tree has uncommitted changes (${dirty.length} entr${dirty.length === 1 ? "y" : "ies"}); ` +
          "commit or stash them, or pass --allow-dirty to patch from HEAD. Nothing was modified.",
      );
      return finish();
    }
  }

  let metrics: string[];
  try {
    metrics = selectVerifyMetrics(project, options.verifyMetrics);
  } catch (error) {
    receipt.decisionReasons.push((error as Error).message);
    return finish();
  }

  const targetedKeys = new Set(findings.map(targetedKey));
  let verifiedDiff: ParsedDiff | null = null;
  let verifiedSource = "";
  let baselineSensing: SensingResult | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (Date.now() - startedAt > timeBudgetMs) {
      receipt.decisionReasons.push(`Time budget of ${timeBudgetMs}ms exhausted before attempt ${attempt}`);
      break;
    }
    const record: AttemptRecord = {
      attempt,
      source: "unknown",
      outcome: "error",
      reasons: [],
      diff: "",
      filesTouched: [],
      changedLines: 0,
      verification: [],
      findingsBefore: 0,
      findingsAfter: null,
      targetedResolved: 0,
      newCriticalHigh: 0,
    };
    receipt.attempts.push(record);

    let isolation: Isolation;
    try {
      isolation = createIsolation(project, id, attempt);
    } catch (error) {
      record.reasons.push((error as Error).message);
      break;
    }
    receipt.isolation = isolation.kind;
    receipt.branch = isolation.branch;
    receipt.worktreePath = isolation.root;
    let keepIsolation = false;

    try {
      const isoProject = isolation.projectDir;
      // Reproduce first: baseline sensing and verification in isolation.
      const baseline = senseProject(isoProject);
      if (attempt === 1) {
        baselineSensing = baseline;
        receipt.baseline.score = baseline.score;
        receipt.baseline.findings = baseline.findings.length;
      }
      record.findingsBefore = baseline.findings.length;
      const present = baseline.findings.filter((f) => targetedKeys.has(targetedKey(f)));
      if (present.length === 0) {
        record.outcome = "rejected";
        record.reasons.push("Targeted findings are not present in the isolated tree; nothing to patch");
        break;
      }

      const baselineVerification = runVerification(metrics, isoProject, 180_000);
      if (attempt === 1) {
        receipt.baseline.verification = baselineVerification;
        receipt.baseline.baselineFailed = baselineVerification.some((r) => r.status !== 0);
      }
      if (baselineVerification.some((r) => r.status !== 0) && !options.allowBaselineFailure) {
        record.outcome = "rejected";
        record.reasons.push(
          "Baseline verification already fails (" +
            baselineVerification.filter((r) => r.status !== 0).map((r) => r.metric).join(", ") +
            "); fix that first or pass --allow-baseline-failure to judge by no-new-failures",
        );
        break;
      }

      // Produce a diff: codemod first when applicable, else the LLM.
      let diffText: string | null = null;
      const codemod = attempt === 1 && !options.skipCodemods ? codemodDiff(isoProject, findings) : null;
      if (codemod) {
        record.source = codemod.name;
        diffText = codemod.diff;
      } else if (options.codemodsOnly) {
        record.outcome = "rejected";
        record.reasons.push("No mechanical codemod applies to these findings and --codemods-only forbids the LLM");
        break;
      } else {
        record.source = receipt.provider;
        if (!options.llm) {
          record.reasons.push("No LLM available for patch generation; nothing was modified");
          break;
        }
        const prompt = buildPrompt(goal, constraints, findings, isoProject, targetFiles, {
          roleTemplate: options.historyDigest
            ? `${options.promptTemplate ?? ""}\n\n${options.historyDigest}`.trim()
            : options.promptTemplate,
          contextBudgetChars: options.contextBudgetChars,
          excerptAroundFindings: options.excerptAroundFindings,
        });
        try {
          diffText = await options.llm(prompt);
        } catch (error) {
          record.reasons.push(
            `LLM call failed: ${(error as Error).message}. No files were modified. ` +
              "Run `reflex setup` to choose a provider, or check the configured provider is reachable.",
          );
          break;
        }
      }

      let parsed: ParsedDiff;
      try {
        parsed = parseUnifiedDiff(diffText ?? "");
        const applied = applyDiff(isoProject, parsed, {
          maxFiles,
          maxChangedLines,
          allowSensitiveFiles: options.allowSensitiveFiles,
          allowedFiles: targetFiles,
        });
        record.diff = parsed.raw;
        record.filesTouched = applied.filesTouched;
        record.changedLines = applied.changedLines;
      } catch (error) {
        record.outcome = "rejected";
        record.reasons.push((error as Error).message);
        continue;
      }

      // Verify after: sensing delta plus allowlisted verification.
      const after = senseProject(isoProject);
      record.findingsAfter = after.findings.length;
      const afterKeys = new Set(after.findings.map(targetedKey));
      record.resolvedKeys = [...targetedKeys].filter((k) => !afterKeys.has(k));
      record.targetedResolved = record.resolvedKeys.length;
      const baselineIds = new Set(baseline.findings.map((f) => f.id));
      const newCriticalHigh = after.findings.filter(
        (f) => (f.severity === "critical" || f.severity === "high") && !baselineIds.has(f.id),
      );
      record.newCriticalHigh = newCriticalHigh.length;

      const afterVerification = runVerification(metrics, isoProject, 180_000);
      record.verification = afterVerification;

      const reasons: string[] = [];
      if (record.targetedResolved === 0) {
        reasons.push("Patch did not resolve any targeted finding");
      }
      if (newCriticalHigh.length > 0) {
        reasons.push(
          `Patch introduced ${newCriticalHigh.length} new critical/high finding(s): ` +
            newCriticalHigh.map((f) => `${f.rule} at ${f.file}:${f.line}`).join(", "),
        );
      }
      reasons.push(...verificationRegressed(baselineVerification, afterVerification));

      if (reasons.length > 0) {
        record.outcome = "rejected";
        record.reasons.push(...reasons);
        keepIsolation = options.keepWorktree === true;
        continue;
      }

      // Reviewer (Phase 3): deterministic checks plus optional LLM
      // review, before approval tiers. A veto rejects with reasons;
      // reviewer errors fail closed. Nothing has been applied yet.
      if (options.reviewer) {
        try {
          record.review = await options.reviewer({
            diff: redactSecretsInText(parsed.raw),
            filesTouched: record.filesTouched,
            changedLines: record.changedLines,
            findings,
            targetFiles,
            attempt: record,
            baselineVerification,
          });
        } catch (error) {
          record.review = {
            verdict: "vetoed",
            reasons: [`Reviewer failed closed: ${(error as Error).message}`],
            checks: [],
          };
        }
        if (record.review.verdict === "vetoed") {
          record.outcome = "rejected";
          record.reasons.push(
            ...record.review.reasons.map((reason) => `Reviewer veto: ${reason}`),
          );
          receipt.diff = parsed.raw;
          receipt.filesTouched = record.filesTouched;
          receipt.decisionReasons.push(
            "Verified patch vetoed by reviewer; proposed diff kept in receipt for inspection, nothing applied",
          );
          keepIsolation = options.keepWorktree === true;
          break;
        }
        record.reasons.push("Reviewer approved the verified proposal");
      }

      record.outcome = "verified";
      record.reasons.push(
        `Resolved ${record.targetedResolved} targeted finding group(s), no new critical/high, verification held`,
      );
      verifiedDiff = parsed;
      verifiedSource = record.source;
      receipt.diff = parsed.raw;
      receipt.filesTouched = record.filesTouched;
      keepIsolation = options.keepWorktree === true;
      receipt.worktreeKept = keepIsolation;
      break;
    } finally {
      isolation.cleanup(keepIsolation);
      if (!keepIsolation) {
        // Path was removed; keep the record honest. The branch name and
        // diff remain in the receipt.
        receipt.worktreePath = null;
        receipt.worktreeKept = false;
      }
    }
  }

  if (!verifiedDiff) {
    if (receipt.decisionReasons.length === 0) {
      receipt.decisionReasons.push(
        `No verified patch after ${receipt.attempts.length} attempt(s); original tree untouched`,
      );
    }
    return finish();
  }

  // Approval tiers.
  const maxSeverity = findings.reduce<Severity>(
    (worst, f) => (SEVERITY_RANK[f.severity] < SEVERITY_RANK[worst] ? f.severity : worst),
    "info",
  );
  const isCodemod = verifiedSource.startsWith("codemod:");
  const tierAllowsAuto =
    isCodemod && options.autoApplyMechanical === true && SEVERITY_RANK[maxSeverity] >= SEVERITY_RANK.medium;
  const wantsApply = options.apply === true || tierAllowsAuto;

  if (!wantsApply) {
    receipt.decision = "proposed";
    receipt.decisionReasons.push(
      "Verified patch proposed only (default tier). Review the diff and receipt, then re-run with --apply.",
    );
    return finish();
  }
  if (
    (maxSeverity === "critical" || maxSeverity === "high") &&
    !options.allowCriticalApply &&
    !tierAllowsAuto
  ) {
    receipt.decision = "proposed";
    receipt.decisionReasons.push(
      `Verified patch targets ${maxSeverity} findings; critical/high patches are propose-only unless --allow-critical-apply is passed`,
    );
    return finish();
  }

  try {
    applyDiff(project, verifiedDiff, {
      maxFiles,
      maxChangedLines,
      allowSensitiveFiles: options.allowSensitiveFiles,
      allowedFiles: targetFiles,
    });
    receipt.decision = "applied";
    receipt.decisionReasons.push(
      tierAllowsAuto && options.apply !== true
        ? "Verified mechanical patch auto-applied under the low/medium codemod tier"
        : "Verified patch applied to the working tree; it applied cleanly to current state",
    );
  } catch (error) {
    receipt.decision = "proposed";
    receipt.decisionReasons.push(
      `Verified patch no longer applies cleanly to the working tree (${(error as Error).message}); proposed only, nothing written`,
    );
  }
  void baselineSensing;
  return finish();
}
