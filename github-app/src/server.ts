#!/usr/bin/env bun
/**
 * Reflex local webhook server.
 *
 * Runs entirely on your machine with Bun.serve. No hosted Reflex service,
 * no framework, no extra dependencies.
 *
 *   REFLEX_GITHUB_WEBHOOK_SECRET=<your secret> bun run webhook
 *
 * Optional:
 *   HOST=127.0.0.1 PORT=8787        bind address (default 127.0.0.1:8787)
 *   REFLEX_GITHUB_TOKEN=<token>     enables PR file list and PR comments
 *
 * GitHub can only reach this server if you expose it yourself, for example
 * with a tunnel you control. Secrets stay in your local environment.
 */

import { handleWebhook } from "./webhook-handler.ts";

const secret = process.env.REFLEX_GITHUB_WEBHOOK_SECRET;
if (!secret) {
  console.error(
    "REFLEX_GITHUB_WEBHOOK_SECRET is not set. Refusing to start (fail closed).",
  );
  console.error(
    "Set it to the same secret you configure on the GitHub webhook, then run: bun run webhook",
  );
  process.exit(1);
}

const host = process.env.HOST || "127.0.0.1";
const port = parseInt(process.env.PORT || "8787", 10);

const server = Bun.serve({
  hostname: host,
  port,
  async fetch(request) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        status: "ok",
        service: "reflex-local-webhook",
        githubTokenConfigured: !!(
          process.env.REFLEX_GITHUB_TOKEN || process.env.REFLEX_GITHUB_APP_TOKEN
        ),
      });
    }

    if (url.pathname === "/api/reflex-webhook") {
      return handleWebhook(request);
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },
});

console.log(`Reflex local webhook listening on http://${server.hostname}:${server.port}`);
console.log(`Health:  GET  http://${server.hostname}:${server.port}/health`);
console.log(`Webhook: POST http://${server.hostname}:${server.port}/api/reflex-webhook`);
if (!process.env.REFLEX_GITHUB_TOKEN && !process.env.REFLEX_GITHUB_APP_TOKEN) {
  console.log(
    "No REFLEX_GITHUB_TOKEN set: signed events get a payload-only analysis as JSON, no PR comment is posted.",
  );
}
