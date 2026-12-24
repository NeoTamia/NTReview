import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WebhookQueue,
  categorizeError,
  isTransientCategory,
  errorLabel,
  msUntilUtcMidnight,
  nextAttemptAt,
  PublicationRefusedError,
} from "../src/github/queue.ts";
import { readQueueView } from "../src/github/queue-view.ts";
import { reviewFailure } from "../src/github/server.ts";
import { gitEnv } from "../src/git.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ReviewErrorCode, ReviewReport } from "../src/pipeline.ts";
import type { PullRequestEvent } from "../src/github/webhook.ts";

let dir: string;
let queue: WebhookQueue;

const event: PullRequestEvent = {
  action: "opened",
  number: 1,
  repoFullName: "octo/demo",
  installationId: 1,
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  draft: false,
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ntreview-queue-test-"));
  queue = new WebhookQueue(join(dir, "queue.db"), {
    maxAttempts: 3,
    baseBackoffMs: 0,
    maxBackoffMs: 0,
  });
});

afterEach(() => {
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("categorizeError", () => {
  test("reads error.status for Octokit errors", () => {
    expect(categorizeError({ status: 429 })).toEqual({ category: "http_429", status: 429 });
    expect(categorizeError({ status: 500 })).toEqual({ category: "http_5xx", status: 500 });
    expect(categorizeError({ status: 401 })).toEqual({ category: "github_auth", status: 401 });
    expect(categorizeError({ status: 404 })).toEqual({ category: "github_not_found", status: 404 });
    expect(categorizeError({ status: 422 })).toEqual({ category: "http_4xx", status: 422 });
  });

  test("classifies network and Vibe errors from message", () => {
    expect(categorizeError(new Error("ECONNREFUSED"))).toEqual({ category: "network" });
    expect(categorizeError(new Error("ACP connection closed"))).toEqual({ category: "vibe_acp" });
    expect(categorizeError(new Error("request timeout"))).toEqual({ category: "timeout" });
    expect(categorizeError(new Error("rate limit exceeded"))).toEqual({ category: "rate_limit" });
  });

  test("transient categories are retried, others terminal", () => {
    expect(isTransientCategory("network")).toBe(true);
    expect(isTransientCategory("http_429")).toBe(true);
    expect(isTransientCategory("http_5xx")).toBe(true);
    expect(isTransientCategory("vibe_acp")).toBe(true);
    expect(isTransientCategory("github_auth")).toBe(false);
    expect(isTransientCategory("github_not_found")).toBe(false);
    expect(isTransientCategory("http_4xx")).toBe(false);
  });

  test("errorLabel is compact", () => {
    expect(errorLabel("http_5xx", 503)).toBe("http_5xx:503");
    expect(errorLabel("network")).toBe("network");
  });
});

describe("WebhookQueue", () => {
  test("enqueue deduplicates by delivery ID", () => {
    expect(queue.enqueue("d1", event, false)).toBe(true);
    expect(queue.enqueue("d1", event, false)).toBe(false);
    expect(queue.enqueue("d2", event, false)).toBe(true);
    expect(queue.pendingCount()).toBe(2);
  });

  test("claimNext returns post-update row with incremented attempts", () => {
    queue.enqueue("d1", event, false);
    const job = queue.claimNext();
    expect(job).not.toBeNull();
    expect(job!.status).toBe("running");
    expect(job!.attempts).toBe(1);
  });

  test("claimNext skips jobs that exhausted attempts", () => {
    queue.enqueue("d1", event, false);
    // Exhaust all 3 attempts.
    for (let i = 0; i < 3; i++) {
      const job = queue.claimNext();
      expect(job).not.toBeNull();
      queue.fail(job!.id, new Error("ECONNREFUSED"));
    }
    // No more claims available.
    expect(queue.claimNext()).toBeNull();
  });

  test("complete marks job done", () => {
    queue.enqueue("d1", event, false);
    const job = queue.claimNext()!;
    queue.complete(job.id, "dry-run");
    expect(queue.counts().done).toBe(1);
  });

  test("transient failure retries with backoff", () => {
    queue.enqueue("d1", event, false);
    const job = queue.claimNext()!;
    const result = queue.fail(job.id, new Error("ECONNREFUSED"));
    expect(result.retry).toBe(true);
    expect(result.dead).toBe(false);
    expect(queue.counts().pending).toBe(1);
  });

  test("terminal failure marks job dead", () => {
    queue.enqueue("d1", event, false);
    const job = queue.claimNext()!;
    const result = queue.fail(job.id, Object.assign(new Error("auth failed"), { status: 401 }));
    expect(result.retry).toBe(false);
    expect(result.dead).toBe(true);
    expect(queue.counts().dead).toBe(1);
  });

  test("publishing jobs are never retried", () => {
    queue.enqueue("d1", event, true);
    const job = queue.claimNext()!;
    queue.markPublishing(job.id);
    const result = queue.fail(job.id, new Error("network timeout"));
    expect(result.retry).toBe(false);
    expect(result.dead).toBe(false);
    // Status remains 'publishing' for manual resolution.
    expect(queue.counts().publishing).toBe(1);
  });

  test("a refused publication ends the job, which an administrator may retry", () => {
    queue.enqueue("d1", event, true);
    const job = queue.claimNext()!;
    queue.markPublishing(job.id, "octo/demo#1@head:base");
    const result = queue.fail(job.id, new PublicationRefusedError(422, "GitHub review failed: Unprocessable Entity"));
    expect(result).toEqual({ retry: false, dead: true, category: "http_4xx", refused: true, detail: expect.any(Object) });
    expect(queue.counts()).toMatchObject({ publishing: 0, dead: 1 });
    expect(queue.recover().publishing).toBe(0);
    const view = readQueueView(join(dir, "queue.db"));
    expect(view.jobs[0]).toMatchObject({
      status: "dead", error: "publication_refused:http_4xx:422", publicationUncertain: false, canRetry: true,
    });
    // Nothing was posted: another delivery may publish the same revision...
    queue.enqueue("d2", event, true);
    const other = queue.claimNext()!;
    expect(other).toMatchObject({ deliveryId: "d2" });
    expect(other.id).not.toBe(job.id);
    queue.markPublishing(other.id, "octo/demo#1@head:base");
    expect(queue.complete(other.id, "published")).toBe(true);
    // ...and so may the refused job itself, retried by an administrator.
    expect(queue.retry(job.id)).toEqual({ ok: true, previous: "dead" });
    const again = queue.claimNext()!;
    expect(again).toMatchObject({ id: job.id, deliveryId: "d1", attempts: 1 });
    queue.markPublishing(again.id, "octo/demo#1@head:base");
  });

  test("a refused publication for permissions or a missing PR is not retried by itself", () => {
    for (const [status, category] of [[401, "github_auth"], [403, "github_auth"], [404, "github_not_found"]] as const) {
      queue.enqueue(`d${status}`, event, true);
      const job = queue.claimNext()!;
      queue.markPublishing(job.id, `key${status}`);
      expect(queue.fail(job.id, new PublicationRefusedError(status, "refused"))).toMatchObject({ dead: true, category });
    }
    expect(queue.counts()).toMatchObject({ publishing: 0, dead: 3 });
  });

  test("a rate-limited publication is retried after the delay GitHub asks for", () => {
    queue.enqueue("d1", event, true);
    const job = queue.claimNext()!;
    queue.markPublishing(job.id, "octo/demo#1@head:base");
    const before = Date.now();
    const error = new PublicationRefusedError(403, "GitHub review failed: secondary rate limit", { "retry-after": "60" });
    expect(queue.fail(job.id, error)).toEqual({ retry: true, dead: false, category: "rate_limit", refused: true, detail: expect.any(Object) });
    const [view] = readQueueView(join(dir, "queue.db")).jobs;
    expect(view).toMatchObject({ status: "pending", error: "publication_refused:rate_limit:403", canCancel: true });
    expect(view!.nextAttemptAt!).toBeGreaterThanOrEqual(before + 60_000);
    expect(queue.recover().publishing).toBe(0);
  });

  test("a failed publication with an unknown outcome stays in publishing", () => {
    queue.enqueue("d1", event, true);
    const job = queue.claimNext()!;
    queue.markPublishing(job.id, "octo/demo#1@head:base");
    const result = queue.fail(job.id, Object.assign(new Error("GitHub review failed: Bad Gateway"), { status: 502 }));
    expect(result).toEqual({ retry: false, dead: false, category: "http_5xx", detail: expect.any(Object) });
    expect(readQueueView(join(dir, "queue.db")).jobs[0]).toMatchObject({
      status: "publishing", error: "publishing_uncertain:http_5xx:502", canRetry: false,
    });
    expect(queue.retry(job.id)).toEqual({ ok: false, reason: "publishing" });
  });

  test("recover resets running jobs but not publishing", () => {
    queue.enqueue("d1", event, false);
    queue.enqueue("d2", event, true);
    const j1 = queue.claimNext()!;
    const j2 = queue.claimNext()!;
    queue.markPublishing(j2.id);
    const recovered = queue.recover();
    expect(recovered.running).toBe(1);
    expect(recovered.publishing).toBe(1);
    // j1 is back to pending, j2 stays publishing.
    expect(queue.counts().pending).toBe(1);
    expect(queue.counts().publishing).toBe(1);
  });

  test("parkUntilUtcMidnight decrements attempts and parks until midnight", () => {
    queue.enqueue("d1", event, false);
    const job = queue.claimNext()!;
    expect(job.attempts).toBe(1);
    queue.parkUntilUtcMidnight(job.id, "quota:day");
    expect(queue.counts().quota_wait).toBe(1);
    // The job is parked until next UTC midnight: releaseQuotaWaits won't
    // release it yet because next_attempt_at is in the future.
    expect(queue.releaseQuotaWaits()).toBe(0);
    expect(queue.counts().quota_wait).toBe(1);
    expect(queue.releaseQuotaWaits(Date.now() + 86_400_000)).toBe(1);
    expect(queue.claimNext()?.attempts).toBe(1);
  });

  test("days with model calls consume attempts until the job is retired", () => {
    queue.enqueue("spent", event, false);
    for (let attempt = 1; attempt <= 3; attempt++) {
      const job = queue.claimNext()!;
      expect(job.attempts).toBe(attempt);
      queue.parkUntilUtcMidnight(job.id, "quota:day", true);
      queue.releaseQuotaWaits(Date.now() + 86_400_000);
    }
    expect(queue.counts().dead).toBe(1);
    expect(queue.pendingCount()).toBe(0);
  });

  test("recovery retires the last interrupted attempt", () => {
    queue.enqueue("crash", event, true);
    for (let i = 1; i <= 3; i++) {
      expect(queue.claimNext()?.attempts).toBe(i);
      queue.recover();
    }
    expect(queue.counts().dead).toBe(1);
    expect(queue.pendingCount()).toBe(0);
  });

  test("an uncertain publication blocks another delivery of the revision", () => {
    queue.enqueue("first", event, true);
    queue.enqueue("second", event, true);
    const first = queue.claimNext()!;
    queue.markPublishing(first.id, "repo#1@head:base");
    queue.recover();
    const second = queue.claimNext()!;
    expect(() => queue.markPublishing(second.id, "repo#1@head:base")).toThrow();
    expect(queue.counts().publishing).toBe(1);
    expect(() => queue.markPublishing(first.id)).toThrow();
    queue.markPublishing(second.id, "repo#1@other:base");
  });

  test("exclusive worker lock protects live jobs until the worker exits", () => {
    const other = new WebhookQueue(join(dir, "queue.db"));
    const release = queue.acquireWorker();
    try {
      expect(() => other.acquireWorker()).toThrow();
    } finally {
      release();
    }
    other.acquireWorker()();
    other.close();
  });

  test("distinguishes rate-limited 403 from denied requests", () => {
    expect(categorizeError({ status: 403 }).category).toBe("github_auth");
    expect(categorizeError({ status: 403, message: "secondary rate limit" }).category).toBe("rate_limit");
    expect(categorizeError({ status: 403, response: { headers: { "x-ratelimit-remaining": "0" } } }).category).toBe("rate_limit");
  });

  test("stores the category in last_error and only a redacted detail beside it", () => {
    queue.enqueue("d1", event, false);
    const job = queue.claimNext()!;
    const secretMessage = "failed with token sk-abcdef123456789 at /home/user/secret/path";
    queue.fail(job.id, Object.assign(new Error(secretMessage), { status: 500 }));
    // The stored error should be the category label, not the raw message.
    const counts = queue.counts();
    expect(counts.pending).toBe(1);
    // Re-claim and check lastError.
    const reclaimed = queue.claimNext();
    expect(reclaimed?.lastError).toBe("http_5xx:500");
    expect(reclaimed?.lastErrorDetail).toEqual({ name: "Error", message: "failed with token [redacted] at ~/secret/path", status: 500 });
    const raw = new Database(join(dir, "queue.db"), { readonly: true });
    const text = JSON.stringify(raw.query("SELECT * FROM jobs").all());
    raw.close();
    expect(text).not.toContain("abcdef123456789");
    expect(text).not.toContain("/home");
  });

  test("keeps the detail of every failed attempt until an administrator retries the job", () => {
    queue.enqueue("d1", event, false);
    const first = queue.claimNext()!;
    const transient = queue.fail(first.id, new Error("socket hang up ghs_AbCdEf0123456789"));
    expect(transient).toMatchObject({ retry: true, category: "network", detail: { message: "socket hang up ghs_[redacted]" } });
    const second = queue.claimNext()!;
    expect(second.lastErrorDetail?.message).toBe("socket hang up ghs_[redacted]");
    const failure = reviewFailure({
      status: "error",
      reason: "No valid finding submitted",
      report: { errorCode: "invalid_submission" } as ReviewReport,
    });
    expect(queue.fail(second.id, failure)).toMatchObject({ dead: true, category: "invalid_submission" });
    // Reopened from disk, as after a restart.
    queue.close();
    queue = new WebhookQueue(join(dir, "queue.db"));
    const view = readQueueView(join(dir, "queue.db")).jobs[0]!;
    expect(view).toMatchObject({
      status: "dead",
      error: "invalid_submission",
      errorDetail: { name: "ReviewFailedError", message: "No valid finding submitted", code: "invalid_submission" },
    });
    expect(queue.retry(second.id).ok).toBe(true);
    expect(readQueueView(join(dir, "queue.db")).jobs[0]).toMatchObject({ error: null, errorDetail: null });
  });

  test("the detail goes away when last_error no longer describes a failure", () => {
    const detailOf = (id: number) => readQueueView(join(dir, "queue.db")).jobs.find((j) => j.id === id)!;
    const failOnce = (delivery: string) => {
      queue.enqueue(delivery, event, false);
      const job = queue.claimNext()!;
      queue.fail(job.id, new Error("socket hang up"));
      expect(detailOf(job.id).errorDetail).toEqual({ name: "Error", message: "socket hang up" });
      return queue.claimNext()!;
    };
    // Done after a transient failure: the category stays as a trace, the detail goes.
    const done = failOnce("d1");
    queue.complete(done.id, "dry-run");
    expect(detailOf(done.id)).toMatchObject({ status: "done", error: "network", errorDetail: null });
    // Parked by the quota or the plan.
    const parked = failOnce("d2");
    queue.parkUntilUtcMidnight(parked.id, "quota:day");
    expect(detailOf(parked.id)).toMatchObject({ status: "quota_wait", error: "quota:day", errorDetail: null });
    // Cancelled while pending after a failure.
    queue.enqueue("d3", event, false);
    const pending = queue.claimNext()!;
    queue.fail(pending.id, new Error("socket hang up"));
    expect(queue.cancel(pending.id).ok).toBe(true);
    expect(detailOf(pending.id)).toMatchObject({ status: "cancelled", error: "cancelled:admin", errorDetail: null });
    // Retired after the last attempt: an existing category keeps its detail, "interrupted" has none.
    queue.enqueue("d4", event, false);
    const last = queue.claimNext()!;
    queue.fail(last.id, new Error("socket hang up"));
    const raw = new Database(join(dir, "queue.db"));
    raw.query("UPDATE jobs SET attempts = max_attempts WHERE id = ?").run(last.id);
    raw.query("UPDATE jobs SET status = 'running', attempts = max_attempts, last_error = NULL, last_error_detail = ? WHERE id = ?")
      .run(JSON.stringify({ name: "Error", message: "old" }), done.id);
    raw.close();
    queue.recover();
    expect(detailOf(last.id)).toMatchObject({ status: "dead", error: "network", errorDetail: { message: "socket hang up" } });
    expect(detailOf(done.id)).toMatchObject({ status: "dead", error: "interrupted", errorDetail: null });
  });

  test("an uncertain publication keeps its detail too", () => {
    queue.enqueue("d1", event, true);
    const job = queue.claimNext()!;
    queue.markPublishing(job.id, "octo/demo#1@a:b");
    queue.fail(job.id, Object.assign(new Error("Bad Gateway"), { status: 502, name: "HttpError" }));
    expect(readQueueView(join(dir, "queue.db")).jobs[0]).toMatchObject({
      status: "publishing",
      error: "publishing_uncertain:http_5xx:502",
      errorDetail: { name: "HttpError", message: "Bad Gateway", status: 502 },
    });
  });
});

describe("msUntilUtcMidnight", () => {
  test("returns positive milliseconds until next UTC midnight", () => {
    const now = Date.now();
    const ms = msUntilUtcMidnight(now);
    expect(ms).toBeGreaterThan(0);
    expect(ms).toBeLessThanOrEqual(86_400_000);
  });
});

describe("nextAttemptAt", () => {
  test("backoff grows exponentially with jitter", () => {
    const now = 1_000_000;
    const first = nextAttemptAt(1, 1000, 60000, now);
    const second = nextAttemptAt(2, 1000, 60000, now);
    // Both should be >= now (jitter is 0..capped).
    expect(first).toBeGreaterThanOrEqual(now);
    expect(second).toBeGreaterThanOrEqual(now);
    // Second attempt has higher cap than first.
    expect(second - now).toBeLessThanOrEqual(2000);
    expect(first - now).toBeLessThanOrEqual(1000);
  });
});

describe("schema migration", () => {
  /** jobs table as created before admin retries and error details existed. */
  function oldQueue(path: string) {
    const db = new Database(path);
    db.exec(`
      CREATE TABLE deliveries (delivery_id TEXT PRIMARY KEY, received_at INTEGER NOT NULL, event_type TEXT NOT NULL);
      CREATE TABLE jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        delivery_id TEXT NOT NULL UNIQUE REFERENCES deliveries(delivery_id),
        event_json TEXT NOT NULL, publish INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL, next_attempt_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER, last_error TEXT,
        publication_key TEXT, result TEXT
      );
      INSERT INTO deliveries VALUES ('old', 1, 'synchronize');
    `);
    db.query(`INSERT INTO jobs (delivery_id, event_json, status, attempts, max_attempts, created_at, finished_at, last_error)
              VALUES ('old', ?, 'dead', 1, 5, 1, 2, 'unknown')`).run(JSON.stringify(event));
    db.close();
  }

  test("the dashboard reads an old file, and the webhook adds the columns without losing jobs", () => {
    const path = join(dir, "old.db");
    oldQueue(path);
    // Before the webhook restarts, the read-only view works without the column.
    expect(readQueueView(path).jobs[0]).toMatchObject({ status: "dead", error: "unknown", errorDetail: null, adminRetries: 0 });

    const migrated = new WebhookQueue(path);
    const raw = new Database(path, { readonly: true });
    const columns = (raw.query("PRAGMA table_info(jobs)").all() as { name: string }[]).map((c) => c.name);
    raw.close();
    expect(columns).toContain("admin_retries");
    expect(columns).toContain("last_error_detail");
    expect(readQueueView(path).jobs[0]).toMatchObject({ status: "dead", error: "unknown", errorDetail: null });

    // Opening it again is a no-op, and the old job behaves like any other.
    migrated.close();
    const again = new WebhookQueue(path);
    expect(again.retry(1).ok).toBe(true);
    const job = again.claimNext()!;
    expect(job.lastErrorDetail).toBeNull();
    again.fail(job.id, new Error("Command failed: git -C /home/x/m.git merge-base a b"));
    expect(readQueueView(path).jobs[0]).toMatchObject({
      error: "git",
      errorDetail: { name: "Error", message: "Command failed: git -C ~/m.git merge-base a b" },
    });
    again.close();
  });

  test("a damaged or hand-written detail is never shown as is", () => {
    queue.enqueue("d1", event, false);
    const job = queue.claimNext()!;
    queue.fail(job.id, new Error("x"));
    const raw = new Database(join(dir, "queue.db"));
    raw.query("UPDATE jobs SET last_error_detail = ? WHERE id = ?")
      .run(JSON.stringify({ name: "<b>", message: "token ghp_AbCdEf0123456789 <script>" }), job.id);
    raw.close();
    const view = readQueueView(join(dir, "queue.db")).jobs[0]!;
    expect(view.errorDetail).toEqual({ name: "Error", message: "token ghp_[redacted] <script>" });
    const broken = new Database(join(dir, "queue.db"));
    broken.query("UPDATE jobs SET last_error_detail = '{oops' WHERE id = ?").run(job.id);
    broken.close();
    expect(readQueueView(join(dir, "queue.db")).jobs[0]!.errorDetail).toBeNull();
  });
});

describe("categories of identified failures", () => {
  const gitError = (stderr: string, extra: Record<string, unknown> = {}) =>
    Object.assign(new Error(`Command failed: git -C /m.git fetch --no-tags https://github.com/o/r.git\n${stderr}`), {
      cmd: "git -C /m.git fetch --no-tags https://github.com/o/r.git",
      code: 128,
      ...extra,
    });

  test("review error codes are terminal categories of their own", () => {
    const codes: ReviewErrorCode[] = [
      "invalid_submission", "missing_submission", "invalid_verdict", "model_stopped", "repo_config", "git",
    ];
    for (const code of codes) {
      const error = reviewFailure({ status: "error", reason: "x", report: { errorCode: code } as ReviewReport });
      expect(categorizeError(error)).toEqual({ category: code });
      expect(isTransientCategory(code)).toBe(false);
    }
    // A Git object missing before the review, without any report.
    expect(categorizeError(reviewFailure({ status: "error", reason: "head object unavailable", errorCode: "git" })))
      .toEqual({ category: "git" });
  });

  test("a failed Git command is transient only when the link broke", () => {
    expect(categorizeError(gitError("fatal: not a valid object name"))).toEqual({ category: "git" });
    expect(categorizeError(gitError("fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host")))
      .toEqual({ category: "network" });
    expect(categorizeError(gitError("", { killed: true, signal: "SIGTERM", code: null }))).toEqual({ category: "timeout" });
    expect(categorizeError(gitError("remote: Repository not found.\nfatal: repository 'https://github.com/o/r.git/' not found")))
      .toEqual({ category: "github_not_found" });
    expect(categorizeError(gitError("fatal: could not read Username for 'https://github.com'")))
      .toEqual({ category: "github_auth" });
    expect(categorizeError(new Error("git cat-file exited with code 128"))).toEqual({ category: "git" });
    expect(isTransientCategory("git")).toBe(false);
  });

  test("only Git's stderr decides, never the PR number, the repository or the mirror path", () => {
    /** The execFile error of the real fetch in pr.ts, with its refspecs. */
    const fetchError = (number: number, stderr: string, mirror = "/srv/cache/octo/demo.git", repo = "octo/demo") => {
      const cmd = `git -C ${mirror} fetch --no-tags https://github.com/${repo}.git ` +
        `+refs/pull/${number}/head:refs/ntreview/pr-${number}-head +refs/heads/main:refs/ntreview/pr-${number}-base`;
      return Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), { cmd, code: 128, killed: false, signal: null, stderr });
    };
    for (const number of [429, 500, 502, 512]) {
      expect(categorizeError(fetchError(number, "fatal: could not read Username for 'https://github.com': terminal prompts disabled")))
        .toEqual({ category: "github_auth" });
      expect(categorizeError(fetchError(number, "remote: Repository not found.\nfatal: repository 'https://github.com/octo/demo.git/' not found")))
        .toEqual({ category: "github_not_found" });
      expect(categorizeError(fetchError(number, "fatal: couldn't find remote ref refs/pull/1/head"))).toEqual({ category: "git" });
      expect(categorizeError(fetchError(number, "fatal: unable to access 'https://github.com/octo/demo.git/': Could not resolve host")))
        .toEqual({ category: "network" });
    }
    for (const [mirror, repo] of [
      ["/srv/network-cache/octo/demo.git", "octo/demo"],
      ["/srv/cache/timeout/socket.git", "timeout/socket"],
      ["/srv/cache/octo/rate-limit-unauthorized.git", "octo/rate-limit-unauthorized"],
    ] as const) {
      expect(categorizeError(fetchError(7, "fatal: bad object 1234", mirror, repo))).toEqual({ category: "git" });
    }
    expect(categorizeError(fetchError(7, "fatal: Authentication failed for 'https://github.com/octo/demo.git/'")))
      .toEqual({ category: "github_auth" });
    expect(categorizeError(fetchError(7, "fatal: write error: No space left on device"))).toEqual({ category: "filesystem" });
    // Without a stderr property, the lines after the command line are stderr.
    const merge = Object.assign(new Error("Command failed: git -C /srv/timeout/m.git merge-base 429 512\n"), { code: 1 });
    expect(categorizeError(merge)).toEqual({ category: "git" });
  });

  test("a lost link or a rate limit is retried, a refusal is not", () => {
    const fetchError = (stderr: string) => {
      const cmd = "git -C /srv/cache/octo/demo.git fetch --no-tags https://github.com/octo/demo.git +refs/pull/7/head:x";
      return Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), { cmd, code: 128, killed: false, stderr });
    };
    const table: [string, string, boolean][] = [
      ["error: RPC failed; HTTP 429 curl 22 The requested URL returned error: 429", "http_429", true],
      ["fatal: unable to access 'u': The requested URL returned error: 429", "http_429", true],
      ["remote: API rate limit exceeded\nfatal: unable to access 'u': The requested URL returned error: 403", "rate_limit", true],
      ["ssh: connect to host github.com port 22: Network is unreachable", "network", true],
      ["fatal: unable to access 'u': The requested URL returned error: 408", "network", true],
      ["error: RPC failed; curl 92 HTTP/2 stream 5 was not closed cleanly", "network", true],
      ["error: RPC failed; curl 18 transfer closed with outstanding read data remaining", "network", true],
      ["fetch-pack: unexpected disconnect while reading sideband packet", "network", true],
      ["fatal: unable to access 'u': The requested URL returned error: 502", "network", true],
      ["fatal: unable to access 'u': The requested URL returned error: 403", "github_auth", false],
      ["fatal: Authentication failed for 'https://github.com/octo/demo.git/'", "github_auth", false],
      ["remote: Repository not found.", "github_not_found", false],
      ["fatal: couldn't find remote ref refs/pull/7/head", "git", false],
    ];
    // An empty stderr property: the lines after the command line are read instead.
    const empty = Object.assign(fetchError(""), {
      message: "Command failed: git fetch u\nfatal: unable to access 'u': Could not resolve host: github.com",
    });
    expect(categorizeError(empty)).toEqual({ category: "network" });
    // An aborted Git command is a timeout, as before.
    const aborted = Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR", cmd: "git -C m fetch" });
    expect(categorizeError(aborted)).toEqual({ category: "timeout" });
    for (const [stderr, category, transient] of table) {
      const actual = categorizeError(fetchError(stderr)).category;
      expect([stderr, actual, isTransientCategory(actual)]).toEqual([stderr, category, transient]);
    }
  });

  test("Git runs in the C locale, so its stderr can be read", async () => {
    expect(gitEnv({ LC_ALL: "fr_FR.UTF-8", LANG: "fr_FR.UTF-8", GIT_TERMINAL_PROMPT: "0" }))
      .toMatchObject({ LC_ALL: "C", LANG: "C", GIT_TERMINAL_PROMPT: "0" });
    const saved = { LC_ALL: process.env.LC_ALL, LANG: process.env.LANG };
    process.env.LC_ALL = "fr_FR.UTF-8";
    process.env.LANG = "fr_FR.UTF-8";
    try {
      expect(gitEnv()).toMatchObject({ LC_ALL: "C", LANG: "C" });
      const run = promisify(execFile);
      const error = await run("git", ["-C", join(dir, "missing"), "status"], { env: gitEnv() }).catch((e: Error) => e);
      expect(String((error as { stderr?: unknown }).stderr)).toMatch(/^fatal: cannot change to .*No such file or directory/);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("the kind of the cause names protocol, JSON and file system errors", () => {
    const failed = (cause: unknown) => Object.assign(new Error("Review session failed (m): oops"), { name: "ReviewFailedError", cause });
    expect(categorizeError(failed({ name: "RequestError", code: -32603 }))).toEqual({ category: "acp_protocol" });
    expect(categorizeError(failed({ name: "SyntaxError" }))).toEqual({ category: "parse_error" });
    expect(categorizeError(failed({ name: "Error", code: "ENOSPC" }))).toEqual({ category: "filesystem" });
    expect(categorizeError(failed({ name: "Error" }))).toEqual({ category: "review_failed" });
    expect(categorizeError(new SyntaxError("Unexpected token"))).toEqual({ category: "parse_error" });
    // An Octokit RequestError is not a Vibe protocol error.
    expect(categorizeError(Object.assign(new Error("Not modified"), { name: "RequestError", status: 304 })))
      .toEqual({ category: "unknown" });
    expect(categorizeError(Object.assign(new Error("EACCES: permission denied, open '/x'"), { code: "EACCES" })))
      .toEqual({ category: "filesystem" });
    for (const category of ["acp_protocol", "parse_error", "filesystem", "review_failed"] as const) {
      expect(isTransientCategory(category)).toBe(false);
    }
  });

  test("existing categories keep winning over the new ones", () => {
    const failed = (message: string, cause?: unknown) =>
      Object.assign(new Error(message), { name: "ReviewFailedError", ...(cause ? { cause } : {}) });
    expect(categorizeError(failed("Review session failed (m): ACP connection closed (vibe-acp exited with code 1)")))
      .toEqual({ category: "vibe_acp" });
    expect(categorizeError(failed("Review session failed (m): Session stopped: cancelled"))).toEqual({ category: "vibe_acp" });
    expect(categorizeError(failed("Review session failed (m): rate limit reached", { name: "RequestError", code: -32000 })))
      .toEqual({ category: "rate_limit" });
    expect(categorizeError(failed("Unexpected ACP model: x"))).toEqual({ category: "terminal" });
    expect(categorizeError(gitError("fatal: early eof", { status: 500 }))).toEqual({ category: "http_5xx", status: 500 });
    // Nothing identifies these.
    expect(categorizeError(new Error("Bad repository name: x"))).toEqual({ category: "unknown" });
    expect(categorizeError("thrown string")).toEqual({ category: "unknown" });
  });
});
