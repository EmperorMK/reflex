import { createHmac, timingSafeEqual } from "node:crypto";
import {
  computeScore,
  summarizeFindings,
  type Finding,
} from "../../skills/reflex-core/scripts/findings.ts";
import { scanText } from "../../skills/reflex-core/scripts/sensing/scan.ts";
import { MemoryStore } from "../../skills/reflex-core/scripts/memory/store.ts";

/**
 * Reflex GitHub Webhook Handler (local-first)
 *
 * Plain Request/Response handler with no framework dependency. It runs on
 * your own machine via github-app/src/server.ts (Bun.serve). Nothing here
 * talks to a hosted Reflex service: the only outbound call is to the GitHub
 * API, and only when you set REFLEX_GITHUB_TOKEN yourself.
 *
 * Security: REFLEX_GITHUB_WEBHOOK_SECRET is required. Without it every POST
 * is rejected, and unsigned or badly signed requests get 401. There is no
 * fallback secret.
 *
 * Honesty: with a token configured, the Phase 1 sensing engine runs
 * over the PR's changed lines (the patch text from the GitHub API)
 * and the comment reports real findings with the documented score
 * formula. Without a token it falls back to payload-only
 * reviewability signals, labelled as such. No invented metrics, no
 * patching from the webhook: comment only, propose-only.
 */

export interface PrFile {
  filename: string;
  status?: string;
  additions?: number;
  deletions?: number;
  changes?: number;
  /** Unified diff for this file, when the GitHub API returns it. */
  patch?: string;
  raw_url?: string;
  contents_url?: string;
}

export interface PrFindings {
  basis: "changed-lines";
  filesScanned: number;
  filesWithoutPatch: number;
  findings: Finding[];
  suppressed: number;
  /** Suppressed count by source: file, explicit, auto. */
  suppressedBySource: Record<string, number>;
  suppressedNote: string;
  /** Score over active findings, null when nothing was scanned. */
  score: number | null;
  summary: ReturnType<typeof summarizeFindings>;
}

export interface ScoreMetric {
  name: string;
  value: string;
  score: number;
}

export interface PrAnalysis {
  basis: "payload" | "payload+files" | "payload+findings";
  findings?: PrFindings;
  score: number;
  metrics: ScoreMetric[];
  recommendations: string[];
  pullRequest: {
    number: number;
    title: string;
    changedFiles: number;
    additions: number;
    deletions: number;
  };
  files?: {
    total: number;
    testFiles: number;
    sourceFiles: number;
    docsFiles: number;
    configFiles: number;
  };
}

export interface WebhookHandlerOptions {
  /** Called after a successful PR analysis, for example to notify chat. */
  onAnalysis?: (analysis: PrAnalysis, payload: any) => Promise<void> | void;
  /** Webhook secret; defaults to REFLEX_GITHUB_WEBHOOK_SECRET. */
  secret?: string;
  /** GitHub token; defaults to REFLEX_GITHUB_TOKEN. */
  token?: string;
  /** Injected fetch for tests; defaults to global fetch. */
  fetchFn?: typeof fetch;
  /**
   * Local project whose outcome memory supplies suppressions.
   * Defaults to REFLEX_MEMORY_PROJECT. Read-only; PR outcomes are
   * never recorded into it.
   */
  memoryProject?: string;
}

export const COMMENT_MARKER = "<!-- reflex-pr-check -->";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function verifySignature(
  payload: string,
  signature: string | null,
  secret: string,
): boolean {
  if (!secret || !signature?.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", secret).update(payload).digest("hex");
  const given = signature.slice("sha256=".length);
  const expectedBuf = Buffer.from(expected, "utf8");
  const givenBuf = Buffer.from(given, "utf8");
  if (expectedBuf.length !== givenBuf.length) return false;
  return timingSafeEqual(expectedBuf, givenBuf);
}

function clampScore(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)));
}

const TEST_FILE = /(^|\/)(tests?|__tests__|spec)(\/|$)|\.(test|spec)\.[a-z]+$/i;
const DOCS_FILE = /(^|\/)(docs?\/|readme|changelog|contributing)|\.mdx?$/i;
const CONFIG_FILE =
  /(^|\/)(\.github\/|package\.json|bun\.lock|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|tsconfig[^/]*\.json|dockerfile|docker-compose[^/]*|\.env\.example)/i;
