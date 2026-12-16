/**
 * Reviewer role and proposal conflict detection (Phase 3).
 * Deterministic checks first, optional LLM review, veto with
 * recorded reasons. No invented consensus scores.
 */
import { redactSecretsInText, type Category } from "../findings.ts";
import {
  parseUnifiedDiff,
  verificationRegressed,
  type ReviewProposal,
  type ReviewVerdict,
} from "../patch.ts";
import { scanText } from "../sensing.ts";
import type { LlmFn } from "./roles.ts";

/**
 * Review a verified proposal. Deterministic checks always run; LLM
 * review is opt-in and fail-closed (failure or an unparseable reply
 * vetoes). No consensus scores are invented: each check passes or
 * fails with a detail line.
 */
export async function reviewProposal(
  proposal: ReviewProposal,
  options: { maxChangedLines: number; llmReview?: LlmFn },
): Promise<ReviewVerdict> {
  const checks: ReviewVerdict["checks"] = [];
  const add = (name: string, passed: boolean, detail: string): void => {
    checks.push({ name, passed, detail });
  };

  const outside = proposal.filesTouched.filter((file) => !proposal.targetFiles.includes(file));
  add(
    "diff-touches-only-targeted-files",
    outside.length === 0,
    outside.length === 0
      ? `touched ${proposal.filesTouched.join(", ") || "nothing"}`
      : `touched untargeted file(s): ${outside.join(", ")}`,
  );
  add(
    "targeted-findings-resolved",
    proposal.attempt.targetedResolved > 0,
    `${proposal.attempt.targetedResolved} targeted finding group(s) resolved`,
  );
  add(
    "no-new-critical-high",
    proposal.attempt.newCriticalHigh === 0,
    `${proposal.attempt.newCriticalHigh} new critical/high finding(s)`,
  );
  const regressions = verificationRegressed(
    proposal.baselineVerification,
    proposal.attempt.verification,
  );
  add(
    "verification-held",
    regressions.length === 0,
    regressions.length === 0 ? "allowlisted metrics held against baseline" : regressions.join("; "),
  );
  add(
    "blast-radius",
    proposal.changedLines <= options.maxChangedLines,
    `${proposal.changedLines} changed line(s), cap ${options.maxChangedLines}`,
  );

  // Scan added lines for new secret or dangerous-pattern sinks.
  // A sink re-added unchanged (the line was rewritten for another
  // reason) is not new: only excess over the removed lines counts.
  const dangerousAdditions: string[] = [];
  try {
    const parsed = parseUnifiedDiff(proposal.diff);
    for (const file of parsed.files) {
      const linesOf = (kind: "add" | "remove"): string =>
        file.hunks
          .flatMap((hunk) => hunk.lines)
          .filter((line) => line.kind === kind)
          .map((line) => line.text)
          .join("\n");
      const securityRules = (text: string): Map<string, number> => {
        const counts = new Map<string, number>();
        for (const finding of scanText(file.newPath, text)) {
          if (finding.category === "security" &&
              (finding.severity === "critical" || finding.severity === "high")) {
            counts.set(finding.rule, (counts.get(finding.rule) ?? 0) + 1);
          }
        }
        return counts;
      };
      const addedRules = securityRules(linesOf("add"));
      const removedRules = securityRules(linesOf("remove"));
      for (const [rule, count] of addedRules) {
        if (count > (removedRules.get(rule) ?? 0)) {
          dangerousAdditions.push(`${rule} in ${file.newPath}`);
        }
      }
    }
  } catch (error) {
    dangerousAdditions.push(`diff did not re-parse: ${(error as Error).message}`);
  }
  add(
    "no-dangerous-additions",
    dangerousAdditions.length === 0,
    dangerousAdditions.length === 0
      ? "added lines introduce no secret or dangerous-pattern sink"
      : dangerousAdditions.join("; "),
  );

  const failed = checks.filter((check) => !check.passed);
  if (failed.length > 0) {
    return {
      verdict: "vetoed",
      reasons: failed.map((check) => `${check.name}: ${check.detail}`),
      checks,
    };
  }

  if (options.llmReview) {
    const prompt =
      "You are the Reflex reviewer. A verified patch proposal follows. " +
      "Reply with exactly APPROVE, or VETO: followed by one concrete reason. " +
      "Veto only for a real defect: wrong fix, weakened check, secret, or " +
      "behavior change beyond the findings.\n\nFindings:\n" +
      proposal.findings
        .map((f) => `- [${f.severity}] ${f.rule} at ${f.file}:${f.line}: ${f.message}`)
        .join("\n") +
      `\n\nDiff (secret-redacted):\n${redactSecretsInText(proposal.diff).slice(0, 8000)}`;
    let reply: string;
    try {
      reply = await options.llmReview(prompt);
    } catch (error) {
      return {
        verdict: "vetoed",
        reasons: [`LLM review failed closed: ${(error as Error).message}`],
        checks,
      };
    }
    const firstLine = reply.trim().split("\n")[0]?.trim() ?? "";
    if (/^APPROVE\b/i.test(firstLine)) {
      checks.push({ name: "llm-review", passed: true, detail: "reviewer model approved" });
      return { verdict: "approved", reasons: ["deterministic checks passed; LLM review approved"], checks };
    }
    if (/^VETO\b/i.test(firstLine)) {
      checks.push({ name: "llm-review", passed: false, detail: firstLine.slice(0, 200) });
      return { verdict: "vetoed", reasons: [`LLM review: ${firstLine.slice(0, 200)}`], checks };
    }
    checks.push({ name: "llm-review", passed: false, detail: "unparseable reviewer reply" });
    return {
      verdict: "vetoed",
      reasons: ["LLM review reply was neither APPROVE nor VETO; failing closed"],
      checks,
    };
  }

  return { verdict: "approved", reasons: ["deterministic checks passed"], checks };
}

