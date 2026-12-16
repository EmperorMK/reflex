/**
 * Governor: one policy for the whole swarm run. Caps on agents,
 * LLM calls, attempts, wall time, and whole-run blast radius, with
 * every decision logged with its reason.
 */
import type { AgentAssignment } from "./bus.ts";
import type { SwarmConfig } from "./roles.ts";

export interface GovernorDecision {
  decision: "admit" | "skip" | "serialize" | "note";
  subject: string;
  reason: string;
}

export interface Admission {
  allowed: boolean;
  /** Patch attempts this agent may use. */
  attempts: number;
  /** Changed-line cap for this agent's patch. */
  maxChangedLines: number;
  reasons: string[];
}

/**
 * Whole-run budget enforcement. Calls, attempts, and changed lines
 * are reserved at admission (worst case) and unused reservation is
 * released on completion, so parallel agents can never jointly
 * overspend. Every decision is logged with its reason.
 */
export class SwarmGovernor {
  readonly decisions: GovernorDecision[] = [];
  agentsRun = 0;
  reservedLlmCalls = 0;
  reservedAttempts = 0;
  reservedChangedLines = 0;
  readonly reservedFiles = new Set<string>();

  constructor(
    readonly config: SwarmConfig,
    readonly startedAt: number,
  ) {}

  log(decision: GovernorDecision["decision"], subject: string, reason: string): void {
    this.decisions.push({ decision, subject, reason });
  }

  admit(
    assignment: AgentAssignment,
    options: { needsLlm: boolean; reviewLlm: boolean; maxAttemptsPerAgent: number; now: number },
  ): Admission {
    const subject = assignment.role.id;
    const deny = (reason: string): Admission => {
      this.log("skip", subject, reason);
      return { allowed: false, attempts: 0, maxChangedLines: 0, reasons: [reason] };
    };

    if (this.agentsRun >= this.config.maxAgents) {
      return deny(`agent cap reached (${this.config.maxAgents})`);
    }
    const elapsed = options.now - this.startedAt;
    if (elapsed > this.config.timeBudgetMs) {
      return deny(
        `wall-time budget exhausted (${elapsed}ms of ${this.config.timeBudgetMs}ms)`,
      );
    }
    const newFiles = assignment.targetFiles.filter((file) => !this.reservedFiles.has(file));
    if (this.reservedFiles.size + newFiles.length > this.config.maxFiles) {
      return deny(
        `whole-run file blast radius would exceed cap ` +
          `(${this.reservedFiles.size} reserved + ${newFiles.length} new > ${this.config.maxFiles})`,
      );
    }
    const linesRemaining = this.config.maxChangedLines - this.reservedChangedLines;
    if (linesRemaining <= 0) {
      return deny(`whole-run changed-line blast radius exhausted (${this.config.maxChangedLines})`);
    }

    let attempts = Math.min(options.maxAttemptsPerAgent, this.config.maxAttempts - this.reservedAttempts);
    if (attempts <= 0) {
      return deny(`total attempt cap reached (${this.config.maxAttempts})`);
    }
    let llmReservation = 0;
    if (options.needsLlm || options.reviewLlm) {
      const callsRemaining = this.config.maxLlmCalls - this.reservedLlmCalls;
      const reviewCalls = options.reviewLlm ? 1 : 0;
      if (callsRemaining <= reviewCalls && options.needsLlm) {
        return deny(`total LLM call cap reached (${this.config.maxLlmCalls})`);
      }
      if (options.needsLlm) {
        attempts = Math.min(attempts, callsRemaining - reviewCalls);
      }
      llmReservation = (options.needsLlm ? attempts : 0) + reviewCalls;
    }

    const maxChangedLines = Math.min(400, linesRemaining);
    this.agentsRun += 1;
    this.reservedAttempts += attempts;
    this.reservedLlmCalls += llmReservation;
    this.reservedChangedLines += maxChangedLines;
    for (const file of assignment.targetFiles) this.reservedFiles.add(file);
    this.log(
      "admit",
      subject,
      `rank ${assignment.rankScore.toFixed(2)}, ${assignment.findings.length} finding(s), ` +
        `${assignment.targetFiles.length} file(s), attempts ${attempts}, ` +
        `LLM calls reserved ${llmReservation}, changed-line cap ${maxChangedLines}`,
    );
    return { allowed: true, attempts, maxChangedLines, reasons: [] };
  }

  /** Release unused reservation after an agent finishes. */
  release(admission: Admission, used: { attempts: number; llmCalls: number; changedLines: number }, needsLlm: boolean, reviewLlm: boolean): void {
    const reservedCalls = (needsLlm ? admission.attempts : 0) + (reviewLlm ? 1 : 0);
    this.reservedAttempts -= Math.max(0, admission.attempts - used.attempts);
    this.reservedLlmCalls -= Math.max(0, reservedCalls - used.llmCalls);
    this.reservedChangedLines -= Math.max(0, admission.maxChangedLines - used.changedLines);
  }
}
