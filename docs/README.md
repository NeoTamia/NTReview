# NTReview Documentation

Technical reference for NTReview. For a quick overview, see the [project README](../README.md).

| Guide | Contents |
| --- | --- |
| [Report format](report-format.md) | JSON report structure, field interpretation, routing, passes, verdicts |
| [Publishing & safety](publishing.md) | Published text format, model-text sanitization, safety checklist before enabling publishing |
| [Review behavior](review-behavior.md) | Large diff batching, incremental reviews, session retries, timeouts, job duration |
| [Queue & errors](queue.md) | Durable webhook queue, error categories, dashboard administration |
| [Configuration](configuration.md) | Per-repository `.ntreview.yml`, environment variables, Vibe plan guard |

## Deployment

See [deploy/README.md](../deploy/README.md) for the systemd + Caddy or Docker Compose deployment procedure, and [deploy/env.example](../deploy/env.example) for the full annotated environment variable list.
