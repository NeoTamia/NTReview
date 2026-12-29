// Error comment management for failed automatic reviews.
//
// When an automatic (push-triggered) review fails terminally, a comment is
// posted on the PR so the failure is visible without opening the dashboard.
// One comment per PR: updated on each failure, deleted when a review succeeds.
//
// The comment ID is tracked in the queue database (error_comments table),
// keyed by repository and PR number, so restarts don't lose track.
import type { Octokit } from "@octokit/rest";
import type { Database } from "bun:sqlite";

export interface ErrorCommentStore {
  get(repo: string, number: number): number | null;
  set(repo: string, number: number, commentId: number): void;
  delete(repo: string, number: number): void;
}

/** SQLite-backed store for error comment IDs, keyed by repo + PR number. */
export class SqliteErrorCommentStore implements ErrorCommentStore {
  constructor(private readonly db: Database) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS error_comments (
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      comment_id INTEGER NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
      PRIMARY KEY (repo, number)
    )`);
  }

  get(repo: string, number: number): number | null {
    const row = this.db.query("SELECT comment_id FROM error_comments WHERE repo = ? AND number = ?")
      .get(repo, number) as { comment_id: number } | null;
    return row?.comment_id ?? null;
  }

  set(repo: string, number: number, commentId: number): void {
    this.db.query(`INSERT INTO error_comments (repo, number, comment_id, updated_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(repo, number) DO UPDATE SET
      comment_id = excluded.comment_id, updated_at = excluded.updated_at`)
      .run(repo, number, commentId, Date.now());
  }

  delete(repo: string, number: number): void {
    this.db.query("DELETE FROM error_comments WHERE repo = ? AND number = ?").run(repo, number);
  }
}

/** Human-readable label for an error category. */
const CATEGORY_LABELS: Record<string, string> = {
  diff_too_large: "The diff is too large to review.",
  session_timeout: "The review session reached its time limit.",
  review_deadline: "The review reached its maximum duration.",
  invalid_submission: "The model returned invalid findings.",
  missing_submission: "The model returned no findings.",
  invalid_verdict: "The verifier returned an invalid verdict.",
  model_stopped: "The model stopped unexpectedly.",
  repo_config: "The repository .ntreview.yml is invalid.",
  vibe_acp: "The connection to the review provider was lost.",
  acp_protocol: "A protocol error occurred with the review provider.",
  terminal: "The review provider refused the request.",
  quota_exhausted: "The review quota is exhausted.",
  git: "A Git operation failed.",
  filesystem: "A filesystem error occurred.",
  parse_error: "A response could not be parsed.",
  network: "A network error occurred.",
  http_5xx: "The review provider returned a server error.",
  http_4xx: "The review provider refused the request.",
  github_auth: "GitHub authentication failed.",
  github_not_found: "The repository or PR was not found on GitHub.",
  rate_limit: "A rate limit was reached.",
  timeout: "A request timed out.",
  review_failed: "The review failed for an unknown reason.",
  unknown: "An unknown error occurred.",
};

/**
 * Build the error comment body. All dynamic values are escaped or come from
 * fixed labels — never raw error messages that could contain injectable text.
 */
export function errorCommentBody(category: string, headSha: string, dashboardUrl?: string): string {
  const label = CATEGORY_LABELS[category] ?? CATEGORY_LABELS.unknown;
  const sha = /^[0-9a-f]{40}$/.test(headSha) ? headSha.slice(0, 7) : "unknown";
  const dash = dashboardUrl ? `\n\n[Details on the dashboard](${dashboardUrl})` : "";
  return [
    "**NTReview · Review failed**",
    "",
    `${label} (\`${category}\`)`,
    "",
    `Revision: \`${sha}\``,
    "",
    "A new push will trigger a new review automatically. You can also comment `/review` to retry manually.",
    dash,
  ].join("\n");
}

/**
 * Post or update the error comment on a PR. Returns the comment ID.
 * Updates the existing comment when one was previously recorded.
 */
export async function upsertErrorComment(
  api: Octokit,
  store: ErrorCommentStore,
  repoFullName: string,
  number: number,
  category: string,
  headSha: string,
  dashboardUrl?: string,
): Promise<number | null> {
  const [owner, repo] = repoFullName.split("/");
  if (!owner || !repo) return null;
  const body = errorCommentBody(category, headSha, dashboardUrl);
  const existing = store.get(repoFullName, number);
  const target = { owner, repo, request: { signal: AbortSignal.timeout(5000) } };

  if (existing !== null) {
    try {
      await api.issues.updateComment({ ...target, comment_id: existing, body });
      return existing;
    } catch {
      // Comment was deleted manually or is inaccessible: fall through to create.
      store.delete(repoFullName, number);
    }
  }

  try {
    const { data } = await api.issues.createComment({ ...target, issue_number: number, body });
    store.set(repoFullName, number, data.id);
    return data.id;
  } catch {
    return null;
  }
}

/**
 * Delete the error comment on a PR when a review succeeds.
 * Best-effort: failures are silent.
 */
export async function clearErrorComment(
  api: Octokit,
  store: ErrorCommentStore,
  repoFullName: string,
  number: number,
): Promise<void> {
  const existing = store.get(repoFullName, number);
  if (existing === null) return;
  const [owner, repo] = repoFullName.split("/");
  if (!owner || !repo) return;
  try {
    await api.issues.deleteComment({
      owner,
      repo,
      comment_id: existing,
      request: { signal: AbortSignal.timeout(5000) },
    });
  } catch {
    // Already deleted or inaccessible: fine.
  }
  store.delete(repoFullName, number);
}