const SOURCE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|php|c|cpp|h|cs|swift|kt)$/i;

/**
 * Deterministic analysis from real PR data only. Same input, same output.
 * Scores describe reviewability signals (size, churn, description, test
 * presence), not code quality claims we cannot measure from a payload.
 */
export function analyzePullRequest(pr: any, files?: PrFile[]): PrAnalysis {
  const changedFiles = Number(pr?.changed_files ?? files?.length ?? 0);
  const additions = Number(pr?.additions ?? 0);
  const deletions = Number(pr?.deletions ?? 0);
  const churn = additions + deletions;
  const title = String(pr?.title ?? "");
  const body = String(pr?.body ?? "");

  const metrics: ScoreMetric[] = [];
  const recommendations: string[] = [];

  // PR size: smaller PRs are easier to review.
  const sizeScore = clampScore(100 - Math.max(0, changedFiles - 5) * 2);
  metrics.push({
    name: "PR size",
    value: `${changedFiles} changed file${changedFiles === 1 ? "" : "s"}`,
    score: Math.max(20, sizeScore),
  });
  if (changedFiles > 20) {
    recommendations.push(
      `This PR touches ${changedFiles} files. Consider splitting it into smaller, reviewable pieces.`,
    );
  }

  // Churn: total lines added plus deleted.
  const churnScore = clampScore(100 - Math.max(0, churn - 200) / 20);
  metrics.push({
    name: "Line churn",
    value: `+${additions} / -${deletions}`,
    score: Math.max(20, churnScore),
  });
  if (churn > 1000) {
    recommendations.push(
      `Line churn is ${churn} lines. Large diffs hide bugs, consider a smaller change or a stacked PR.`,
    );
  }

  // Description: a real title and body help reviewers.
  const hasBody = body.trim().length >= 20;
  const descScore = title.trim().length >= 10 ? (hasBody ? 100 : 60) : hasBody ? 50 : 20;
  metrics.push({
    name: "Description",
    value: hasBody ? "title and body present" : "no substantive body",
    score: descScore,
  });
  if (!hasBody) {
    recommendations.push("Add a PR description explaining what changed and why.");
  }

  let fileSummary: PrAnalysis["files"];
  if (files) {
    const testFiles = files.filter((f) => TEST_FILE.test(f.filename)).length;
    const docsFiles = files.filter((f) => DOCS_FILE.test(f.filename)).length;
    const configFiles = files.filter((f) => CONFIG_FILE.test(f.filename)).length;
    const sourceFiles = files.filter(
      (f) => SOURCE_FILE.test(f.filename) && !TEST_FILE.test(f.filename),
    ).length;
    fileSummary = { total: files.length, testFiles, sourceFiles, docsFiles, configFiles };

    if (sourceFiles > 0) {
      const ratio = testFiles / sourceFiles;
      metrics.push({
        name: "Test files touched",
        value: `${testFiles} test file${testFiles === 1 ? "" : "s"} for ${sourceFiles} source file${sourceFiles === 1 ? "" : "s"}`,
        score: clampScore(ratio >= 0.5 ? 100 : ratio > 0 ? 40 + ratio * 120 : 10),
      });
      if (testFiles === 0) {
        recommendations.push(
          `${sourceFiles} source file${sourceFiles === 1 ? "" : "s"} changed with no test files touched. Add or update tests.`,
        );
      }
    }
    metrics.push({
      name: "Docs touched",
      value: docsFiles > 0 ? `${docsFiles} docs file${docsFiles === 1 ? "" : "s"}` : "none",
      score: docsFiles > 0 ? 100 : 50,
    });
    if (configFiles > 0) {
      metrics.push({
        name: "Config or CI touched",
        value: `${configFiles} file${configFiles === 1 ? "" : "s"}, review carefully`,
        score: 60,
      });
      recommendations.push(
        "Config, lockfile, or CI files changed. Review those diffs line by line.",
      );
    }
  }

  const score = clampScore(
    metrics.reduce((sum, m) => sum + m.score, 0) / Math.max(1, metrics.length),
  );

  return {
    basis: files ? "payload+files" : "payload",
    score,
    metrics,
    recommendations,
    pullRequest: { number: Number(pr?.number ?? 0), title, changedFiles, additions, deletions },
    ...(fileSummary ? { files: fileSummary } : {}),
  };
}

