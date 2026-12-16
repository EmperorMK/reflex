# Reflex PR Webhook (local)

Automated PR reviewability checks that run entirely on your own machine.
There is no hosted Reflex service and no third-party space in the loop.
The server is plain Bun (`Bun.serve`), with no framework and no extra
dependencies.

## What it computes

A deterministic score from real pull request data only:

- PR size (changed files) and line churn (additions and deletions)
- Whether the PR has a substantive description
- With a GitHub token: the real PR file list, for test files touched,
  docs touched, and config or CI files touched

These are reviewability signals, not a full code analysis, and the comment
says so. Same payload in, same score out. No invented metrics.

## Run it locally

From the repo root:

```bash
export REFLEX_GITHUB_WEBHOOK_SECRET="choose-a-long-random-secret"
bun run webhook
```

The server listens on `127.0.0.1:8787` by default. Override with `HOST`
and `PORT` if you need to. It refuses to start without
`REFLEX_GITHUB_WEBHOOK_SECRET`, and unsigned or badly signed requests get
401. There is no fallback secret.

Check it is up:

```bash
curl http://127.0.0.1:8787/health
```

Optional, to post the scorecard as a PR comment and use file-level
signals, set a token that stays in your local environment:

```bash
export REFLEX_GITHUB_TOKEN="your-token"
```

Use a fine-grained token scoped to the repositories you want, with
Contents read, Pull requests read and write, and Metadata read. Without a
token the server still accepts signed events and returns the
payload-only analysis as JSON, it just does not post a comment.

## Point GitHub at your server

GitHub cannot reach `localhost`. If you want real GitHub events, expose
your local server through a tunnel or public URL that you control, then
create a repository webhook (Settings, Webhooks, Add webhook) or a
GitHub App using `manifest.yml`, with:

- **Payload URL**: `https://your-own-url/api/reflex-webhook`
  (the manifest ships `http://localhost:8787/api/reflex-webhook` as a
  placeholder, replace it with your URL)
- **Content type**: `application/json`
- **Secret**: the same value as `REFLEX_GITHUB_WEBHOOK_SECRET`
- **Events**: Pull requests

Your secrets live only in your local environment and in GitHub's webhook
settings. Nothing is sent to a Reflex-hosted endpoint, because there
isn't one.

## Comment format

```markdown
## Reflex PR check (local)

**Score: 82/100**

Payload-only analysis, computed locally from PR size, churn, and
description. Set REFLEX_GITHUB_TOKEN on your local server for file-level
signals. These are reviewability signals, not a full code analysis.

| Signal | Value | Score |
|--------|-------|-------|
| PR size | 4 changed files | 100 |
| Line churn | +120 / -30 | 100 |
| Description | title and body present | 100 |
```

---

_Powered by [Reflex](https://github.com/EmperorMK/reflex), running locally._
