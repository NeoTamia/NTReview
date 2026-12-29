// Durable webhook delivery queue backed by bun:sqlite. Replaces the in-memory
// promise chain: every accepted delivery is persisted BEFORE the 202 response,
// deduplicated by X-GitHub-Delivery, and processed by a single sequential
// worker. Interrupted jobs are recovered on startup. Transient failures retry
// with bounded exponential backoff; terminal failures are recorded and not
// retried. A 'publishing' status is persisted immediately before the GitHub
// createReview call so a crash mid-publication is never blindly reposted.
// Each failed attempt stores a compact category (last_error, read by the
// dashboard) and a separate bounded, redacted detail (last_error_detail: error
// name, message of at most 500 characters, code, HTTP status, cause; see
// error-detail.ts). No prompt text, secret or stack trace is stored.
// Administrative cancel/retry (from the dashboard, through queue-admin.ts) is
// applied here with guarded transitions: complete/fail/park only update a job
// that is still active, so a cancellation can never be overwritten, and a
// job in 'publishing' can be neither cancelled nor retried.
import { DiscussionStore } from "./discussions.ts";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { isGitFailure } from "../git.ts";
import type { ReviewErrorCode } from "../pipeline.ts";
import { describeError, parseErrorDetail, serializeErrorDetail, type ErrorDetail } from "./error-detail.ts";
import type { PullRequestEvent } from "./webhook.ts";

export type JobStatus =
  | "pending"
  | "running"
  | "publishing"
  | "done"
  | "dead"
  | "quota_wait"
  | "cancelled";

export interface QueuedJob {
  id: number;
  deliveryId: string;
  event: PullRequestEvent;
  publish: boolean;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  lastError: string | null;
  /**
   * Redacted detail of the last failed attempt, null when none was recorded.
   * Cleared when the job completes, is cancelled, parked or retried by hand.
   */
  lastErrorDetail: ErrorDetail | null;
  result: string | null;
  adminRetries: number;
}

/** Outcome of an administrative action, as a compact reason code. */
export type AdminOutcome =
  | { ok: true; previous: JobStatus }
  | { ok: false; reason: "not_found" | "publishing" | "not_cancellable" | "not_retryable" | "retry_limit" };

/** Maximum number of manual retries per job. */
export const MAX_ADMIN_RETRIES = 10;

export interface QueueOptions {
  /** Maximum delivery attempts before a job is marked dead. Default 5. */
  maxAttempts?: number;
  /** Base backoff in ms. Default 1000. Doubles each attempt, capped at 60s. */
  baseBackoffMs?: number;
  /** Maximum backoff in ms. Default 60000. */
  maxBackoffMs?: number;
}

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;

/** Error category for compact, safe persistence. */
export type ErrorCategory =
  | "network"
  | "http_429"
  | "http_5xx"
  | "http_4xx"
  | "github_auth"
  | "github_not_found"
  | "vibe_acp"
  | "timeout"
  | "rate_limit"
  | "quota_exhausted"
  | ReviewErrorCode
  | "terminal"
  | "acp_protocol"
  | "parse_error"
  | "filesystem"
  | "review_failed"
  | "unknown";

/**
 * Terminal review outcomes. A new job would start again from the first session
 * and most likely stop at the same point, at full price: an administrator or a
 * new push decides. The type check keeps the list complete.
 */
const REVIEW_STOPS: Record<ReviewErrorCode, true> = {
  diff_too_large: true,
  session_timeout: true,
  review_deadline: true,
  invalid_submission: true,
  missing_submission: true,
  invalid_verdict: true,
  model_stopped: true,
  repo_config: true,
  git: true,
};

/** File system errno codes: the disk, a permission or a missing path. */
const FS_CODES = new Set([
  "ENOENT", "EACCES", "EPERM", "ENOSPC", "EROFS", "EEXIST", "EISDIR", "ENOTDIR", "ENOTEMPTY",
  "EMFILE", "ENFILE", "EBUSY", "EDQUOT", "EIO",
]);

/**
 * What Git wrote on stderr, without the command line: the mirror path, the
 * repository name and the refspecs (refs/pull/429/head) must not decide.
 */
