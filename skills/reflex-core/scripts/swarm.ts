/**
 * Reflex swarm orchestration (Phase 3).
 *
 * Specialist agents, one per finding category, work a shared findings
 * bus under one governor policy. Execution happens only through the
 * Phase 2 verified patch loop: isolated worktree, diff-only patches,
 * reproduce/verify, receipts, approval tiers. The swarm adds routing,
 * ranking, budgets, conflict handling, and review. It never writes
 * to the user tree directly. Phase 4 memory suppresses known false
 * positives, adjusts ranking within bounded limits, and feeds each
 * specialist a redacted history digest; --no-memory reproduces
 * Phase 3 routing exactly.
 *
 * Determinism: routing, dedupe, and ranking are pure functions of the
 * findings and config. Same input, same plan. Codemod-eligible
 * findings skip the LLM entirely, so a codemod-only swarm run needs
 * no model at all. LLM specialists need a reachable provider
 * chosen in reflex setup; failure degrades to skipped-with-reason and no
 * writes, never a partial apply.
 */

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  redactSecretsInText,
  type Category,
  type Finding,
  type Severity,
} from "./findings.ts";
import {
  isCodemodEligible,
  runPatchLoop,
  type PatchReceipt,
  type ReviewVerdict,
} from "./patch.ts";
import { senseProject } from "./sensing.ts";
import { MemoryStore } from "./memory/store.ts";
import type { MemoryConfigOverrides } from "./memory/types.ts";
import { MAX_FILES_PER_AGENT, planSwarm, type AgentAssignment, type SwarmPlan } from "./swarm/bus.ts";
import { SwarmGovernor, type GovernorDecision } from "./swarm/governor.ts";
import { detectProposalConflicts, reviewProposal, type ProposalConflict } from "./swarm/review.ts";
import {
  modelForRole,
  resolveSwarmConfig,
  type LlmFn,
  type ModelTier,
  type SpecialistRole,
  type SwarmConfig,
  type SwarmConfigOverrides,
} from "./swarm/roles.ts";

export {
  MAX_FILES_PER_AGENT,
  planSwarm,
  rankFindings,
  type AgentAssignment,
  type RankedFinding,
  type SwarmPlan,
} from "./swarm/bus.ts";
export {
  SwarmGovernor,
  type Admission,
  type GovernorDecision,
} from "./swarm/governor.ts";
export {
  detectProposalConflicts,
  reviewProposal,
  type ProposalConflict,
} from "./swarm/review.ts";
export {
  SPECIALIST_ROLES,
  modelForRole,
  resolveSwarmConfig,
  type LlmFn,
  type ModelTier,
  type SpecialistRole,
  type SwarmConfig,
  type SwarmConfigOverrides,
} from "./swarm/roles.ts";

export type AgentOutcome =
  | "proposed" | "applied" | "rejected" | "vetoed" | "conflict" | "skipped";

export interface AgentReceipt {
  role: Category;
  tier: ModelTier;
  model: string;
  /** codemod, llm, or the patch-loop source that verified. */
  source: string;
  rankScore: number;
  findings: Array<{ id: string; rule: string; severity: Severity; file: string; line: number }>;
  targetFiles: string[];
  outcome: AgentOutcome;
  /** policy skips exit clean; llm skips are failures. */
  skipKind?: "policy" | "llm";
  reasons: string[];
  llmCalls: number;
  attempts: number;
  filesTouched: string[];
  changedLines: number;
  review: ReviewVerdict | null;
  patchReceiptPath: string | null;
  diffPath: string | null;
}

export interface SwarmReceipt {
  id: string;
  createdAt: string;
  finishedAt: string;
  project: string;
  apply: boolean;
  config: SwarmConfig;
  findingsTotal: number;
  plan: {
    assignments: Array<{ role: Category; rankScore: number; findings: number; targetFiles: string[]; codemodOnly: boolean }>;
    dropped: SwarmPlan["dropped"];
    duplicates: SwarmPlan["duplicates"];
    conflicts: SwarmPlan["conflicts"];
  };
  governorLog: GovernorDecision[];
  memory: {
    enabled: boolean;
    suppressed: number;
    autoSuppressed: number;
    corruptLines: number;
    suppressionFileErrors: number;
    historyInformed: boolean;
    suppressedFindings: Array<{
      id: string; rule: string; file: string; reason: string; source: string;
    }>;
    /** Cross-project learning (Phase 5, opt-in). Suggestions are advisory. */
    crossProject: {
      enabled: boolean;
      globalCorruptLines: number;
      contributionWarning?: string;
      suggestions: Array<{
        rule: string; projects: number; command: string;
      }>;
    };
  };
  agents: AgentReceipt[];
  proposalConflicts: ProposalConflict[];
  totals: {
    agentsRun: number;
    agentsSkipped: number;
    llmCalls: number;
    attempts: number;
    filesTouched: string[];
    changedLines: number;
    proposed: number;
    applied: number;
    rejected: number;
    vetoed: number;
    conflict: number;
  };
  receiptPath: string;
  summaryPath: string;
}

