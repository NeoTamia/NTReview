# Report Format

The JSON report is written to stdout or the file specified by `--out`. The summary goes to stderr. Exit code is 0 for a completed review (even with findings), 1 for a failure, 2 for invalid arguments. Always check `status` before interpreting `findings`.

## Top-level fields

| Field | Description |
| --- | --- |
| `status` | `ok` for a completed review, `error` for a failure |
| `findings` | Confirmed regressions on added lines. Only these trigger inline comments |
| `compatibilityRisks` | Observable changes whose support scope is uncertain. Not posted on GitHub |
| `error` | Human-readable failure cause (when `status` is `error`) |
| `errorCode` | Stable error class, read by the queue (see [error categories](queue.md#error-categories)) |
| `errorCause` | Name and code of the original error, never its message |

## `review.routing`

Indicates whether deep mode was requested (`deep`), the retained size (`changedLines`), and the reason for a second pass (`secondPass` is `manual`, `complex`, or `null` when absent).

## `review.passes`

For each completed analysis: the model, number of consultations, and proposals received. DeepSeek receives the same inputs in a fresh directory and has no access to the previous response. If DeepSeek is already the first model, only one pass occurs.

An error, or a response with no valid proposal where at least one is malformed, interrupts the review. A well-formed proposal targeting a non-added line (e.g. a renamed-only file) is recorded in `review.invalid` with its file, line, and a shortened version of the problem and suggestion. The session then counts as having found nothing. The dashboard shows this count in the list and these proposals in the review detail, so an analysis that anchors no proposal does not pass for a clean review.

A leading `./` in the path is stripped; other prefixes or old names remain invalid. A GLM rejection does not relaunch any analysis.

## `review.tests`

Lists the files, lines, and names of tests provided with the diff. Selection considers names, calls, and diagnostic messages common to tests. It supports JUnit and Kotlin annotated methods, and Rust tests embedded in modules. Excerpts come exclusively from the analyzed revision.

For a boolean field inverted between two adjacent diff lines, NTReview joins up to eight conditions likely to read it, across at most three fields. This textual matching may include namesakes. The model must verify the code is reachable.

## `verification.verdicts`

Retains the file, line, verdict, and GLM justification for each examined proposal. Find the proposal in `review.candidates` by file and line. Already-received verdicts remain available for diagnosis even if a later verification fails.

| Verdict | Effect |
| --- | --- |
| `confirm` | Feeds `findings` for confirmed regressions |
| `compatibility` | Feeds `compatibilityRisks` for observable changes with uncertain support scope |
| `reject` | Keeps only the decision and its justification |

Only `findings` can trigger inline comments with a successful report. Without findings, a [short review](publishing.md#review-with-no-confirmed-issue) may be published.

## Budgets

Each pass has its own budget. A deep analysis can mobilize two review sessions and up to 40 consultations. The `--max-findings` limit concerns the number of proposals sent to GLM for the entire PR.
