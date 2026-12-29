# Review Behavior

## Large Diffs

A diff over 400,000 characters is split by whole files into **at most three batches**, up to 1.2M characters per pass. A file is never cut: line numbers remain those of the revision. Each batch has its own session, with the list of other changed files and access to the entire working copy.

- Files are placed largest-to-smallest to fill batches, then reviewed in diff order.
- Session count is bounded: three per model (six with DeepSeek), plus one verification per retained finding. `max_findings` and line-level deduplication apply across all batches. Quotas and plan guard are checked before each session.
- In an automatic review, when all verification slots are taken, subsequent batches are not launched. Their files appear in `diff.deferred`, in the published review, and are reviewed on the next push. Findings without verdicts appear in `review.dropped` and return to verification on the next push.
- `/review deep` and `--deep` do not apply this stop: both models read all batches. The `max_findings` ceiling remains shared.
- Dependency lockfiles (`*.lock`, `bun.lockb`, `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `gradle.lockfile`, `go.sum`, `packages.lock.json`) are removed from an oversized diff. **No model reviews them then.** They appear in `diff.omitted`, the CLI summary, the dashboard, and the published review. A normal-size diff keeps them.
- A single file exceeding the 400,000-character per-session limit is **omitted from review** and listed in `diff.oversized`, the CLI summary, the dashboard, and the published review's "Not reviewed" section. The review continues with the remaining files. An `ignore` pattern in [`.ntreview.yml`](configuration.md#per-repository-ntreviewyml) can exclude generated files proactively.
- If more than three batches are needed, or only lockfiles remain in a complete review, the review fails without calling a model, with `errorCode: "diff_too_large"`. The job goes to `dead` with this category, without retry.

## Incremental Reviews

On each `synchronize`, NTReview compares the new revision to the report of the last successfully analyzed revision for this PR. Files identical between the two are not re-sent to the review models.

| Previous report element | Treatment |
| --- | --- |
| Unchanged file already reviewed | Not re-sent. Its name is signaled to the model, which can consult it |
| Modified, added, or never-reviewed file | Its entire `base..head` diff is reviewed |
| Finding, risk, unverified or rejected proposal whose line still exists | Carried to the new line number and **re-verified by GLM**, as another file may have fixed the problem or made it reachable |
| Finding whose line changed | Abandoned, its file being reviewed |
| Verdicts and tokens | Never carried over |
| Deletion or binary file, no other added line to review | No session. Names in `incremental.unanchoredFiles`, content joined to the next session |
| Oversized lockfile alone | Omitted (`diff.omitted`), no review session |

A file is reused if its content is identical in both merge bases **and** both revisions, and the models would see exactly the same diff. A rebase or merge of the target branch does not always trigger a complete review.

`incremental.baseChanges` counts files modified only by the target branch since the previous revision and names at most 20.

- If the push brings lines to review, the review stays incremental. **Reused files are not re-reviewed with the target branch changes.** Only their old proposals are re-verified.
- If no review session was planned, the PR is reviewed in full (`base_moved`), as a changed signature on the target branch can break an unchanged call.

`/review deep` always reviews everything.

`max_findings` also bounds incremental review verifications. Confirmed findings go first, but half the slots (at least one) remain available for new findings. Unused slots return to old proposals.

The produced report always describes the entire PR and serves as reference for the next push. The `incremental` field indicates reused files. Findings and risks already present in the previous report carry `carriedFrom` and count only once in dashboard totals. The DeepSeek threshold only considers re-sent files.

### When a review is complete

The review is **complete** if no report is available or in one of these cases (indicated in `incremental.reason`):

- `settings_changed`: model, prompt, skill, rule, exclusion, or ceiling differs, or the report was written with older reuse rules.
- `second_pass_skipped`: DeepSeek should have reviewed the previous revision and did not.
- `change_reverted`: the PR no longer modifies a file it used to modify.
- `base_moved`: the target branch changed other files and no session would have occurred.
- `finding_affected`: the push adds no lines but touches a file carrying a proposal.
- `too_many_candidates`: more than 20 proposals to re-verify.
- `previous_revision_unavailable`, `previous_failed`, `invalid_report`: unusable report or revision.

In publishing, already-commented lines are tracked across pushes and not commented again while their content is unchanged. Lines are recorded **before** the GitHub call. If the process stops or the call outcome is unknown, they count as published: a comment can be missing. Only an explicit GitHub refusal (400, 401, 403, 404, 422, or 429) releases them.

## Session Retries

If the connection to `vibe-acp` closes or the transport fails, only the interrupted session restarts, after 2 then 10 seconds, at most three attempts. Each attempt checks quotas, has its own timeout, and starts from an empty directory. `review.sessionRetries` indicates the retry count.

By default, a review session can last **10 minutes**. It stops after **6 minutes without activity**. Only tool calls and new text or reasoning fragments from the current session reset this delay. Usage notifications alone are not sufficient. `--review-timeout` replaces both limits with a fixed delay in milliseconds. Each verification keeps its own fixed 4-minute timeout, adjustable with `--verify-timeout`.

A session exceeding its timeout also closes the connection, signaled by `errorCode: "session_timeout"`. **Neither the session nor the job is relaunched**, as the review would restart from the beginning at the same cost. The job goes to `dead` and can be relaunched from the dashboard or by a new push.

Model, protocol, or content errors are not retried either: the job goes to `dead` with a precise category (`invalid_submission`, `acp_protocol`, etc.). A lost connection specifies how `vibe-acp` stopped (exit code or signal) and remains an ordinary cutoff (`vibe_acp`). If all three attempts lose the connection, the queue applies its own policy, with at most five attempts per job. **Each restarts the review from the first batch** and consumes the already-succeeded sessions again.

## Job Duration

`NTREVIEW_JOB_TIMEOUT_MINUTES` bounds each webhook job processing attempt, 90 minutes by default (10 to 1,440). Repository preparation, batches, both passes, verifications, and session retries share this delay. If a transient error re-queues the job, the next attempt gets a fresh full delay. Cumulative duration can therefore exceed the configured value.

At the deadline, the current session or wait stops and the job goes to `dead` with `review_deadline`, without retry. A started publication is never interrupted. The CLI has no such limit. An invalid value blocks startup.