export interface SwarmOptions {
  project: string;
  /** Defaults to sensing the project. */
  findings?: Finding[];
  config?: SwarmConfigOverrides;
  apply?: boolean;
  allowCriticalApply?: boolean;
  allowDirty?: boolean;
  allowBaselineFailure?: boolean;
  allowSensitiveFiles?: boolean;
  /** Mechanical codemods only across the whole swarm. */
  codemodsOnly?: boolean;
  maxAttemptsPerAgent?: number;
  verifyMetrics?: string[];
  artifactDir?: string;
  /** Model label used when a tier has no configured model. */
  defaultModel?: string;
  providerLabel?: string;
  /**
   * LLM factory per specialist. Return undefined when no model is
   * available: that agent degrades to skipped-with-reason (or to its
   * codemod subset) and writes nothing. Tests inject fakes here.
   */
  llmForRole?: (role: SpecialistRole, model: string) => LlmFn | undefined;
  /** Reviewer LLM, used only when config.reviewLlm is on. */
  reviewLlmFn?: LlmFn;
  /** Disable outcome memory entirely (Phase 3 behavior). */
  noMemory?: boolean;
  /** Route suppressed findings too. */
  noSuppress?: boolean;
  memoryConfig?: MemoryConfigOverrides;
}

export async function runSwarm(options: SwarmOptions): Promise<SwarmReceipt> {
  const startedAt = Date.now();
  const project = resolve(options.project);
  const config = resolveSwarmConfig(options.config ?? {});
  const artifactDir = resolve(options.artifactDir ?? join(project, ".reflex"));
  const sensed = options.findings ?? senseProject(project).findings;
  const memory = MemoryStore.open(project, {
    artifactDir,
    config: {
      ...options.memoryConfig,
      ...(options.noMemory ? { enabled: false } : {}),
    },
  });
  if (memory.enabled) memory.recordCheck(sensed, null);
  const partition =
    memory.enabled && !options.noSuppress
      ? memory.partition(sensed)
      : { active: sensed, suppressed: [], autoCreated: [], suppressionFileErrors: [] };
  const findings = partition.active;
  const historyInformed =
    memory.enabled &&
    memory.outcomes.some((record) => sensed.some((f) => f.rule === record.rule));
  const plan = planSwarm(
    findings,
    config,
    memory.enabled ? memory.adjustmentFn() : undefined,
  );
  const governor = new SwarmGovernor(config, startedAt);
  const apply = options.apply === true;
  const concurrency = apply ? 1 : config.concurrency;
  if (apply && config.concurrency > 1) {
    governor.log(
      "serialize", "swarm",
      "--apply serializes agents (concurrency 1) so applied diffs land one at a time",
    );
  }
  for (const conflict of plan.conflicts) {
    governor.log(
      "serialize", conflict.roles.join("+"),
      `shared target file(s) ${conflict.files.join(", ")}; agents run one at a time`,
    );
  }

  const id = createHash("sha256")
    .update(`${project}|${findings.map((f) => f.id).join("|")}|${startedAt}`)
    .digest("hex")
    .slice(0, 12);

  const agents: AgentReceipt[] = [];
  const proposals: Array<{ role: Category; diff: string; agent: AgentReceipt }> = [];
  let anyApplied = false;
  const appliedFiles = new Set<string>();

  const runAgent = async (assignment: AgentAssignment): Promise<void> => {
    const specialist = assignment.role;
    const model = modelForRole(specialist, config, options.defaultModel);
    const agent: AgentReceipt = {
      role: specialist.id,
      tier: specialist.tier,
      model,
      source: assignment.codemodOnly ? "codemod" : "llm",
      rankScore: assignment.rankScore,
      findings: assignment.findings.map((f) => ({
        id: f.id, rule: f.rule, severity: f.severity, file: f.file, line: f.line,
      })),
      targetFiles: assignment.targetFiles,
      outcome: "skipped",
      reasons: [],
      llmCalls: 0,
      attempts: 0,
      filesTouched: [],
      changedLines: 0,
      review: null,
      patchReceiptPath: null,
      diffPath: null,
    };
    agents.push(agent);

    if (apply && assignment.targetFiles.some((file) => appliedFiles.has(file))) {
      agent.skipKind = "policy";
      agent.reasons.push(
        "conflict: an earlier applied agent already modified a target file; " +
          "re-run the swarm to re-sense before patching it again",
      );
      governor.log("skip", specialist.id, agent.reasons[0]);
      return;
    }

    const codemodSubset = assignment.findings.filter(isCodemodEligible);
    let mode: "codemod" | "llm" = assignment.codemodOnly || options.codemodsOnly ? "codemod" : "llm";
    let llm: LlmFn | undefined;
    if (mode === "llm") {
      llm = options.llmForRole?.(specialist, model);
      if (!llm && codemodSubset.length > 0) {
        mode = "codemod";
        agent.reasons.push(
          "no LLM available; running the codemod-eligible subset only, " +
            "remaining findings need a model",
        );
      } else if (!llm) {
        agent.skipKind = "llm";
        agent.reasons.push(
          "no LLM available for this specialist and no codemod applies; " +
            "skipped with no writes. Run `reflex setup` to choose a provider.",
        );
        governor.log("skip", specialist.id, agent.reasons[0]);
        return;
      }
    }
    if (mode === "codemod" && codemodSubset.length === 0) {
      agent.skipKind = "policy";
      agent.reasons.push(
        options.codemodsOnly
          ? "no mechanical codemod applies and --codemods-only forbids the LLM"
          : "no mechanical codemod applies to these findings",
      );
      governor.log("skip", specialist.id, agent.reasons[0]);
      return;
    }

    const reviewLlm = config.reviewLlm && options.reviewLlmFn !== undefined;
    if (config.reviewLlm && !options.reviewLlmFn) {
      governor.log(
        "note", specialist.id,
        "LLM review configured but no reviewer model available; deterministic checks only",
      );
    }
    const admission = governor.admit(assignment, {
      needsLlm: mode === "llm",
      reviewLlm,
      maxAttemptsPerAgent: mode === "codemod" ? 1 : (options.maxAttemptsPerAgent ?? 3),
      now: Date.now(),
    });
    if (!admission.allowed) {
      agent.skipKind = "policy";
      agent.reasons.push(...admission.reasons);
      return;
    }

    const countingLlm: LlmFn | undefined = llm
      ? async (prompt: string) => {
          agent.llmCalls += 1;
          return (llm as LlmFn)(prompt);
        }
      : undefined;
    const countingReview: LlmFn | undefined = reviewLlm
      ? async (prompt: string) => {
          agent.llmCalls += 1;
          return (options.reviewLlmFn as LlmFn)(prompt);
        }
      : undefined;

    const remainingMs = Math.max(1, config.timeBudgetMs - (Date.now() - startedAt));
    let receipt: PatchReceipt;
    try {
      receipt = await runPatchLoop({
        project,
        findings: mode === "codemod" && !assignment.codemodOnly ? codemodSubset : assignment.findings,
        goal: `${specialist.title} specialist: resolve ${assignment.findings.length} ${specialist.id} finding(s)`,
        targetFiles: assignment.targetFiles,
        apply,
        allowCriticalApply: options.allowCriticalApply,
        // After an earlier agent applied, the tree is dirty by design;
        // the patch loop still requires the diff to apply cleanly.
        allowDirty: options.allowDirty === true || anyApplied,
        allowBaselineFailure: options.allowBaselineFailure,
        allowSensitiveFiles: options.allowSensitiveFiles,
        maxAttempts: admission.attempts,
        maxFiles: MAX_FILES_PER_AGENT,
        maxChangedLines: admission.maxChangedLines,
        timeBudgetMs: remainingMs,
        artifactDir,
        verifyMetrics: options.verifyMetrics,
        codemodsOnly: mode === "codemod",
        llm: countingLlm,
        providerLabel:
          mode === "codemod"
            ? "codemod"
            : `${options.providerLabel ?? "llm"} (${model}, ${specialist.tier} tier)`,
        promptTemplate: specialist.promptTemplate,
        historyDigest: memory.enabled
          ? memory.digest(specialist.id, assignment.findings, 1200) || undefined
          : undefined,
        recordMemory: false,
        contextBudgetChars: Math.max(
          1000,
          specialist.contextBudgetChars -
            (memory.enabled ? memory.digest(specialist.id, assignment.findings, 1200).length : 0),
        ),
        excerptAroundFindings: true,
        reviewer: (proposal) =>
          reviewProposal(proposal, {
            maxChangedLines: admission.maxChangedLines,
            llmReview: countingReview,
          }),
      });
    } catch (error) {
      agent.outcome = "rejected";
      agent.reasons.push(`patch loop error: ${(error as Error).message}; nothing applied by this agent`);
      governor.release(admission, { attempts: 0, llmCalls: agent.llmCalls, changedLines: 0 }, mode === "llm", reviewLlm);
      return;
    }

    agent.attempts = receipt.attempts.length;
    agent.filesTouched = receipt.filesTouched;
    agent.changedLines = receipt.attempts.reduce(
      (max, attempt) => Math.max(max, attempt.changedLines), 0,
    );
    agent.patchReceiptPath = receipt.receiptPath;
    agent.diffPath = receipt.diffPath;
    const reviewed = receipt.attempts.find((attempt) => attempt.review);
    agent.review = reviewed?.review ?? null;
    const verifiedAttempt = receipt.attempts.find((attempt) => attempt.outcome === "verified");
    if (verifiedAttempt) {
      agent.source = verifiedAttempt.source;
      const groups = new Set(
        assignment.findings.map((f) => `${f.rule}|${f.file}`),
      ).size;
      if (verifiedAttempt.targetedResolved < groups) {
        agent.reasons.push(
          `partial: resolved ${verifiedAttempt.targetedResolved} of ${groups} targeted ` +
            "finding group(s); re-run the swarm after this proposal lands",
        );
      }
    }
    agent.reasons.push(...receipt.decisionReasons);
    governor.release(
      admission,
      {
        attempts: agent.attempts,
        llmCalls: agent.llmCalls,
        changedLines: receipt.decision === "rejected" ? 0 : agent.changedLines,
      },
      mode === "llm",
      reviewLlm,
    );

    if (receipt.decision === "applied") {
      agent.outcome = "applied";
      anyApplied = true;
      for (const file of receipt.filesTouched) appliedFiles.add(file);
    } else if (receipt.decision === "proposed") {
      agent.outcome = "proposed";
      proposals.push({ role: specialist.id, diff: receipt.diff, agent });
    } else if (agent.review?.verdict === "vetoed") {
      agent.outcome = "vetoed";
    } else if (
      receipt.attempts.some((attempt) =>
        attempt.reasons.some((reason) => reason.startsWith("LLM call failed")),
      )
    ) {
      // Specialist LLM failure degrades to skipped-with-reason. The
      // underlying reason (for example no provider configured, run
      // reflex setup) is surfaced, not buried in the patch receipt.
      agent.outcome = "skipped";
      agent.skipKind = "llm";
      agent.reasons.push("specialist LLM failed; skipped with no writes");
      const failure = receipt.attempts
        .flatMap((attempt) => attempt.reasons)
        .find((reason) => reason.startsWith("LLM call failed"));
      if (failure) agent.reasons.push(failure);
    } else {
      agent.outcome = "rejected";
    }
  };

  // Scheduler: up to `concurrency` agents at once, never two agents
  // sharing a target file. Rank order is the start order.
  const pending = [...plan.assignments];
  const running = new Map<Category, { files: string[]; done: Promise<void> }>();
  while (pending.length > 0 || running.size > 0) {
    let started = false;
    for (let i = 0; i < pending.length && running.size < concurrency; i += 1) {
      const candidate = pending[i];
      const blocked = [...running.values()].some((entry) =>
        entry.files.some((file) => candidate.targetFiles.includes(file)),
      );
      if (blocked) continue;
      pending.splice(i, 1);
      i -= 1;
      started = true;
      const done = runAgent(candidate).finally(() => {
        running.delete(candidate.role.id);
      });
      running.set(candidate.role.id, { files: candidate.targetFiles, done });
    }
    if (running.size > 0) {
      await Promise.race([...running.values()].map((entry) => entry.done));
    } else if (!started && pending.length > 0) {
      // Nothing running and nothing eligible cannot happen (an empty
      // running set blocks nobody); break defensively.
      break;
    }
  }

  agents.sort((a, b) => b.rankScore - a.rankScore || (a.role < b.role ? -1 : 1));

  const proposalConflicts = detectProposalConflicts(
    proposals.map((proposal) => ({ role: proposal.role, diff: proposal.diff })),
  );
  for (const conflict of proposalConflicts) {
    const lower = proposals.find((proposal) => proposal.role === conflict.roles[1]);
    if (lower && lower.agent.outcome === "proposed") {
      lower.agent.outcome = "conflict";
      lower.agent.reasons.push(conflict.reason);
    }
    governor.log("note", conflict.roles.join("+"), conflict.reason);
  }

  const totals: SwarmReceipt["totals"] = {
    agentsRun: governor.agentsRun,
    agentsSkipped: agents.filter((agent) => agent.outcome === "skipped").length,
    llmCalls: agents.reduce((sum, agent) => sum + agent.llmCalls, 0),
    attempts: agents.reduce((sum, agent) => sum + agent.attempts, 0),
    filesTouched: [...new Set(agents.flatMap((agent) => agent.filesTouched))].sort(),
    changedLines: agents
      .filter((agent) => agent.outcome === "proposed" || agent.outcome === "applied")
      .reduce((sum, agent) => sum + agent.changedLines, 0),
    proposed: agents.filter((agent) => agent.outcome === "proposed").length,
    applied: agents.filter((agent) => agent.outcome === "applied").length,
    rejected: agents.filter((agent) => agent.outcome === "rejected").length,
    vetoed: agents.filter((agent) => agent.outcome === "vetoed").length,
    conflict: agents.filter((agent) => agent.outcome === "conflict").length,
  };

  const receipt: SwarmReceipt = {
    id,
    createdAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    project,
    apply,
    config,
    findingsTotal: sensed.length,
    plan: {
      assignments: plan.assignments.map((assignment) => ({
        role: assignment.role.id,
        rankScore: assignment.rankScore,
        findings: assignment.findings.length,
        targetFiles: assignment.targetFiles,
        codemodOnly: assignment.codemodOnly,
      })),
      dropped: plan.dropped,
      duplicates: plan.duplicates,
      conflicts: plan.conflicts,
    },
    governorLog: governor.decisions,
    memory: {
      enabled: memory.enabled,
      suppressed: partition.suppressed.length,
      autoSuppressed: partition.autoCreated.length,
      corruptLines: memory.corruptLines,
      suppressionFileErrors: memory.enabled ? memory.suppressionFileErrors.length : 0,
      historyInformed,
      suppressedFindings: partition.suppressed.map((entry) => ({
        id: entry.finding.id,
        rule: entry.finding.rule,
        file: entry.finding.file,
        reason: entry.suppression.reason,
        source: entry.suppression.source,
      })),
      crossProject: {
        enabled: memory.crossProjectEnabled,
        globalCorruptLines: memory.crossProjectStatus().globalCorruptLines,
        ...(memory.contributionWarning
          ? { contributionWarning: memory.contributionWarning }
          : {}),
        suggestions: memory.enabled
          ? memory.suggestions(findings).map((suggestion) => ({
              rule: suggestion.rule,
              projects: suggestion.projects,
              command: suggestion.command,
            }))
          : [],
      },
    },
    agents,
    proposalConflicts,
    totals,
    receiptPath: join(artifactDir, `swarm-${id}.json`),
    summaryPath: join(artifactDir, `swarm-${id}.md`),
  };
  mkdirSync(artifactDir, { recursive: true });
  writeFileSync(
    receipt.receiptPath,
    `${redactSecretsInText(JSON.stringify(receipt, null, 2))}\n`,
  );
  writeFileSync(receipt.summaryPath, formatSwarmSummary(receipt));
  if (memory.enabled) {
    try {
      memory.recordSwarmReceipt(receipt);
    } catch {
      // Memory recording never fails a swarm run.
    }
  }
  return receipt;
}

