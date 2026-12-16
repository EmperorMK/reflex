import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  addedLinesContent,
  analyzeChangedFiles,
  COMMENT_MARKER,
  createWebhookHandler,
  formatComment,
  analyzePullRequest,
} from "./webhook-handler.ts";

const SECRET = "test-webhook-secret";

function signedRequest(payload: unknown, secret: string | null = SECRET): Request {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-github-event": "pull_request",
  };
  if (secret) {
    headers["x-hub-signature-256"] =
      `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  }
  return new Request("http://127.0.0.1:8787/api/reflex-webhook", {
    method: "POST",
    headers,
    body,
  });
}

function prPayload(): unknown {
  return {
    action: "opened",
    pull_request: {
      number: 7,
      title: "Add config loader",
      body: "Loads configuration for the service at startup.",
      changed_files: 1,
      additions: 3,
      deletions: 0,
      draft: false,
    },
    repository: { name: "demo", owner: { login: "octo" }, full_name: "octo/demo" },
  };
}

const PATCH = [
  "@@ -10,3 +10,5 @@ export function load() {",
  " const existing = true;",
  "+const apiKey = \"sk-live-1234567890abcdef\";",
  "+const value = eval(userInput);",
  " return existing;",
].join("\n");

function fakeGithub(existingComments: unknown[] = []) {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const fetchFn = (async (input: any, init: any = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    calls.push({ url, method, body: init.body });
    if (url.includes("/pulls/7/files")) {
      return Response.json([
        { filename: "src/config.ts", status: "modified", additions: 2, deletions: 0, patch: PATCH },
      ]);
    }
    if (url.includes("/issues/7/comments") && method === "GET") {
      return Response.json(existingComments);
    }
    if (url.includes("/issues/comments/") && method === "PATCH") {
      return Response.json({ id: 42 });
    }
    if (url.includes("/issues/7/comments") && method === "POST") {
      return Response.json({ id: 43 }, { status: 201 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { calls, fetchFn };
}

describe("webhook findings bot", () => {
  test("unsigned webhook still gets 401", async () => {
    const handler = createWebhookHandler({ secret: SECRET, token: "t" });
    const response = await handler(signedRequest(prPayload(), null));
    expect(response.status).toBe(401);
    const wrong = await handler(signedRequest(prPayload(), "wrong-secret"));
    expect(wrong.status).toBe(401);
  });

  test("no token means labelled payload-only analysis, no comment", async () => {
    const { calls, fetchFn } = fakeGithub();
    const handler = createWebhookHandler({ secret: SECRET, token: "", fetchFn });
    const response = await handler(signedRequest(prPayload()));
    expect(response.status).toBe(200);
    const body: any = await response.json();
    expect(body.basis).toBe("payload");
    expect(body.commentPosted).toBe(false);
    expect(body.findings).toBeNull();
    expect(calls).toHaveLength(0);
    const comment = formatComment(analyzePullRequest((prPayload() as any).pull_request));
    expect(comment).toContain("Payload-only analysis");
    expect(comment).toContain(COMMENT_MARKER);
  });

  test("with token, comment is built from real findings over changed lines", async () => {
    const { calls, fetchFn } = fakeGithub();
    const handler = createWebhookHandler({ secret: SECRET, token: "tok", fetchFn });
    const response = await handler(signedRequest(prPayload()));
    expect(response.status).toBe(200);
    const body: any = await response.json();
    expect(body.basis).toBe("payload+findings");
    expect(body.commentAction).toBe("created");
    expect(body.findings.filesScanned).toBe(1);
    expect(body.findings.total).toBeGreaterThan(0);
    expect(body.findings.score).toBeLessThan(100);

    const post = calls.find((c) => c.method === "POST")!;
    const comment = JSON.parse(post.body!).body as string;
    expect(comment).toContain(COMMENT_MARKER);
    expect(comment).toContain("Findings score:");
    expect(comment).toContain("| Severity | Count |");
    expect(comment).toContain("src/config.ts:11");
    expect(comment).toContain("Score formula:");
    expect(comment).toContain("never patches from a webhook");
    expect(comment).not.toContain("sk-live-1234567890abcdef");
  });

  test("existing Reflex comment is updated, not duplicated", async () => {
    const { calls, fetchFn } = fakeGithub([
      { id: 42, body: `${COMMENT_MARKER}\n## Reflex PR check (local)\nold` },
      { id: 41, body: "human comment" },
    ]);
    const handler = createWebhookHandler({ secret: SECRET, token: "tok", fetchFn });
    const response = await handler(signedRequest(prPayload()));
    const body: any = await response.json();
    expect(body.commentAction).toBe("updated");
    expect(calls.some((c) => c.method === "PATCH" && c.url.includes("/issues/comments/42"))).toBe(true);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  test("added lines keep real new-file line numbers", () => {
    const content = addedLinesContent(PATCH);
    const lines = content.split("\n");
    expect(lines[10]).toContain("apiKey");
    expect(lines[11]).toContain("eval");
    const result = analyzeChangedFiles([
      { filename: "src/config.ts", status: "modified", patch: PATCH },
    ]);
    expect(result.findings.some((f) => f.line === 11)).toBe(true);
    expect(result.suppressed).toBe(0);
    expect(result.suppressedNote).toContain("No local memory project");
  });

  test("files without patch text are labelled unmeasured, score null", () => {
    const result = analyzeChangedFiles([
      { filename: "src/big.ts", status: "modified", additions: 5000 },
    ]);
    expect(result.filesScanned).toBe(0);
    expect(result.filesWithoutPatch).toBe(1);
    expect(result.score).toBeNull();
  });
});