function gitStderr(error: Error): string {
  const stderr = (error as { stderr?: unknown }).stderr;
  if (typeof stderr === "string" && stderr.trim()) return stderr;
  if (Buffer.isBuffer(stderr) && stderr.length) return stderr.toString("utf8");
  // execFile puts "Command failed: <command line>" on the first line, then stderr.
  return /^Command failed: /.test(error.message) ? error.message.split("\n").slice(1).join("\n") : "";
}

/**
 * Failed Git command outside the review (fetch, merge-base): a lost link or a
 * rate limit is transient, a refused access or a missing repository is not.
 * Only stderr is read, in English: Git runs with LC_ALL=C (gitEnv).
 */
function gitCategory(error: Error): ErrorCategory {
  const stderr = gitStderr(error).toLowerCase();
  // A rate limit comes with a 403: it is tested before the refused access.
  if (/rate limit/.test(stderr)) return "rate_limit";
  if (/returned error: 429/.test(stderr)) return "http_429";
  if (/returned error: 40[13]|authentication failed|could not read username/.test(stderr)) return "github_auth";
  if (/returned error: 404|repository '[^']*' not found|repository not found/.test(stderr)) return "github_not_found";
  const { killed, code } = error as { killed?: unknown; code?: unknown };
  if (killed === true || error.name === "AbortError" || code === "ABORT_ERR") return "timeout";
  if (/could not resolve host|unable to access|failed to connect|connection (timed out|refused|reset)|operation timed out|early eof|remote end hung up|unexpected disconnect|network is unreachable|rpc failed|\b(tls|ssl|gnutls)\b|returned error: (408|5\d\d)/.test(stderr)) {
    return "network";
  }
  if (/no space left on device|read-only file system|disk quota exceeded/.test(stderr)) return "filesystem";
  return "git";
}

/**
 * Category from the kind of error, for what the message heuristics do not
 * recognize. A failed review carries the class name and code of its cause.
 */
function causeCategory(error: Error): ErrorCategory | undefined {
  const review = error.name === "ReviewFailedError";
  const cause = (review ? error.cause : error) as { name?: unknown; code?: unknown } | undefined;
  // Only the review cause: Octokit names its own errors RequestError too.
  if (review && cause?.name === "RequestError") return "acp_protocol";
  if (cause?.name === "SyntaxError") return "parse_error";
  if (typeof cause?.code === "string" && FS_CODES.has(cause.code)) return "filesystem";
  return review ? "review_failed" : undefined;
}

/**
 * Classify an error into a compact category. Reads error.status (Octokit
 * errors carry it), the review errorCode and Git's stderr for a failed Git
 * command before the message heuristics, then the kind of error (JSON-RPC,
 * JSON, file system, failed review). "unknown" is left for a thrown value
 * nothing identifies.
 */
export function categorizeError(error: unknown): { category: ErrorCategory; status?: number } {
  // Octokit / RequestError carries a numeric status.
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = (error as { status: unknown }).status;
    if (typeof status === "number") {
      if (status === 429) return { category: "http_429", status };
      if (status === 403) {
        const { message, response } = error as {
          message?: string;
          response?: { headers?: Record<string, string> };
        };
        const headers = response?.headers;
        if (/rate limit|secondary rate/i.test(message ?? "") ||
          headers?.["x-ratelimit-remaining"] === "0" || headers?.["retry-after"]) {
          return { category: "rate_limit", status };
        }
      }
      if (status === 401 || status === 403) return { category: "github_auth", status };
      if (status === 404) return { category: "github_not_found", status };
      if (status >= 500) return { category: "http_5xx", status };
      if (status >= 400) return { category: "http_4xx", status };
    }
  }
  if (!(error instanceof Error)) return { category: "unknown" };
  // Set from ReviewReport.errorCode: the message may quote reviewed content.
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && Object.hasOwn(REVIEW_STOPS, code)) return { category: code as ReviewErrorCode };
  // Before the message heuristics: the command line holds paths and PR numbers.
  if (isGitFailure(error)) return { category: gitCategory(error) };
  const msg = error.message.toLowerCase();
  if (error.name === "QuotaExceededError" || msg.includes("quota exhausted")) {
    return { category: "quota_exhausted" };
  }
  if (msg.includes("rate limit") || msg.includes("secondary rate")) {
    return { category: "rate_limit" };
  }
  if (/unauthori[sz]ed|authentication|invalid credentials|quota exceeded|model not found|unexpected acp model/.test(msg)) {
    return { category: "terminal" };
  }
  if (/acp connection|session stopped: (cancelled|max_turn_requests)|vibe.*(unavailable|connection)/.test(msg)) {
    return { category: "vibe_acp" };
  }
  if (msg.includes("timeout") || msg.includes("etimedout") || msg.includes("aborted")) {
    return { category: "timeout" };
  }
  if (
    msg.includes("econnrefused") ||
    msg.includes("econnreset") ||
    msg.includes("enotfound") ||
    msg.includes("epipe") ||
    msg.includes("network") ||
    msg.includes("socket")
  ) {
    return { category: "network" };
  }
  if (/\b429\b/.test(msg)) return { category: "http_429" };
  if (/\b5\d\d\b/.test(msg)) return { category: "http_5xx" };
  return { category: causeCategory(error) ?? "unknown" };
}

