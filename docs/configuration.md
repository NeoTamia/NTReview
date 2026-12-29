# Configuration

## Per-Repository `.ntreview.yml`

A repository can ship a `.ntreview.yml` at its root to customize its own reviews:

```yaml
# Select models (must be in NTREVIEW_ALLOWED_MODELS)
model: mistral-5-0-flash
verify_model: zai-glm-5-3

# DeepSeek second-pass threshold (changed lines, default 300)
deepseek:
  threshold: 500

# Exclude generated files from review
ignore:
  - "dist/**"
  - "*.generated.ts"
```

An invalid `.ntreview.yml` or an ignored path in the diff produces `errorCode: "repo_config"` and the job goes to `dead`.

## Environment Variables

See [deploy/env.example](../deploy/env.example) for the full annotated list. Key variables:

| Variable | Role |
| --- | --- |
| `NTREVIEW_WEBHOOK_SECRET` | Webhook shared secret (required) |
| `NTREVIEW_GITHUB_APP_ID` | GitHub App ID (required) |
| `NTREVIEW_GITHUB_PRIVATE_KEY_PATH` | Path to the PEM file, or inline via `NTREVIEW_GITHUB_PRIVATE_KEY` |
| `NTREVIEW_PUBLISH` | Only `1` enables publishing |
| `NTREVIEW_PUBLISH_REPOS` | **Required with `NTREVIEW_PUBLISH=1`**: comma-separated `org/repo` list, or `*` for all installed repos |
| `NTREVIEW_REQUEST_CHANGES` | `0` to never request changes (on by default) |
| `NTREVIEW_APPROVE` | `0` to never approve clean PRs (on by default) |
| `NTREVIEW_MODEL` / `NTREVIEW_VERIFY_MODEL` | Default models |
| `NTREVIEW_ALLOWED_MODELS` | Comma-separated list of models a `.ntreview.yml` may select |
| `NTREVIEW_JOB_TIMEOUT_MINUTES` | Max job duration, 90 by default (10–1440) |
| `NTREVIEW_QUOTA_DAILY_TOKENS` | Daily uncached token ceiling (UTC). Leave unset to disable |
| `NTREVIEW_QUOTA_PR_TOKENS` | Per-PR uncached token ceiling. Leave unset to disable |
| `NTREVIEW_DASHBOARD_ADMIN` | `local` (default), `token`, or `off` for read-only |
| `NTREVIEW_DASHBOARD_ADMIN_TOKEN_FILE` | `0600` file with the admin secret (32+ chars) |

## Vibe Plan Guard

The plan guard preserves a personal reserve of the real Vibe subscription. It pauses reviews when the plan reaches `100 - RESERVE%` until renewal, and disables DeepSeek passes (automatic and `/review deep`) from `DEEP_CUTOFF%`. GLM verification is never disabled.

| Variable | Role |
| --- | --- |
| `NTREVIEW_PLAN_RESERVE_PERCENT` | Reserve percentage. Reviews pause when usage exceeds `100 - reserve` |
| `NTREVIEW_PLAN_DEEP_CUTOFF_PERCENT` | Usage percentage above which DeepSeek passes are disabled |
| `NTREVIEW_PLAN_MAX_AGE_SECONDS` | Max age of the cached plan snapshot before re-reading (default 900) |
| `NTREVIEW_PLAN_ON_UNKNOWN` | Behavior when the plan status cannot be read: `pause` or `continue` |

The guard is **inactive when no threshold is set**. A stale snapshot is re-read through `_account/read` without any prompt. The dashboard shows the effective policy and recorded decisions.

## Token Quotas

`NTREVIEW_QUOTA_DAILY_TOKENS` and `NTREVIEW_QUOTA_PR_TOKENS` cap uncached token consumption per day (UTC) and per PR. They are independent from the Vibe plan guard. When a quota is reached, new sessions pause until the quota resets. A session cut before any measurement is also replaced, as its consumption is unknown.

Both quota types and the plan guard are checked before each session. The stricter of the applicable policies wins.
