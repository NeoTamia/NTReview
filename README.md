<!-- Improved compatibility of back to top link: See: https://github.com/othneildrew/Best-README-Template/pull/73 -->
<a name="readme-top"></a>

<!-- PROJECT LOGO -->
<br />
<div align="center">
  <a href="https://github.com/NeoTamia/NTReview">
    <img src="https://avatars.githubusercontent.com/u/210235009?s=200&v=4" alt="Logo" width="80" height="80">
  </a>

<h3 align="center">NTReview</h3>

  <p align="center">
    Self-hosted AI pull request reviewer. Mistral finds regressions, DeepSeek gives a second opinion, GLM verifies every finding. <br />
    <br />
    <a href="deploy/README.md"><strong>Deployment guide »</strong></a>
    <br />
    <br />
    <a href="https://github.com/NeoTamia/NTReview/issues">Report Bug</a>
    ·
    <a href="https://github.com/NeoTamia/NTReview/issues">Request Feature</a>
  </p>
</div>

<!-- TABLE OF CONTENTS -->
<details>
  <summary>Table of Contents</summary>
  <ol>
    <li>
      <a href="#about-the-project">About The Project</a>
      <ul>
        <li><a href="#features">Features</a></li>
        <li><a href="#how-it-works">How It Works</a></li>
      </ul>
    </li>
    <li>
      <a href="#getting-started">Getting Started</a>
      <ul>
        <li><a href="#prerequisites">Prerequisites</a></li>
        <li><a href="#installation">Installation</a></li>
        <li><a href="#github-app-setup">GitHub App Setup</a></li>
      </ul>
    </li>
    <li>
      <a href="#usage">Usage</a>
      <ul>
        <li><a href="#cli">CLI</a></li>
        <li><a href="#github-commands">GitHub Commands</a></li>
        <li><a href="#responding-to-findings">Responding to Findings</a></li>
      </ul>
    </li>
    <li><a href="#configuration">Configuration</a></li>
    <li><a href="#documentation">Documentation</a></li>
    <li><a href="#contributing">Contributing</a></li>
    <li><a href="#license">License</a></li>
    <li><a href="#authors">Authors</a></li>
  </ol>
</details>

<!-- ABOUT THE PROJECT -->

## About The Project

NTReview reviews pull requests with a three-model pipeline driven by your existing Mistral Vibe subscription. No API keys, no per-token billing: models are reached through `vibe-acp`, and Vibe handles authentication and billing.

- **Mistral 5 Flash** reads the diff and hunts for regressions.
- **DeepSeek V4.1 Flash** gives an independent second opinion on large changes or on demand.
- **GLM 5.3** verifies every candidate finding in a separate session. Only confirmed findings on added lines are posted.

NTReview runs as a local CLI against any two Git revisions, or as a GitHub App that receives webhooks, reviews PRs, and publishes inline comments, approvals, and change requests.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

### Features

- **Three-model verification pipeline** — every finding is reproduced by an independent verifier before it is posted. Rejected candidates never reach GitHub.
- **Inline review comments** — each confirmed finding becomes a short, actionable comment on its line: severity, problem, concrete example, fix, and the verifier's reproduction notes.
- **Approve / request changes** — clean reviews approve the PR; confirmed findings request changes. Stale approvals are dismissed when a new push introduces issues.
- **Incremental reviews** — unchanged files are not re-sent to the models. Only modified files and carried-over findings are re-examined on each push.
- **Large diff batching** — diffs over 400K characters are split into whole-file batches (up to 3 per pass). Lockfiles are omitted from oversized diffs and listed as not reviewed.
- **Feedback loop** — reply `Fixed in <sha>` or `False positive` on any finding thread. NTReview re-checks the code and resolves the thread automatically. 👍/👎 reactions are tracked on the dashboard.
- **Command acknowledgement** — `@neotamia review` gets a 👀 reaction and a single tracking comment updated from *Queued* to *Reviewing* to the final result.
- **Local dashboard** — browse review history, token usage per model, finding verdicts, and the durable job queue. Annotate false positives locally.
- **Durable queue** — every webhook delivery is persisted in SQLite before processing. Jobs survive restarts, retry transient failures with backoff, and never publish twice.
- **Per-repository config** — a `.ntreview.yml` in the reviewed repository controls model choice, DeepSeek threshold, file exclusions, and review depth.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

### How It Works

