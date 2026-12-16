/**
 * Patch prompt construction. Findings and file excerpts are bounded
 * and secret-redacted before any prompt is built: the model never
 * receives a whole-repo dump or a raw secret value. When excerpts
 * are requested (swarm specialists), only windows around the
 * targeted finding lines are included, line-numbered so diff hunk
 * headers can cite real line numbers.
 */
import { existsSync, readFileSync } from "node:fs";
import { redactSecretsInText, type Finding } from "../findings.ts";
import { resolveInside } from "../safety.ts";

export interface PromptOptions {
  /** Specialist role template prepended to the standard instructions. */
  roleTemplate?: string;
  /** Total character budget for file excerpts. */
  contextBudgetChars?: number;
  /** Excerpt windows around finding lines instead of whole files. */
  excerptAroundFindings?: boolean;
}

const EXCERPT_RADIUS = 15;

function excerptForFile(content: string, findings: Finding[], rel: string): string {
  const lines = content.split("\n");
  const windows: Array<[number, number]> = [];
  for (const finding of findings.filter((f) => f.file === rel)) {
    const start = Math.max(1, finding.line - EXCERPT_RADIUS);
    const end = Math.min(lines.length, finding.line + EXCERPT_RADIUS);
    const last = windows[windows.length - 1];
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else windows.push([start, end]);
  }
  if (windows.length === 0) windows.push([1, Math.min(lines.length, 60)]);
  return windows
    .map(([start, end]) =>
      lines
        .slice(start - 1, end)
        .map((line, index) => `${start + index}: ${line}`)
        .join("\n"),
    )
    .join("\n...\n");
}

export function buildPrompt(
  goal: string,
  constraints: string[],
  findings: Finding[],
  root: string,
  targetFiles: string[],
  options: PromptOptions = {},
): string {
  const sections: string[] = [];
  let budget = options.contextBudgetChars ?? 24_000;
  for (const rel of targetFiles) {
    const abs = resolveInside(root, rel);
    if (!existsSync(abs)) continue;
    const raw = readFileSync(abs, "utf-8");
    const body = options.excerptAroundFindings
      ? excerptForFile(raw, findings, rel)
      : raw.slice(0, Math.min(8000, budget));
    const content = redactSecretsInText(body).slice(0, Math.max(0, budget));
    budget -= content.length;
    sections.push(`--- FILE: ${rel} ---\n${content}`);
    if (budget <= 0) break;
  }
  const findingLines = findings.map(
    (f) => `- [${f.severity}] ${f.rule} at ${f.file}:${f.line}: ${f.message}${f.fixHint ? ` Fix hint: ${f.fixHint}` : ""}`,
  );
  return `${options.roleTemplate ? `${options.roleTemplate}\n\n` : ""}You are a code fixer working inside an isolated worktree. Fix the findings below with the smallest correct change.

Goal: ${goal}
Constraints:
${constraints.map((c) => `- ${c}`).join("\n") || "- Smallest change that resolves each finding"}

Findings:
${findingLines.join("\n")}

Target files (${options.excerptAroundFindings ? "line-numbered excerpts around the findings; hunk headers must use these line numbers and context lines must not include the line numbers" : "current contents"}):
${sections.join("\n\n")}

Output ONLY a unified diff (--- a/path, +++ b/path, @@ hunks with exact context lines).
Rules:
- Only touch these files: ${targetFiles.join(", ")}
- Context lines must match the file contents exactly.
- No whole-file replacement, no JSON, no explanation, no code fences with prose.
- Never introduce shell command strings, eval, or hardcoded secrets.`;
}