/* ------------------------------------------------------------------ */
/* Proposal conflicts                                                  */
/* ------------------------------------------------------------------ */

export interface ProposalConflict {
  roles: [Category, Category];
  file: string;
  reason: string;
}

/**
 * Overlapping hunks on the same file across verified proposals.
 * Conflicting proposals are never merged blindly: the lower-ranked
 * one is marked conflict and must be re-run after the other lands.
 */
export function detectProposalConflicts(
  proposals: Array<{ role: Category; diff: string }>,
): ProposalConflict[] {
  const ranges = proposals.map((proposal) => {
    const byFile = new Map<string, Array<[number, number]>>();
    try {
      const parsed = parseUnifiedDiff(proposal.diff);
      for (const file of parsed.files) {
        // Changed old-line spans only: shared context lines are not
        // a conflict (small files put whole files in one hunk).
        const spans: Array<[number, number]> = [];
        for (const hunk of file.hunks) {
          let oldLine = hunk.oldStart;
          let spanStart: number | null = null;
          let spanEnd = hunk.oldStart;
          for (const line of hunk.lines) {
            if (line.kind === "remove") {
              if (spanStart === null) spanStart = oldLine;
              spanEnd = oldLine;
              oldLine += 1;
            } else if (line.kind === "add") {
              if (spanStart === null) {
                spanStart = oldLine;
                spanEnd = oldLine;
              }
            } else {
              oldLine += 1;
            }
          }
          if (spanStart !== null) spans.push([spanStart, spanEnd]);
        }
        byFile.set(file.newPath, spans);
      }
    } catch {
      // Unparseable diffs were already rejected by the patch loop.
    }
    return { role: proposal.role, byFile };
  });
  const conflicts: ProposalConflict[] = [];
  for (let i = 0; i < ranges.length; i += 1) {
    for (let j = i + 1; j < ranges.length; j += 1) {
      for (const [file, spans] of ranges[i].byFile) {
        const other = ranges[j].byFile.get(file);
        if (!other) continue;
        const overlaps = spans.some(([aStart, aEnd]) =>
          other.some(([bStart, bEnd]) => aStart <= bEnd && bStart <= aEnd),
        );
        if (overlaps) {
          conflicts.push({
            roles: [ranges[i].role, ranges[j].role],
            file,
            reason:
              `${ranges[i].role} and ${ranges[j].role} proposals overlap on ${file}; ` +
              "never merged blindly, re-run after one lands",
          });
        }
      }
    }
  }
  return conflicts;
}
