/**
 * Reflex Evolve webhook entry point.
 *
 * The one canonical implementation lives in
 * github-app/src/webhook-handler.ts and runs locally (see
 * github-app/src/server.ts). This wrapper only adds the optional
 * Slack/Discord/Telegram notifications on top of the same deterministic
 * analysis. No framework, no hosted service, no invented metrics.
 */

import {
  createWebhookHandler,
  type PrAnalysis,
} from "../../../github-app/src/webhook-handler.ts";
import { notify, parseWebhooks, type NotificationPayload } from "./notifier.ts";

export {
  analyzePullRequest,
  formatComment,
  verifySignature,
  type PrAnalysis,
  type PrFile,
  type ScoreMetric,
} from "../../../github-app/src/webhook-handler.ts";

async function notifyAnalysis(analysis: PrAnalysis, payload: any): Promise<void> {
  const webhooks = parseWebhooks(process.env as Record<string, string>).filter(
    (w) => w.enabled,
  );
  if (webhooks.length === 0) return;

  const pr = payload.pull_request;
  const notification: NotificationPayload = {
    title: `PR #${pr.number}: ${pr.title}`,
    score: analysis.score,
    metrics: analysis.metrics.map((m) => ({
      name: m.name,
      value: m.value,
      status: m.score >= 85 ? "ok" : m.score >= 60 ? "warn" : "fail",
    })),
    recommendations: analysis.recommendations,
    url: pr.html_url,
    project: payload.repository?.full_name,
    branch: pr.head?.ref,
    pr: pr.number,
  };
  await notify(notification, webhooks);
}

export const handleWebhook = createWebhookHandler({ onAnalysis: notifyAnalysis });
export default handleWebhook;
