# Publishing & Safety

## Published Text Format

Each confirmed finding becomes a short inline comment on its line, written to be read and applied quickly:

```markdown
**Major: retryAfterMs returns seconds, not milliseconds.**

Line 61 divides the deficit by a per-second rate.

Example: `retryAfterMs(4, 0)` after draining returns 2, expected 2000.

Fix: `return (deficit / this.refillPerSec) * 1000;`

<details><summary>Verification</summary>

Reproduced: `retryAfterMs(4, 0)` returns 2, so the wait is 2000 ms.

</details>
```

- **First line (bold)**: severity then the first sentence of the problem. Severity is `critical` (a release would be blocked: security flaw, data loss, crash, or wrong result for most users), `major` (wrong result or failure for an ordinary reachable input, or documentation that misleads every reader), or `minor` (rare input, edge case, or documentation that misleads few). GLM, which reproduces the defect, may correct the severity when confirming. NTReview writes the label itself, never the model's text.
- **Then**: the rest of the problem, `Example:`, `Fix:` (code stays as code), then GLM's verification, folded. Only `<details>` and `<summary>` tags come from NTReview. Labels are in English, as is the models' text.
- **Targets, not limits**: problem in 1-2 sentences (300 chars max), concrete one-line example (200), fix with code first (300), verification in 1-2 sentences (250). A longer finding is never refused — a refused finding can lose a real bug. The tool only rejects a field over 1,500 characters, asking the model to shorten and resubmit. At display time, each field is cut at double its target, in prose only, after a word. Inline code or a code block is never cut. A cut field ends with `(cut, the full text is in the NTReview report)`; a cut title ends with `[...]`.

### Review body

The review text summarizes the analysis in about twenty lines:

```markdown
**3 confirmed issues** · Risk: 4/5 High (2 major, 1 minor)

- **Major** [`src/rate-limit.ts:61`](https://github.com/…/blob/<sha>/src/rate-limit.ts#L61): retryAfterMs returns seconds, not milliseconds.
- …

Not posted: 1 rejected by verification, 1 set aside as invalid.

**Not reviewed.** …

Full review of 4 files at [`37ef90a`](https://github.com/…/commit/<sha>), by `mistral-5-0-flash`, verified by `zai-glm-5-3`.
```

- **Verdict first**: confirmed count (or `No confirmed issue`), previously-published count, and merge risk on a 1-5 scale with justification. `5/5 Critical` with a `critical` finding, `4/5 High` with a `major` or unrated finding, `3/5 Moderate` with `minor` only. Without findings: `1/5 Minimal` up to 200 changed lines, `2/5 Low` beyond or with compatibility risk — but only for a complete review. `Unknown (partial review)` when a file was deferred, a candidate went unverified, verification failed, or a planned second pass was skipped.
- **Then** up to ten findings, followed by `and N more`: severity, `file:line` linked to the reviewed revision, and title.
- **A line counts** what is not published when non-zero: verification rejections, impossible verifications, compatibility risks, discarded submissions (`review.invalid`), and candidates beyond the verification ceiling.
- **Finally** unreviewed files and scope: complete, incremental (with unchanged file count carried from the previous revision), or deep; file count, revision, and models. The verification model is named only if at least one candidate was verified.

These links are the only ones in the review, constructed by NTReview from safe data: organization and repository from the delivery, SHA, line number, and path with each segment encoded.

### Request changes / approve

While a confirmed finding remains present (new or already published), the review requests changes (`REQUEST_CHANGES`). Otherwise it remains a comment. If a finding returns on an already-commented line while the app has no pending request, a short review requests changes again.

When a complete review finds no confirmed finding, NTReview dismisses all its change requests on the PR with `No confirmed issue remains at <sha>.`. It recognizes its own by the app identity read from GitHub (`GET /app`), never the configured name.

A complete review with no confirmed finding approves the PR (`APPROVE`). A previous approval is withdrawn (`dismiss`) as soon as a reviewed revision has a confirmed finding, a compatibility risk, or was not fully processed. `NTREVIEW_REQUEST_CHANGES=0` always publishes plain comments. `NTREVIEW_APPROVE=0` publishes a plain comment instead of an approval.

## Model-Text Sanitization

