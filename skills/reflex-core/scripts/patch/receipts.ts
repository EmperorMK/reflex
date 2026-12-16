/**
 * Patch receipt human summary (markdown). Receipts and stored diffs
 * are secret-redacted by the loop before writing.
 */
import type { PatchReceipt } from "./types.ts";

export function formatReceiptSummary(receipt: PatchReceipt): string {
  const lines: string[] = [
    `# Reflex patch receipt ${receipt.id}`,
    "",
    `- Decision: **${receipt.decision}**`,
    `- Project: ${receipt.project}`,
    `- Isolation: ${receipt.isolation}${receipt.branch ? ` (branch ${receipt.branch})` : ""}${receipt.worktreeKept && receipt.worktreePath ? `, kept at ${receipt.worktreePath}` : ""}`,
    `- Provider/source: ${receipt.provider}`,
    `- Created: ${receipt.createdAt}`,
    `- Finished: ${receipt.finishedAt}`,
    "",
    "## Findings targeted",
    ...receipt.findingsTargeted.map(
      (f) => `- [${f.severity}] ${f.rule} at ${f.file}:${f.line}: ${f.message}`,
    ),
    "",
    "## Baseline",
    `- Score: ${receipt.baseline.score ?? "not measured"}, findings: ${receipt.baseline.findings}`,
    ...receipt.baseline.verification.map(
      (r) => `- ${r.metric}: status ${r.status}${r.failures !== null ? `, failures ${r.failures}` : ""}${r.timedOut ? ", timed out" : ""}`,
    ),
    "",
    "## Attempts",
  ];
  for (const attempt of receipt.attempts) {
    lines.push(
      `- Attempt ${attempt.attempt} (${attempt.source}): ${attempt.outcome}` +
        (attempt.filesTouched.length > 0 ? `, files ${attempt.filesTouched.join(", ")}` : "") +
        `, targeted resolved ${attempt.targetedResolved}, new critical/high ${attempt.newCriticalHigh}`,
    );
    for (const reason of attempt.reasons) lines.push(`  - ${reason}`);
    if (attempt.review) {
      lines.push(`  - review: ${attempt.review.verdict}`);
      for (const check of attempt.review.checks) {
        lines.push(`    - ${check.passed ? "pass" : "FAIL"} ${check.name}: ${check.detail}`);
      }
    }
    for (const run of attempt.verification) {
      lines.push(`  - verify ${run.metric}: status ${run.status}${run.failures !== null ? `, failures ${run.failures}` : ""}`);
    }
  }
  lines.push("", "## Decision reasons");
  for (const reason of receipt.decisionReasons) lines.push(`- ${reason}`);
  if (receipt.diff.trim() !== "") {
    lines.push("", "## Diff (secret-redacted)", "", "```diff", receipt.diff, "```");
  }
  lines.push("");
  return lines.join("\n");
}
