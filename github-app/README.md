# Reflex PR Webhook (local)

Automated PR checks that run entirely on your own machine.
There is no hosted Reflex service and no third-party space in the loop.
The server is plain Bun (`Bun.serve`), with no framework and no extra
dependencies.

## What it computes

With a GitHub token configured, the Phase 1 sensing engine runs over
the PR's changed lines (the patch text from the GitHub API, at real
new-file line numbers) and the comment reports real findings:
severity table, top findings with file:line, suppressed count, and
the score with its formula. Line detectors only; type errors and
dependency risk need a checkout and are labelled unmeasured.

Without a token, it falls back to deterministic payload-only
reviewability signals (PR size, churn, description), labelled as
such in the comment. Same payload in, same output. No invented
metrics, and the webhook only comments: it never patches or applies.

The comment carries an embedded marker, so each new push updates
the previous Reflex comment instead of posting another one.

Set `REFLEX_MEMORY_PROJECT` to a local checkout to apply that
project's outcome-memory suppressions read-only; PR outcomes are
never recorded into it.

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

Optional, to fetch changed files, run findings over them, and post
or update the PR comment, set a token that stays in your local
environment:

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

With a token (findings over changed lines):

```markdown
## Reflex PR check (local)

**Findings score: 61/100** over 3 scanned file(s)

Score formula: max(0, 100 - deductions), weights critical 25,
high 10, medium 4, low 1, per-category cap 40, measured
categories only...

| Severity | Count |
|----------|-------|
| critical | 1 |
| high | 1 |
| medium | 0 |
| low | 0 |

### Top findings

- [critical] `hardcoded-secret` src/config.ts:11: ...
```

Without a token the comment is the payload-only reviewability
scorecard and says so.

---

_Analyzed locally by [Reflex](https://github.com/EmperorMK/reflex).
Comment only: Reflex never patches from a webhook._
