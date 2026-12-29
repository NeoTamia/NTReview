# Queue & Errors

## Durable Webhook Queue

After signature verification and filtering, the webhook records the delivery in SQLite before responding `202 accepted`. The `X-GitHub-Delivery` header is required for these events. A redelivery of the same identifier receives `202 duplicate`.

A single worker holds the SQLite lock `queue.db.worker` and processes jobs in availability order. On shutdown, it finishes the current job. After an incident, `running` jobs resume at startup within five attempts. Network errors, rate limits, and HTTP 5xx trigger random exponential backoff. The worker also respects GitHub-indicated delays. Permanent failures go to `dead`. The queue retains the error category and optional HTTP code in `last_error`, and the last failed attempt detail in `last_error_detail`.

Publishing requires `NTREVIEW_PUBLISH=1` at reception **and** processing, and, if `NTREVIEW_PUBLISH_REPOS` is set, that the repository appears in it at both moments. Removing a repository from the list also stops publishing for already-queued jobs.

Before the GitHub call, the job enters `publishing`. An explicit GitHub refusal exits it, as nothing was published. If the outcome remains uncertain, the worker blocks any other publication of the same revision. Check GitHub comments before manually processing these jobs. The dashboard's **Queue** view flags them.

Without a dashboard, open the queue database read-only and run:

```sql
SELECT id, delivery_id, status, attempts, last_error, last_error_detail, publication_key
FROM jobs WHERE status IN ('dead', 'publishing', 'quota_wait', 'cancelled');
```

The database uses the classic SQLite journal (`DELETE`) instead of WAL, like `usage.db`, so the dashboard can read it without write access to the cache.

## Error Categories

`last_error` keeps a short category, optionally followed by the HTTP code (`http_5xx:502`). Only `network`, `http_429`, `http_5xx`, `vibe_acp`, `timeout`, and `rate_limit` trigger an automatic retry. Other categories are permanent.

| Group | Categories |
| --- | --- |
| **GitHub & network** | `network`, `http_429`, `http_5xx`, `http_4xx`, `github_auth`, `github_not_found`, `rate_limit`, `timeout` |
| **Vibe** | `vibe_acp` (lost connection), `acp_protocol` (JSON-RPC error), `terminal` (auth refused or unexpected model), `quota_exhausted` (permanent local quota) |
| **Review** | `diff_too_large`, `session_timeout`, `review_deadline`, `invalid_submission`, `missing_submission`, `invalid_verdict`, `model_stopped`, `repo_config` |
| **Environment** | `git` (failed command or missing object), `filesystem` (file error), `parse_error` (unreadable JSON) |
| **Fallback** | `review_failed` (failed review without identified cause), `unknown` (unidentified error) |

`last_error_detail` describes the last failed attempt in JSON: error name, message truncated to 500 characters, `errorCode` or exit code, HTTP status, and optional cause. It never contains a stack trace.

Before recording and at each read, NTReview masks GitHub tokens (`ghs_`, `ghp_`, `github_pat_`…), `Authorization` headers, credentials in URLs, private keys, sensitive `key=value` pairs, and long opaque strings (except Git SHAs and UUIDs). Home directories become `~`. This masking is a last-resort protection: the message may cite a path or filename from the PR.

The detail disappears as soon as `last_error` no longer describes a failure: job done, cancelled, paused by quota or plan guard, or manually relaunched. A `done` job keeps only the category of its last failed attempt.

The worker writes the same information to its log on a single line at failure time, e.g. `job 12: dead (invalid_submission) - ReviewFailedError [code=invalid_submission]: No valid finding submitted`.

## Dashboard Queue Administration

The **Queue** view (`#/file`) lists at most 200 jobs, most recent first, with repository, PR, status, attempts, manual retries, dates, and error category.

- **Cancel** applies to pending, deferred, or running jobs. The worker interrupts the current Vibe session and refuses to transition the job to `publishing`.
- **Retry** applies to failed (`dead`) or cancelled jobs. Attempts restart from zero, within ten retries per job. The publication mode captured at reception is preserved.
- A job in `publishing` or that has started publishing is never cancelled or retried. Check GitHub first. Sole exception: a job whose publication was refused by GitHub (`publication_refused:…`) can be retried, as nothing was published.

The dashboard never writes `queue.db`. It deposits each request in `queue-admin.db`, in its own data directory. The webhook, sole owner of the queue, applies the request within about a second and reports the result: applied, refused, or expired. An unprocessed request expires after 10 minutes.

Writes require a CSRF token, an `Origin` header matching the dashboard address, **and** an administrator.

- **Local** (`NTREVIEW_DASHBOARD_ADMIN=local`, default): direct loopback connection, or Nook `.localhost` HTTPS route when every `X-Forwarded-For` hop is loopback. LAN and Tailscale routes are never considered local.
- **Dedicated secret**: `NTREVIEW_DASHBOARD_ADMIN_TOKEN_FILE` points to a `0600` file containing at least 32 characters. It is entered in the **Queue** view and opens a 30-minute admin session, renewed on connection. Entry is refused over HTTP on the local network and limited to five failures per 10 minutes. The secret appears neither in the URL, nor the page, nor logs. Only its SHA-256 fingerprint remains in memory.

With Docker Compose, no request is local, even via `https://dashboard.ntreview.localhost`: the container sees the Docker gateway, which NTReview does not consider safe. To read error details, configure the [admin secret](configuration.md#environment-variables) and log in from the **Queue** view.