```text
GitHub webhook (or CLI invocation)
  │
  ├─► Fetch diff (merge-base .. head), select test excerpts
  │
  ├─► Pass 1: Mistral 5 Flash reads the diff → candidate findings
  │
  ├─► Pass 2 (optional): DeepSeek V4.1 Flash, independent second opinion
  │       Automatic above 300 changed lines, or on demand with /review deep
  │
  ├─► Verification: GLM 5.3 reproduces each candidate in a separate session
  │       confirm → posted as inline comment
  │       reject  → discarded (kept in the local report)
  │       compatibility → tracked as a risk, not posted
  │
  └─► Publish: single review with inline comments + summary
        REQUEST_CHANGES if findings remain, APPROVE if clean
```

Each review session has its own budget: 20 tool calls, 60K characters of context, 6 minutes of inactivity before cutoff, 10 minutes maximum. A job as a whole is capped at 90 minutes. Sessions that lose their connection retry up to 3 times; sessions that time out are not retried (the job goes to `dead` and can be relaunched from the dashboard).

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- GETTING STARTED -->

## Getting Started

### Prerequisites

- Git
- [Bun](https://bun.sh) ≥ 1.2
- A [Mistral Vibe](https://mistral.ai) session connected to your subscription, with `vibe-acp` in your `PATH`
- For the GitHub App: a server reachable over HTTPS (Caddy, cloudflared, or equivalent)

### Installation

```sh
git clone git@github.com:NeoTamia/NTReview.git
cd NTReview
bun install --frozen-lockfile
bun run check
bun test
bun run handshake
```

`bun run handshake` verifies the ACP connection and the selected model without sending a prompt. Run it under the same account that will run the service — the Vibe session and its keyring must remain accessible.

### GitHub App Setup

1. Create a GitHub App with **Contents: Read** and **Pull requests: Read & write**. Subscribe to **Pull request** events, set a webhook secret, and point the HTTPS webhook URL to `POST /webhook`.
2. To enable `@neotamia review` commands, also grant **Issues: Read** and subscribe to **Issue comment**.
3. To enable automatic thread resolution, grant **Contents: Read & write** ([GitHub requires this](https://github.com/github/gh-aw/issues/35726)). NTReview scopes this permission to a dedicated token, limited to the repository being resolved.
4. Install the app on your repositories and approve any permission changes on the installation.
5. Start the webhook with `bun run serve` under the account that holds the Vibe session. The health check is `GET /health`.

See [deploy/README.md](deploy/README.md) for the full systemd + Caddy or Docker Compose deployment procedure.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- USAGE -->

## Usage

### CLI

Review any two Git revisions locally:

```sh
bun run review --repo /path/to/repo --base HEAD~1 --head HEAD \
  --goal "Preserve the group's maximum capacity" --out /tmp/report.json
```

To reproduce a PR comparison, use the merge base:

```sh
repo=/path/to/repo
base=$(git -C "$repo" merge-base origin/main HEAD) &&
  bun run review --repo "$repo" --base "$base" --head HEAD
```

The JSON report goes to stdout or `--out`. The summary goes to stderr. Exit code is 0 for a completed review (even with findings), 1 for a failure, 2 for invalid arguments. Check `status` before interpreting `findings`.

| Option | Default |
| --- | --- |
| `--model` | `mistral-5-0-flash` |
| `--deep` | Off. Forces a second DeepSeek pass after a valid first analysis |
| `--verify-model` | `zai-glm-5-3` |
| `--review-timeout` | 360 000 ms inactivity / 600 000 ms total per session |
| `--verify-timeout` | 240 000 ms per finding |
| `--max-findings` | 5 findings sent to verification |

Other allowed models: `deepseek-v4-1-flash-1017`, `zai-glm-5-3-flash`, `mistral-5-0-nano`, `mistral-large-4-0`. Availability depends on your Vibe plan.

### GitHub Commands

When the app is installed and **Issues: Read** is granted, any user with write access can post a comment containing only a command:

| Command | Effect |
| --- | --- |
| `@neotamia review`, `@ntreview`, `/review` | Full review of the current revision, even if already reviewed |
| `@neotamia deep`, `@ntreview deep`, `/review deep` | Deep review with both models, all batches |

The bot adds 👀 to the command comment and maintains a single tracking comment through *Queued* → *Reviewing* → result (revision, confirmed count, risk score, link to the published review).

### Responding to Findings

Reply inside any thread opened by NTReview on a PR line:

| Reply starts with | What NTReview does |
| --- | --- |
| `Fixed in 49ecaad`, `Resolved`, `Addressed` | Re-checks the defect on the current PR head. Resolves the thread if the verifier directly observes the fix on a new commit. |
| `False positive`, `Not a bug` | Tries to reproduce the defect with your arguments. Resolves the thread on a directly verified counter-example, even without a new commit. |
| Any other technical explanation | Stores your explanation as a lesson for future reviews on the same files. The thread stays open. |
| 👍 / 👎 on the original comment | Tracked on the dashboard under **GitHub Feedback**. Does not influence verdicts. |

Only the latest human reply among the last 10 comments is examined. The author must have write access. Automatic resolution requires **Contents: Read & write** on the GitHub App; without it, resolutions stay pending and retry on each sync.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- CONFIGURATION -->

## Configuration

### Environment variables

| Variable | Role |
| --- | --- |
| `NTREVIEW_WEBHOOK_SECRET` | Webhook shared secret (required) |
| `NTREVIEW_GITHUB_APP_ID` | GitHub App ID (required) |
| `NTREVIEW_GITHUB_PRIVATE_KEY_PATH` | Path to the PEM file, or inline via `NTREVIEW_GITHUB_PRIVATE_KEY` |
| `NTREVIEW_GITHUB_APP_SLUG` | App slug mentioned in commands, `ntreview` by default |
| `NTREVIEW_PUBLISH` | Only `1` enables publishing. Everything is dry-run without it |
| `NTREVIEW_PUBLISH_REPOS` | **Required with `NTREVIEW_PUBLISH=1`**: comma-separated `org/repo` list, or `*` for all installed repos |
| `NTREVIEW_REQUEST_CHANGES` | `0` to never request changes (on by default) |
| `NTREVIEW_APPROVE` | `0` to never approve clean PRs (on by default) |
| `NTREVIEW_MODEL` / `NTREVIEW_VERIFY_MODEL` | Same defaults as the CLI |
| `NTREVIEW_ALLOWED_MODELS` | Comma-separated list of models a `.ntreview.yml` may select |
| `NTREVIEW_JOB_TIMEOUT_MINUTES` | Max job duration, 90 by default (10–1440) |
| `NTREVIEW_HOST` / `NTREVIEW_PORT` | Listen address, `127.0.0.1:8787` by default |
| `NTREVIEW_CACHE_DIR` | Bare Git mirrors and local reports, `./.ntreview/cache` by default |
| `NTREVIEW_QUEUE_PATH` / `NTREVIEW_USAGE_PATH` | SQLite databases in the cache |
| `NTREVIEW_PLAN_RESERVE_PERCENT` / `NTREVIEW_PLAN_DEEP_CUTOFF_PERCENT` | Vibe plan guard: pause reviews and disable DeepSeek passes near quota exhaustion. Inactive when unset |
| `NTREVIEW_DASHBOARD_PORT` | Dashboard port, 8788 by default |
| `NTREVIEW_DASHBOARD_ADMIN` | `local` (default), `token`, or `off` for read-only |

See [deploy/env.example](deploy/env.example) for the full annotated list.

### Per-repository: `.ntreview.yml`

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

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- DOCUMENTATION -->

## Documentation

| Topic | Guide |
| --- | --- |
| Deployment | [systemd + Caddy / Docker Compose](deploy/README.md) · [Environment variables](deploy/env.example) |
| Reference | [Report format](docs/report-format.md) · [Publishing & safety](docs/publishing.md) · [Review behavior](docs/review-behavior.md) · [Queue & errors](docs/queue.md) · [Configuration](docs/configuration.md) |
| Review skills | [Code review](skills/review/SKILL.md) · [Documentation review](skills/docs/SKILL.md) · [TypeScript](skills/typescript/SKILL.md) · [Java](skills/java/SKILL.md) · [Kotlin](skills/kotlin/SKILL.md) · [Minecraft](skills/minecraft/SKILL.md) |
| CI | [Workflow](.github/workflows/ci.yml) — `bun run check` + `bun test` on every PR and push to `main` |

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- CONTRIBUTING -->

## Contributing

Contributions are what make the open source community such an amazing place to learn, inspire, and create. Any contributions you make are **greatly appreciated**.

1. Fork the project
2. Create your feature branch (`git checkout -b feat/AmazingFeature`)
3. Run `bun run check` and `bun test` — both must pass
4. Commit your changes (`git commit -m 'feat: add AmazingFeature'`)
5. Push to the branch (`git push origin feat/AmazingFeature`)
6. Open a Pull Request

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- LICENSE -->

## License

Distributed under the GNU Lesser General Public License v3.0 only. See [LICENSE](LICENSE) for more information.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- AUTHORS -->

## Authors

<table>
    <tbody>
        <tr>
            <td align="center"><a href="https://github.com/alwyn974/"><img src="https://avatars.githubusercontent.com/u/47529956?v=4?s=100" width="100px;" alt="Alwyn974"/><br /><sub><b>Alwyn974</b></sub></a><br /></td>
        </tr>
    </tbody>
</table>

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- MARKDOWN LINKS & IMAGES -->