export function formatComment(analysis: PrAnalysis): string {
  const lines: string[] = [];
  lines.push(COMMENT_MARKER);
  lines.push("## Reflex PR check (local)");
  if (analysis.findings) {
    const result = analysis.findings;
    lines.push("");
    lines.push(
      result.score === null
        ? "**Findings score: unmeasured** (no changed-line patches were available to scan)"
        : `**Findings score: ${result.score}/100** over ${result.filesScanned} scanned file(s)`,
    );
    lines.push("");
    lines.push(
      "Score formula: max(0, 100 - deductions), weights critical 25, high 10, " +
        "medium 4, low 1, per-category cap 40, measured categories only " +
        "(security and reliability line detectors over changed lines; type " +
        "errors and dependency risk need a checkout and are unmeasured here).",
    );
    lines.push("");
    lines.push("| Severity | Count |");
    lines.push("|----------|-------|");
    for (const severity of ["critical", "high", "medium", "low"] as const) {
      lines.push(`| ${severity} | ${result.summary.bySeverity[severity]} |`);
    }
    lines.push("");
    lines.push(result.suppressedNote);
    if (result.filesWithoutPatch > 0) {
      lines.push(
        `${result.filesWithoutPatch} changed file(s) had no patch text and were not scanned.`,
      );
    }
    const top = [...result.findings]
      .sort(
        (a, b) =>
          ({ critical: 0, high: 1, medium: 2, low: 3, info: 4 })[a.severity] -
          ({ critical: 0, high: 1, medium: 2, low: 3, info: 4 })[b.severity],
      )
      .slice(0, 10);
    if (top.length > 0) {
      lines.push("");
      lines.push("### Top findings");
      lines.push("");
      for (const finding of top) {
        lines.push(
          `- [${finding.severity}] \`${finding.rule}\` ${finding.file}:${finding.line}: ${finding.message}`,
        );
      }
    } else if (result.filesScanned > 0) {
      lines.push("");
      lines.push("No findings in the changed lines.");
    }
    lines.push("");
    lines.push("---");
    lines.push(
      "_Analyzed locally by [Reflex](https://github.com/EmperorMK/reflex). Comment only: Reflex never patches from a webhook._",
    );
    return lines.join("\n");
  }
  lines.push("");
  lines.push(`**Score: ${analysis.score}/100**`);
  lines.push("");
  lines.push(
    analysis.basis === "payload+files"
      ? "Computed locally from the PR payload and the real PR file list. These are reviewability signals, not a full code analysis."
      : "Payload-only analysis, computed locally from PR size, churn, and description. Set REFLEX_GITHUB_TOKEN on your local server for findings over the changed lines. These are reviewability signals, not a full code analysis.",
  );
  lines.push("");
  lines.push("| Signal | Value | Score |");
  lines.push("|--------|-------|-------|");
  for (const metric of analysis.metrics) {
    lines.push(`| ${metric.name} | ${metric.value} | ${metric.score} |`);
  }
  if (analysis.recommendations.length > 0) {
    lines.push("");
    lines.push("### Recommendations");
    lines.push("");
    analysis.recommendations.forEach((r, i) => lines.push(`${i + 1}. ${r}`));
  }
  lines.push("");
  lines.push("---");
  lines.push(
    "_Analyzed locally by [Reflex](https://github.com/EmperorMK/reflex) running on the maintainer's own machine._",
  );
  return lines.join("\n");
}


const MAX_PATCH_FILES = 100;
const MAX_PATCH_CHARS = 200_000;

/**
 * Reconstruct the added lines of a unified diff at their real
 * new-file line numbers, blank elsewhere, so the sensing engine
 * reports true file:line locations.
 */