/**
 * GitHub refused the createReview call (400, 401, 403, 404, 422 or 429): the
 * review was refused as a whole, so nothing was posted. Carries the HTTP status and the rate limit
 * headers for categorizeError and the backoff.
 */
export class PublicationRefusedError extends Error {
  readonly response?: { headers: Record<string, string> };

  constructor(readonly status: number, message: string, headers?: Record<string, string>) {
    super(message);
    this.name = "PublicationRefusedError";
    if (headers) this.response = { headers };
  }
}

/** Transient categories are retried; the rest are terminal. */
const TRANSIENT_CATEGORIES = new Set<ErrorCategory>([
  "network",
  "http_429",
  "http_5xx",
  "vibe_acp",
  "timeout",
  "rate_limit",
]);

export function isTransientCategory(category: ErrorCategory): boolean {
  return TRANSIENT_CATEGORIES.has(category);
}

/** Format a compact error label for persistence: category + optional status. */
export function errorLabel(category: ErrorCategory, status?: number): string {
  return status !== undefined ? `${category}:${status}` : category;
}

/** Compute the next attempt timestamp with exponential backoff + full jitter. */
export function nextAttemptAt(
  attempts: number,
  baseMs: number,
  maxMs: number,
  now: number,
): number {
  const exponential = baseMs * Math.pow(2, attempts - 1);
  const capped = Math.min(exponential, maxMs);
  const jitter = Math.floor(Math.random() * (capped + 1));
  return now + jitter;
}

/** Milliseconds until the next UTC midnight (for quota daily reset). */
export function msUntilUtcMidnight(now: number = Date.now()): number {
  const d = new Date(now);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0);
  return next - now;
}

export class WebhookQueue {
  private readonly db: Database;
  readonly discussions: DiscussionStore;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;

  constructor(private readonly dbPath: string, options: QueueOptions = {}) {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new Database(dbPath);
    this.db.exec("PRAGMA busy_timeout = 5000");
    // The dashboard opens this file read-only from a sandbox without write
    // access to the cache. WAL would require it to create -shm/-wal files.
    this.db.exec("PRAGMA journal_mode = DELETE");
    // The 'publishing' marker must be on disk before the GitHub call: FULL
    // syncs every commit. It is SQLite's default, stated here so that a build
    // with another default cannot weaken the protection against duplicates.
    this.db.exec("PRAGMA synchronous = FULL");
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.migrate();
    this.discussions = new DiscussionStore(this.db);
  }

