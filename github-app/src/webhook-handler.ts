import { createHmac, timingSafeEqual } from "node:crypto";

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
 * Honesty: the scorecard is computed deterministically from real pull
 * request payload data (changed files, additions, deletions, title, body)
 * and, when a token is set, the real PR file list from the GitHub API.
 * No invented metrics.
 */

export interface PrFile {
  filename: string;
  status?: string;
  additions?: number;
  deletions?: number;
  changes?: number;
}

export interface ScoreMetric {
  name: string;
  value: string;
  score: number;
}

export interface PrAnalysis {
  basis: "payload" | "payload+files";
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
}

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
  lines.push("## Reflex PR check (local)");
  lines.push("");
  lines.push(`**Score: ${analysis.score}/100**`);
  lines.push("");
  lines.push(
    analysis.basis === "payload+files"
      ? "Computed locally from the PR payload and the real PR file list. These are reviewability signals, not a full code analysis."
      : "Payload-only analysis, computed locally from PR size, churn, and description. Set REFLEX_GITHUB_TOKEN on your local server for file-level signals. These are reviewability signals, not a full code analysis.",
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

async function fetchPrFiles(
  owner: string,
  repo: string,
  prNumber: number,
  token: string,
): Promise<PrFile[] | undefined> {
  try {
    const response = await fetch(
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

async function postPrComment(
  owner: string,
  repo: string,
  prNumber: number,
  comment: string,
  token: string,
): Promise<boolean> {
  try {
    const response = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/issues/${prNumber}/comments`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "Reflex-Local-Webhook",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ body: comment }),
      },
    );
    return response.ok;
  } catch {
    return false;
  }
}

export function createWebhookHandler(options: WebhookHandlerOptions = {}) {
  return async function handleWebhook(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return json({ error: "Method not allowed" }, 405);
    }

    const secret = process.env.REFLEX_GITHUB_WEBHOOK_SECRET;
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
      process.env.REFLEX_GITHUB_TOKEN || process.env.REFLEX_GITHUB_APP_TOKEN || "";
    const owner = repo.owner?.login || String(repo.full_name || "").split("/")[0];
    const repoName = repo.name || String(repo.full_name || "").split("/")[1];

    let files: PrFile[] | undefined;
    if (token && owner && repoName) {
      files = await fetchPrFiles(owner, repoName, pr.number, token);
    }

    const analysis = analyzePullRequest(pr, files);

    let commentPosted = false;
    if (token && owner && repoName) {
      commentPosted = await postPrComment(
        owner,
        repoName,
        pr.number,
        formatComment(analysis),
        token,
      );
    }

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
      analysis,
    });
  };
}

export const handleWebhook = createWebhookHandler();
export default handleWebhook;