A malicious PR can push a model to write a mention (`@user`, `@org/team`) that notifies, or a reference (`#12`, `owner/repo#12`, `GH-12`, an issue URL) that adds an event to another issue's thread. The problem, example, proposed fix, and verification of each finding pass through `src/github/model-text.ts` before inline comments, summary list titles, and review body after a 422.

The text is not corrected from a reading of the model's Markdown — it is rewritten with three forms at known rendering:

- **Code** (fenced block or inline) is rewritten with a delimiter longer than any backtick run it contains. GitHub never notifies from code: it remains byte-for-byte. A block keeps its language tag only if it is a simple language name (`ts`, `c++`).
- **Outside code**, a **mention**, **reference**, or word containing a **URL** becomes inline code: readable and exact, but without notification, link, or reference. An email address (`user@example.com`) is not a mention for GitHub and stays as-is.
- **The rest is text**, where `\`, `` ` ``, `<`, `&`, `[`, `~`, and `$` are escaped: no HTML, no hidden HTML comment, no entity, no link, no image (tracking pixel), no `~~~` block, no formula.

Invisible characters (bidirectional marks, zero-width characters, invisible operators, soft hyphens, padding characters, variant selectors, tag characters) are replaced in filenames and model text alike, code included, except tab and newline. U+FE0F is kept after a character (it gives an emoji its color); a run of U+FE0F is replaced.

Tests verify this with a real CommonMark engine (markdown-it, autolinks and HTML active), on fixed cases and random texts. A separate review verified with cmark-gfm (GitHub's engine) on several million texts.

## Before Enabling Publishing

Start with a test repository: `NTREVIEW_PUBLISH_REPOS=org/test-repo`. The startup line shows `publish=ON for org/test-repo, dry-run elsewhere`. Each job receives a token scoped to its repository. A non-publishing job's token is read-only.

Known blocking points are handled:

- **Unreviewed files.** The published review names files no model read: omitted lockfiles (`diff.omitted`), deferred batches (`diff.deferred`), and files without added lines in an incremental review (`incremental.unanchoredFiles`).
- **Review with no new finding.** Nothing is published, unless files were deferred for lack of verification slots — a review without inline comments then lists them.
- **GitHub refusal.** Only 400, 401, 403, 404, 422, and 429 guarantee nothing was published. With 400/401/403/404/422, the job goes to `dead` with `publication_refused:<category>:<code>`. A 429 (rate limit) follows GitHub's requested delay, then **relaunches the entire review**.
- **422 on inline comments.** GitHub refuses an entire review when it cannot place a comment. Findings are then sent once more in a review body without inline comments. The job ends with `published:body`.
- **Unknown outcome.** Network error, 5xx, 408, 409, other 4xx, or process stop during the call: the job stays in `publishing` with `publishing_uncertain:<category>` and requests manual check. It is never resent.
- **Durable writes.** `reviewed.json` and dashboard files go through a synced temporary file (`fsync`) before rename. `queue.db` sets `PRAGMA synchronous = FULL`.
- **Installation token.** A GitHub token lasts one hour; a job up to `NTREVIEW_JOB_TIMEOUT_MINUTES`. A new token is requested after the review for PR re-reading and publishing.

Remaining risks before enabling `NTREVIEW_PUBLISH=1`:

- Finding text remains model output that a PR can influence: it no longer notifies anyone, but can still lie (imitate NTReview static text, advise a wrong fix).
- Tests render with markdown-it (CommonMark like GitHub). A renderer that reverses code/italic order (like marked) would read some texts differently. GitHub's own rendering has not been verified online.
- Commit references (SHA, `owner/repo@sha`) remain links: they notify no one and add nothing to an issue thread.
- Lines from a publication with unknown outcome count as published: a comment can be missing, never duplicated.
- Findings reported in the body after a 422 do not form discussion threads on lines.

## Review With No Confirmed Issue

Without a new confirmed finding, NTReview publishes a short review without inline comments: `**No confirmed issue**`, unreviewed files, and analysis scope. It is published on the PR's first published review, after a command, or when source files were deferred for lack of verification slots. A subsequent push without a new finding publishes nothing. Nothing is published when no model read anything (deleted or ignored files only).