export function addedLinesContent(patch: string): string {
  const lines: string[] = [];
  let newLine = 0;
  for (const raw of patch.split("\n")) {
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (newLine === 0) continue;
    if (raw.startsWith("+") && !raw.startsWith("+++")) {
      lines[newLine - 1] = raw.slice(1);
      newLine += 1;
    } else if (raw.startsWith("-") && !raw.startsWith("---")) {
      // Deleted line: new-file numbering does not advance.
    } else if (raw.startsWith("\\")) {
      // "\\ No newline at end of file"
    } else {
      newLine += 1;
    }
  }
  for (let i = 0; i < lines.length; i += 1) lines[i] ??= "";
  return lines.join("\n");
}

/**
 * Run the Phase 1 sensing engine over the changed lines of PR
 * files. Only line-based detectors apply to a diff; type errors,
 * dependency risk, and test signals need a checkout and stay
 * unmeasured here.
 */
export function analyzeChangedFiles(
  files: PrFile[],
  memoryProject?: string,
): PrFindings {
  const findings: Finding[] = [];
  let filesScanned = 0;
  let filesWithoutPatch = 0;
  for (const file of files.slice(0, MAX_PATCH_FILES)) {
    if (file.status === "removed") continue;
    if (!file.patch) {
      filesWithoutPatch += 1;
      continue;
    }
    const patch = file.patch.slice(0, MAX_PATCH_CHARS);
    findings.push(...scanText(file.filename, addedLinesContent(patch)));
    filesScanned += 1;
  }
  let active = findings;
  let suppressed = 0;
  let suppressedBySource: Record<string, number> = {};
  let suppressedNote =
    "No local memory project configured (REFLEX_MEMORY_PROJECT), so no suppressions applied.";
  if (memoryProject) {
    try {
      const store = MemoryStore.open(memoryProject, { readOnly: true, ingest: false });
      const partition = store.partition(findings);
      active = partition.active;
      suppressed = partition.suppressed.length;
      for (const entry of partition.suppressed) {
        suppressedBySource[entry.suppression.source] =
          (suppressedBySource[entry.suppression.source] ?? 0) + 1;
      }
      const bySource = Object.entries(suppressedBySource)
        .sort()
        .map(([source, count]) => `${count} ${source}`)
        .join(", ");
      suppressedNote =
        (suppressed > 0
          ? `${suppressed} finding(s) suppressed by local outcome memory (${bySource}) and excluded from the score.`
          : "Local outcome memory configured; no findings suppressed.") +
        (store.suppressionFileErrors.length > 0
          ? ` ${store.suppressionFileErrors.length} suppressions.md parse error(s); those entries were not applied.`
          : "");
    } catch {
      suppressedNote = "Local outcome memory could not be read; no suppressions applied.";
    }
  }
  return {
    basis: "changed-lines",
    filesScanned,
    filesWithoutPatch,
    findings: active,
    suppressed,
    suppressedBySource,
    suppressedNote,
    score: filesScanned > 0 ? computeScore(active, ["security", "reliability"]) : null,
    summary: summarizeFindings(active),
  };
}

async function fetchPrFiles(
  owner: string,
  repo: string,
  prNumber: number,
  token: string,
  fetchFn: typeof fetch = fetch,
): Promise<PrFile[] | undefined> {
  try {
    const response = await fetchFn(
      `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=100`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "Reflex-Local-Webhook",
        },
      },
    );
    if (!response.ok) return undefined;
    const data = await response.json();
    return Array.isArray(data) ? data : undefined;
  } catch {
    return undefined;
  }
}

function githubHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "Reflex-Local-Webhook",
    "Content-Type": "application/json",
  };
}

/**
 * Post the Reflex comment, updating the previous one (found by its
 * marker) instead of spamming a new comment per push.
 */