  // Separate SQLite file so the OS releases ownership on process death
  // without holding a transaction on the delivery database during reviews.
  acquireWorker(): () => void {
    const lock = new Database(this.dbPath === ":memory:" ? ":memory:" : this.dbPath + ".worker");
    try {
      lock.exec("BEGIN EXCLUSIVE");
      return () => lock.close();
    } catch (cause) {
      lock.close();
      throw new Error("Cannot acquire exclusive webhook worker lock", { cause });
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS deliveries (
        delivery_id TEXT PRIMARY KEY,
        received_at INTEGER NOT NULL,
        event_type TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        delivery_id TEXT NOT NULL UNIQUE REFERENCES deliveries(delivery_id),
        event_json TEXT NOT NULL,
        publish INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        last_error TEXT,
        publication_key TEXT,
        result TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_publication
        ON jobs(publication_key) WHERE status = 'publishing';
      CREATE INDEX IF NOT EXISTS idx_jobs_status_next
        ON jobs(status, next_attempt_at);
    `);
    const columns = this.db.query("PRAGMA table_info(jobs)").all() as { name: string }[];
    if (!columns.some((c) => c.name === "feedback_id")) {
      this.db.exec("ALTER TABLE jobs ADD COLUMN feedback_id INTEGER");
    }
    if (!columns.some((c) => c.name === "feedback_retry_at")) {
      this.db.exec("ALTER TABLE jobs ADD COLUMN feedback_retry_at INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.some((c) => c.name === "admin_retries")) {
      this.db.exec("ALTER TABLE jobs ADD COLUMN admin_retries INTEGER NOT NULL DEFAULT 0");
    }
    // Added later: older files get the column, their earlier failures stay without detail.
    if (!columns.some((c) => c.name === "last_error_detail")) {
      this.db.exec("ALTER TABLE jobs ADD COLUMN last_error_detail TEXT");
    }
  }

  /**
   * Enqueue a delivery. Deduplicates by delivery_id: returns false if this
   * delivery was already recorded. The job captures the publish mode at
   * enqueue time so a later config change does not retroactively publish a
   * dry-run job (or vice versa).
   */
  enqueue(deliveryId: string, event: PullRequestEvent, publish: boolean): boolean {
    const now = Date.now();
    const tx = this.db.transaction(() => {
      const existing = this.db
        .query("SELECT delivery_id FROM deliveries WHERE delivery_id = ?")
        .get(deliveryId);
      if (existing) return false;
      this.db
        .query("INSERT INTO deliveries (delivery_id, received_at, event_type) VALUES (?, ?, ?)")
        .run(deliveryId, now, event.action);
      this.db
        .query(
          `INSERT INTO jobs (delivery_id, event_json, publish, max_attempts, created_at, next_attempt_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(deliveryId, JSON.stringify(event), publish ? 1 : 0, this.maxAttempts, now, now);
      return true;
    });
    return tx();
  }

  /**
   * Record a delivery without creating a job. Used for bot-authored PRs that
   * are skipped: the delivery is deduplicated but no review job is enqueued.
   * Returns false if this delivery was already recorded.
   */
  recordSkippedDelivery(deliveryId: string, eventType: string): boolean {
    const tx = this.db.transaction(() => {
      const existing = this.db
        .query("SELECT delivery_id FROM deliveries WHERE delivery_id = ?")
        .get(deliveryId);
      if (existing) return false;
      this.db
        .query("INSERT INTO deliveries (delivery_id, received_at, event_type) VALUES (?, ?, ?)")
        .run(deliveryId, Date.now(), eventType);
      return true;
    });
    return tx();
  }

  /** Last inline publication per PR, from accepted, signed deliveries only. */
  discussionTargets() {
    return this.db.query<{id:number; event_json:string},[]>(`
      SELECT max(id) AS id, event_json FROM jobs
      WHERE publish=1 AND status='done' AND result='published'
      GROUP BY json_extract(event_json,'$.repoFullName'), json_extract(event_json,'$.number')
      ORDER BY id DESC`).all().map(row => ({ id: row.id, target: JSON.parse(row.event_json) as PullRequestEvent }));
  }

  /**
   * Atomically claim the next pending job whose backoff has elapsed.
   * Uses UPDATE ... RETURNING so the caller sees the post-update row
   * (attempts already incremented, status 'running'). Jobs that have
   * exhausted their attempts are skipped (left for dead-letter handling).
   */
  claimNext(): QueuedJob | null {
    const now = Date.now();
    const row = this.db
      .query(
        `UPDATE jobs SET status = 'running', started_at = ?, attempts = attempts + 1
         WHERE id = (
           SELECT id FROM jobs
           WHERE status = 'pending' AND next_attempt_at <= ? AND attempts < max_attempts
           ORDER BY created_at, id LIMIT 1
         )
         RETURNING *`,
      )
      .get(now, now) as Record<string, unknown> | null;
    return row ? this.rowToJob(row) : null;
  }

  /**
   * Persist the 'publishing' status immediately before the GitHub
   * createReview call. On recovery, jobs in 'publishing' are NOT automatically
   * re-run - the publication outcome is uncertain and a blind repost could
   * duplicate comments. They are surfaced for manual resolution.
   */
  markPublishing(jobId: number, revision?: string): void {
    const result = this.db
      .query(`UPDATE OR IGNORE jobs SET status = 'publishing', publication_key = ?
              WHERE id = ? AND status = 'running'`)
      .run(revision ?? null, jobId);
    if (!result.changes) throw new Error("Inactive job or unresolved publication for this revision");
  }

  /**
   * Mark a job as successfully completed. Only an active job is updated: a
   * job cancelled (or retried) while the worker was busy keeps its status.
   * Returns false when the job was no longer active.
   */
  complete(jobId: number, result: string): boolean {
    return this.db
      .query(`UPDATE jobs SET status = 'done', finished_at = ?, result = ?, last_error_detail = NULL
              WHERE id = ? AND status IN ('running', 'publishing')`)
      .run(Date.now(), result, jobId).changes === 1;
  }

  job(id: number | string): QueuedJob | null {
    const row = this.db.query(typeof id === "number" ? "SELECT * FROM jobs WHERE id = ?" : "SELECT * FROM jobs WHERE delivery_id = ?")
      .get(id) as Record<string, unknown> | null;
    return row ? this.rowToJob(row) : null;
  }

  /** A zero records the intent to post. Never retry a POST with an unknown outcome. */
  feedback(id: number): { commentId: number | null; retryAt: number } {
    return this.db.query("SELECT feedback_id AS commentId, feedback_retry_at AS retryAt FROM jobs WHERE id = ?")
      .get(id) as { commentId: number | null; retryAt: number };
  }

  reserveFeedback(id: number): boolean {
    return this.db.query(`UPDATE jobs SET feedback_id = 0 WHERE id = ? AND feedback_id IS NULL
      AND feedback_retry_at <= ? AND publish = 1`).run(id, Date.now()).changes === 1;
  }

  releaseFeedback(id: number, retryAt: number): void {
    this.db.query("UPDATE jobs SET feedback_id = NULL, feedback_retry_at = ? WHERE id = ? AND feedback_id = 0")
      .run(retryAt, id);
  }

  recordFeedback(id: number, commentId: number): void {
    this.db.query("UPDATE jobs SET feedback_id = ? WHERE id = ? AND feedback_id = 0").run(commentId, id);
  }

  /** Current status of a job, or null if unknown. */
  status(jobId: number): JobStatus | null {
    const row = this.db.query("SELECT status FROM jobs WHERE id = ?").get(jobId) as
      | { status: JobStatus }
      | null;
    return row?.status ?? null;
  }

  /**
   * Cancel a job that has not reached publication. Pending, quota-parked and
   * running jobs can be cancelled; the worker notices through status() and its
   * abort signal, and markPublishing() refuses a cancelled job. A job in
   * 'publishing' is never cancelled: the GitHub call may already have run.
   */
  cancel(jobId: number): AdminOutcome {
    return this.db.transaction((): AdminOutcome => {
      const row = this.db.query("SELECT status FROM jobs WHERE id = ?").get(jobId) as
        | { status: JobStatus }
        | null;
      if (!row) return { ok: false, reason: "not_found" };
      if (row.status === "publishing") return { ok: false, reason: "publishing" };
      const changed = this.db
        .query(`UPDATE jobs SET status = 'cancelled', finished_at = ?, last_error = 'cancelled:admin',
                last_error_detail = NULL
                WHERE id = ? AND status IN ('pending', 'running', 'quota_wait')`)
        .run(Date.now(), jobId).changes;
      return changed ? { ok: true, previous: row.status } : { ok: false, reason: "not_cancellable" };
    })();
  }

  /**
   * Re-queue a dead or cancelled job. The captured publish flag is left
   * untouched (a dry-run job never gains publication rights, and publication
   * still requires the current config). Jobs that ever reached 'publishing'
   * carry a publication key and are never retried.
   */
  retry(jobId: number): AdminOutcome {
    return this.db.transaction((): AdminOutcome => {
      const row = this.db
        .query("SELECT status, publication_key, admin_retries FROM jobs WHERE id = ?")
        .get(jobId) as { status: JobStatus; publication_key: string | null; admin_retries: number } | null;
      if (!row) return { ok: false, reason: "not_found" };
      if (row.status === "publishing" || row.publication_key !== null) {
        return { ok: false, reason: "publishing" };
      }
      if (row.status !== "dead" && row.status !== "cancelled") return { ok: false, reason: "not_retryable" };
      if (row.admin_retries >= MAX_ADMIN_RETRIES) return { ok: false, reason: "retry_limit" };
      const changed = this.db
        .query(`UPDATE jobs SET status = 'pending', attempts = 0, next_attempt_at = ?,
                started_at = NULL, finished_at = NULL, last_error = NULL, last_error_detail = NULL,
                result = NULL, admin_retries = admin_retries + 1
                WHERE id = ? AND status IN ('dead', 'cancelled') AND publication_key IS NULL`)
        .run(Date.now(), jobId).changes;
      return changed ? { ok: true, previous: row.status } : { ok: false, reason: "not_retryable" };
    })();
  }

  /**
   * Record a job failure. Transient errors schedule a retry with backoff;
   * terminal errors or exhausted attempts mark the job dead. The category (and
   * optional HTTP status) goes to last_error, the redacted detail returned
   * here to last_error_detail. It describes the last failed attempt only, and
   * is cleared whenever last_error stops describing a failure (done, cancel,
   * park, manual retry).
   * Jobs in 'publishing' status are NEVER retried: the GitHub createReview
   * outcome is uncertain and a blind repost could duplicate comments. The
   * exception is a PublicationRefusedError (nothing posted): the job then
   * follows the usual policy, with the 'publication_refused:' prefix.
   */
  fail(
    jobId: number,
    error: unknown,
  ): {
    retry: boolean;
    dead: boolean;
    category: ErrorCategory;
    detail: ErrorDetail;
    inactive?: boolean;
    refused?: boolean;
  } {
    const detail = describeError(error);
    const job = this.db.query("SELECT * FROM jobs WHERE id = ?").get(jobId) as Record<string, unknown> | null;
    if (!job) return { retry: false, dead: false, category: "unknown", detail };
    const currentStatus = job.status as JobStatus;
    // Cancelled or re-queued by an administrator while the worker was busy:
    // never overwrite that decision.
    if (currentStatus !== "running" && currentStatus !== "publishing") {
      return { retry: false, dead: false, category: categorizeError(error).category, detail, inactive: true };
    }
    const attempts = (job.attempts as number) ?? 0;
    const maxAttempts = (job.max_attempts as number) ?? this.maxAttempts;
    const { category, status } = categorizeError(error);
    const label = errorLabel(category, status);
    const storedDetail = serializeErrorDetail(detail);
    const now = Date.now();

    // A publication with an unknown outcome is never retried: the comments may
    // be on GitHub already. Only a refusal proves that nothing was posted.
    if (currentStatus === "publishing" && !(error instanceof PublicationRefusedError)) {
      this.db
        .query("UPDATE jobs SET finished_at = ?, last_error = ?, last_error_detail = ? WHERE id = ?")
        .run(now, `publishing_uncertain:${label}`, storedDetail, jobId);
      return { retry: false, dead: false, category, detail };
    }
    // A refused publication leaves 'publishing' and its key: the revision may
    // be published again, by this job or another one.
    const refused = currentStatus === "publishing";
    const stored = refused ? `publication_refused:${label}` : label;

    if (!isTransientCategory(category) || attempts >= maxAttempts) {
      this.db
        .query(`UPDATE jobs SET status = 'dead', finished_at = ?, last_error = ?, last_error_detail = ?,
                publication_key = NULL WHERE id = ? AND status = ?`)
        .run(now, stored, storedDetail, jobId, currentStatus);
      return { retry: false, dead: true, category, detail, ...(refused ? { refused } : {}) };
    }

    let next = nextAttemptAt(attempts, this.baseBackoffMs, this.maxBackoffMs, now);
    if (category === "rate_limit" || category === "http_429") {
      const headers = (error as { response?: { headers?: Record<string, string> } }).response?.headers;
      const delay = Number(headers?.["retry-after"]);
      const reset = Number(headers?.["x-ratelimit-reset"]);
      if (Number.isFinite(delay) && delay > 0) next = Math.max(next, now + delay * 1000);
      else if (headers?.["x-ratelimit-remaining"] === "0" && Number.isFinite(reset)) {
        next = Math.max(next, reset * 1000);
      }
    }
    this.db
      .query(
        `UPDATE jobs SET status = 'pending', next_attempt_at = ?, last_error = ?, last_error_detail = ?,
         publication_key = NULL WHERE id = ? AND status = ?`,
      )
      .run(next, stored, storedDetail, jobId, currentStatus);
    return { retry: true, dead: false, category, detail, ...(refused ? { refused } : {}) };
  }

  /** Refund the claim only if the daily limit blocked the first session. */
  parkUntilUtcMidnight(jobId: number, reason: string, consumed = false): void {
    const now = Date.now();
    this.parkUntil(jobId, now + msUntilUtcMidnight(now), reason, consumed);
  }

  /**
   * Park a running job until a given time (quota reset, Vibe plan renewal).
   * The claim is refunded when no model session was consumed. Only a job
   * still 'running' is parked, so an administrative cancel wins.
   */
  parkUntil(jobId: number, until: number, reason: string, consumed = false): void {
    this.db.query(
      `UPDATE jobs SET status = 'quota_wait', next_attempt_at = ?, last_error = ?, last_error_detail = NULL,
       attempts = MAX(0, attempts - ?) WHERE id = ? AND status = 'running'`,
    ).run(Math.max(until, Date.now()), reason, consumed ? 0 : 1, jobId);
    this.retireExhausted();
  }

  private retireExhausted(): void {
    this.db.query(
      `UPDATE jobs SET status = 'dead', finished_at = ?, last_error = COALESCE(last_error, 'interrupted'),
       last_error_detail = CASE WHEN last_error IS NULL THEN NULL ELSE last_error_detail END
       WHERE status IN ('running','pending','quota_wait') AND attempts >= max_attempts`,
    ).run(Date.now());
  }

  /** Re-queue quota_wait jobs whose wait has elapsed (daily reset passed). */
  releaseQuotaWaits(now = Date.now()): number {
    const result = this.db
      .query(
        "UPDATE jobs SET status = 'pending', next_attempt_at = 0 WHERE status = 'quota_wait' AND next_attempt_at <= ?",
      )
      .run(now);
    return result.changes;
  }

  /**
   * Recover jobs left in 'running' state by a previous process (crash or
   * restart). They are reset to 'pending' for immediate retry.
   * Jobs in 'publishing' are NOT touched: the GitHub createReview call may
   * have succeeded before the crash, and a blind repost would duplicate
   * comments. They remain visible in counts() for manual resolution.
   */
  recover(): { running: number; publishing: number } {
    this.retireExhausted();
    const running = this.db
      .query(
        "UPDATE jobs SET status = 'pending', started_at = NULL, next_attempt_at = 0 WHERE status = 'running'",
      )
      .run().changes;
    const publishing = this.db
      .query("SELECT COUNT(*) as n FROM jobs WHERE status = 'publishing'")
      .get() as { n: number };
    return { running, publishing: publishing.n };
  }

  /** Count jobs by status, for monitoring. */
  counts(): Record<JobStatus, number> {
    const rows = this.db.query("SELECT status, COUNT(*) as n FROM jobs GROUP BY status").all() as {
      status: JobStatus;
      n: number;
    }[];
    const counts: Record<JobStatus, number> = {
      pending: 0,
      running: 0,
      publishing: 0,
      done: 0,
      dead: 0,
      quota_wait: 0,
      cancelled: 0,
    };
    for (const row of rows) counts[row.status] = row.n;
    return counts;
  }

  /** Pending job count (including backoff-waiting and quota_wait). */
  pendingCount(): number {
    const row = this.db
      .query("SELECT COUNT(*) as n FROM jobs WHERE status IN ('pending', 'running', 'quota_wait')")
      .get() as { n: number };
    return row.n;
  }

  close(): void {
    this.db.close();
  }

  private rowToJob(row: Record<string, unknown>): QueuedJob {
    return {
      id: row.id as number,
      deliveryId: row.delivery_id as string,
      event: JSON.parse(row.event_json as string) as PullRequestEvent,
      publish: (row.publish as number) === 1,
      status: row.status as JobStatus,
      attempts: row.attempts as number,
      maxAttempts: row.max_attempts as number,
      nextAttemptAt: row.next_attempt_at as number,
      createdAt: row.created_at as number,
      startedAt: row.started_at as number | null,
      finishedAt: row.finished_at as number | null,
      lastError: row.last_error as string | null,
      lastErrorDetail: parseErrorDetail(row.last_error_detail),
      result: row.result as string | null,
      adminRetries: (row.admin_retries as number | undefined) ?? 0,
    };
  }
}