/**
 * Exit codes, consistent with check/patch: 0 when the run completed
 * with every executed agent verified (or nothing to do, or policy
 * skips only), 1 when any agent was rejected, vetoed, in conflict,
 * or skipped because its LLM was unavailable or failed. Usage
 * errors are 2, handled by the CLI.
 */
export function swarmExitCode(receipt: SwarmReceipt): 0 | 1 {
  const failed = receipt.agents.some(
    (agent) =>
      agent.outcome === "rejected" ||
      agent.outcome === "vetoed" ||
      agent.outcome === "conflict" ||
      (agent.outcome === "skipped" && agent.skipKind === "llm"),
  );
  return failed ? 1 : 0;
}

export function formatSwarmSummary(receipt: SwarmReceipt): string {
  const lines: string[] = [
    `# Reflex swarm receipt ${receipt.id}`,
    "",
    `- Project: ${receipt.project}`,
    `- Mode: ${receipt.apply ? "apply (approval tiers per agent)" : "propose-only"}`,
    `- Findings: ${receipt.findingsTotal}, agents run: ${receipt.totals.agentsRun}, ` +
      `skipped: ${receipt.totals.agentsSkipped}`,
    `- LLM calls: ${receipt.totals.llmCalls}, attempts: ${receipt.totals.attempts}, ` +
      `changed lines (verified): ${receipt.totals.changedLines}`,
    `- Outcomes: proposed ${receipt.totals.proposed}, applied ${receipt.totals.applied}, ` +
      `rejected ${receipt.totals.rejected}, vetoed ${receipt.totals.vetoed}, ` +
      `conflict ${receipt.totals.conflict}`,
    ...(receipt.memory.enabled
      ? [
          `- Memory: ${receipt.memory.suppressed} suppressed finding(s)` +
            (receipt.memory.autoSuppressed > 0
              ? `, ${receipt.memory.autoSuppressed} auto-suppression(s) created`
              : "") +
            (receipt.memory.historyInformed ? ", ranking history-informed" : "") +
            (receipt.memory.corruptLines > 0
              ? `, ${receipt.memory.corruptLines} corrupt memory line(s) skipped`
              : "") +
            (receipt.memory.suppressionFileErrors > 0
              ? `, ${receipt.memory.suppressionFileErrors} suppressions.md parse error(s), entries not applied`
              : ""),
          ...receipt.memory.crossProject.suggestions.map(
            (suggestion) =>
              `- Suggestion (advisory, not applied): ${suggestion.rule} was declined or ` +
              `explicitly suppressed in ${suggestion.projects} other project(s). ` +
              `To suppress here: ${suggestion.command}`,
          ),
        ]
      : []),
    `- Created: ${receipt.createdAt}`,
    `- Finished: ${receipt.finishedAt}`,
    "",
    "## Routing plan",
  ];
  if (receipt.plan.assignments.length === 0) lines.push("- No assignments.");
  for (const assignment of receipt.plan.assignments) {
    lines.push(
      `- ${assignment.role}: rank ${assignment.rankScore.toFixed(2)}, ` +
        `${assignment.findings} finding(s), files ${assignment.targetFiles.join(", ")}` +
        (assignment.codemodOnly ? ", codemod-only (no LLM)" : ""),
    );
  }
  for (const dropped of receipt.plan.dropped) {
    lines.push(`- dropped ${dropped.rule} in ${dropped.file}: ${dropped.reason}`);
  }
  for (const duplicate of receipt.plan.duplicates) {
    lines.push(`- duplicate ${duplicate.droppedId}: ${duplicate.reason}`);
  }
  lines.push("", "## Governor log");
  if (receipt.governorLog.length === 0) lines.push("- No governor decisions.");
  for (const decision of receipt.governorLog) {
    lines.push(`- ${decision.decision} ${decision.subject}: ${decision.reason}`);
  }
  lines.push("", "## Agents");
  if (receipt.agents.length === 0) lines.push("- No agents ran.");
  for (const agent of receipt.agents) {
    lines.push(
      `- ${agent.role} (${agent.tier} tier, model ${agent.model}, source ${agent.source}): ` +
        `**${agent.outcome}**, LLM calls ${agent.llmCalls}, attempts ${agent.attempts}` +
        (agent.filesTouched.length > 0 ? `, files ${agent.filesTouched.join(", ")}` : ""),
    );
    for (const reason of agent.reasons) lines.push(`  - ${reason}`);
    if (agent.review) {
      lines.push(`  - review: ${agent.review.verdict}`);
      for (const check of agent.review.checks) {
        lines.push(`    - ${check.passed ? "pass" : "FAIL"} ${check.name}: ${check.detail}`);
      }
    }
    if (agent.patchReceiptPath) lines.push(`  - patch receipt: ${agent.patchReceiptPath}`);
    if (agent.diffPath) lines.push(`  - diff (redacted): ${agent.diffPath}`);
  }
  if (receipt.proposalConflicts.length > 0) {
    lines.push("", "## Proposal conflicts");
    for (const conflict of receipt.proposalConflicts) lines.push(`- ${conflict.reason}`);
  }
  lines.push("");
  return redactSecretsInText(lines.join("\n"));
}