async function upsertPrComment(
  owner: string,
  repo: string,
  prNumber: number,
  comment: string,
  token: string,
  fetchFn: typeof fetch = fetch,
): Promise<"created" | "updated" | "failed"> {
  const base = `https://api.github.com/repos/${owner}/${repo}`;
  try {
    const list = await fetchFn(
      `${base}/issues/${prNumber}/comments?per_page=100`,
      { headers: githubHeaders(token) },
    );
    if (list.ok) {
      const comments = await list.json();
      const existing = Array.isArray(comments)
        ? comments.find(
            (entry: any) =>
              typeof entry?.body === "string" && entry.body.includes(COMMENT_MARKER),
          )
        : undefined;
      if (existing?.id) {
        const updated = await fetchFn(`${base}/issues/comments/${existing.id}`, {
          method: "PATCH",
          headers: githubHeaders(token),
          body: JSON.stringify({ body: comment }),
        });
        return updated.ok ? "updated" : "failed";
      }
    }
    const created = await fetchFn(`${base}/issues/${prNumber}/comments`, {
      method: "POST",
      headers: githubHeaders(token),
      body: JSON.stringify({ body: comment }),
    });
    return created.ok ? "created" : "failed";
  } catch {
    return "failed";
  }
}

export function createWebhookHandler(options: WebhookHandlerOptions = {}) {
  return async function handleWebhook(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return json({ error: "Method not allowed" }, 405);
    }

    const secret = options.secret ?? process.env.REFLEX_GITHUB_WEBHOOK_SECRET;
    if (!secret) {
      console.error(
        "REFLEX_GITHUB_WEBHOOK_SECRET is not set. Refusing webhook POSTs (fail closed).",
      );
      return json(
        { error: "Webhook secret not configured on this local server" },
        500,
      );
    }

    const payloadText = await request.text();
    const signature = request.headers.get("x-hub-signature-256");
    if (!verifySignature(payloadText, signature, secret)) {
      return json({ error: "Invalid signature" }, 401);
    }

    let payload: any;
    try {
      payload = JSON.parse(payloadText);
    } catch {
      return json({ error: "Invalid JSON" }, 400);
    }

    const event = request.headers.get("x-github-event") || "";

    if (event === "ping") {
      return json({ status: "ok", event: "ping" });
    }

    if (event !== "pull_request") {
      return json({ status: "ignored", event });
    }

    const action = payload.action;
    if (!["opened", "synchronize", "reopened"].includes(action)) {
      return json({ status: "ignored", reason: `action: ${action}` });
    }

    const pr = payload.pull_request;
    const repo = payload.repository;
    if (!pr || !repo) {
      return json({ error: "Missing pull_request or repository in payload" }, 400);
    }
    if (pr.draft) {
      return json({ status: "ignored", reason: "draft PR" });
    }

    const token =
      options.token ??
      process.env.REFLEX_GITHUB_TOKEN ??
      process.env.REFLEX_GITHUB_APP_TOKEN ??
      "";
    const fetchFn = options.fetchFn ?? fetch;
    const memoryProject = options.memoryProject ?? process.env.REFLEX_MEMORY_PROJECT;
    const owner = repo.owner?.login || String(repo.full_name || "").split("/")[0];
    const repoName = repo.name || String(repo.full_name || "").split("/")[1];

    let files: PrFile[] | undefined;
    if (token && owner && repoName) {
      files = await fetchPrFiles(owner, repoName, pr.number, token, fetchFn);
    }

    const analysis = analyzePullRequest(pr, files);
    if (files) {
      analysis.findings = analyzeChangedFiles(files, memoryProject);
      analysis.basis = "payload+findings";
    }

    let commentAction: "created" | "updated" | "failed" | "none" = "none";
    if (token && owner && repoName) {
      commentAction = await upsertPrComment(
        owner,
        repoName,
        pr.number,
        formatComment(analysis),
        token,
        fetchFn,
      );
    }
    const commentPosted = commentAction === "created" || commentAction === "updated";

    if (options.onAnalysis) {
      try {
        await options.onAnalysis(analysis, payload);
      } catch (error) {
        console.error("onAnalysis hook failed:", error);
      }
    }

    return json({
      status: "success",
      pr: pr.number,
      score: analysis.score,
      basis: analysis.basis,
      commentPosted,
      commentAction,
      findings: analysis.findings
        ? {
            score: analysis.findings.score,
            total: analysis.findings.summary.total,
            suppressed: analysis.findings.suppressed,
            filesScanned: analysis.findings.filesScanned,
          }
        : null,
      analysis,
    });
  };
}

export const handleWebhook = createWebhookHandler();
export default handleWebhook;
