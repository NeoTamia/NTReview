// Read-only, sanitized view of the webhook queue for the dashboard. Opens the
// SQLite file read-only (never creates it), returns a bounded list and only
// whitelisted fields: repository, PR number, action, short SHA, status,
// attempts, dates, the compact error category and the redacted detail of the
// last failed attempt. The stored event payload is parsed only to extract those
// fields; it is never returned as is. The detail is validated, redacted and
// bounded again on read (error-detail.ts) and stays untrusted text for the
// page. Unknown or unexpected values are replaced by neutral placeholders.
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import type { JobStatus } from "./queue.ts";
import { MAX_ADMIN_RETRIES } from "./queue.ts";
import { parseErrorDetail, type ErrorDetail } from "./error-detail.ts";

export interface JobView {
  id: number;
  repo: string | null;
  number: number | null;
  action: "opened" | "synchronize" | "ready_for_review" | "deep" | "rerun" | "feedback" | null;
  headSha: string | null;
  publish: boolean;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  adminRetries: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  nextAttemptAt: number | null;
  error: string | null;
  /** Name, redacted message, code and HTTP status of the last failed attempt. */
  errorDetail: ErrorDetail | null;
  result: string | null;
  /** Allowed administrative actions, computed from the stored state. */
  canCancel: boolean;
  canRetry: boolean;
  /** Publication started: outcome uncertain, must be checked on GitHub. */
  publicationUncertain: boolean;
}

export interface QueueView {
  available: boolean;
  counts: Record<JobStatus, number>;
  jobs: JobView[];
  limit: number;
}

const STATUSES: JobStatus[] = ["pending", "running", "publishing", "done", "dead", "quota_wait", "cancelled"];
const ACTIONS = new Set(["opened", "synchronize", "ready_for_review", "deep", "rerun", "feedback"]);
const LABEL = /^[a-z0-9_:.-]{1,64}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

export const MAX_QUEUE_VIEW = 200;

export function isJobStatus(value: string): value is JobStatus {
  return (STATUSES as string[]).includes(value);
}

function emptyCounts(): Record<JobStatus, number> {
  return Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<JobStatus, number>;
}

function label(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === "string" && LABEL.test(value) ? value : "unknown";
}

function eventFields(raw: unknown): Pick<JobView, "repo" | "number" | "action" | "headSha"> {
  const none = { repo: null, number: null, action: null, headSha: null };
  if (typeof raw !== "string" || raw.length > 64_000) return none;
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return none;
  }
  if (!event || typeof event !== "object") return none;
  const repo = typeof event.repoFullName === "string" && REPO.test(event.repoFullName) ? event.repoFullName : null;
  const number = Number.isSafeInteger(event.number) && (event.number as number) > 0 ? (event.number as number) : null;
  const action = typeof event.action === "string" && ACTIONS.has(event.action)
    ? (event.action as JobView["action"])
    : null;
  const headSha = typeof event.headSha === "string" && /^[0-9a-f]{40}$/.test(event.headSha)
    ? event.headSha.slice(0, 12)
    : null;
  return { repo, number, action, headSha };
}

/** Read a bounded, sanitized snapshot of the queue. Never writes. */
export function readQueueView(
  path: string,
  options: { status?: JobStatus; limit?: number } = {},
): QueueView {
  const limit = Math.min(Math.max(1, Math.floor(options.limit ?? 50)), MAX_QUEUE_VIEW);
  if (!existsSync(path)) return { available: false, counts: emptyCounts(), jobs: [], limit };
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    const columns = new Set(
      (db.query("PRAGMA table_info(jobs)").all() as { name: string }[]).map((c) => c.name),
    );
    if (!columns.has("status")) return { available: false, counts: emptyCounts(), jobs: [], limit };
    const counts = emptyCounts();
    for (const row of db.query("SELECT status, COUNT(*) AS n FROM jobs GROUP BY status").all() as {
      status: string;
      n: number;
    }[]) {
      if (isJobStatus(row.status)) counts[row.status] = row.n;
    }
    const retries = columns.has("admin_retries") ? "admin_retries" : "0 AS admin_retries";
    // Absent until the webhook has migrated the file.
    const detail = columns.has("last_error_detail") ? "last_error_detail" : "NULL AS last_error_detail";
    const sql = `SELECT id, event_json, publish, status, attempts, max_attempts, ${retries},
                 next_attempt_at, created_at, started_at, finished_at, last_error, ${detail},
                 publication_key, result
                 FROM jobs ${options.status ? "WHERE status = ?" : ""} ORDER BY id DESC LIMIT ?`;
    const rows = (options.status
      ? db.query(sql).all(options.status, limit)
      : db.query(sql).all(limit)) as Record<string, unknown>[];
    const jobs: JobView[] = [];
    for (const row of rows) {
      const status = String(row.status);
      if (!isJobStatus(status)) continue;
      const published = row.publication_key !== null || status === "publishing";
      const adminRetries = Number(row.admin_retries) || 0;
      const nextAttemptAt = Number(row.next_attempt_at) || 0;
      jobs.push({
        id: Number(row.id),
        ...eventFields(row.event_json),
        publish: row.publish === 1,
        status,
        attempts: Number(row.attempts) || 0,
        maxAttempts: Number(row.max_attempts) || 0,
        adminRetries,
        createdAt: Number(row.created_at) || 0,
        startedAt: row.started_at === null ? null : Number(row.started_at),
        finishedAt: row.finished_at === null ? null : Number(row.finished_at),
        nextAttemptAt: (status === "pending" || status === "quota_wait") && nextAttemptAt > 0 ? nextAttemptAt : null,
        error: label(row.last_error),
        errorDetail: parseErrorDetail(row.last_error_detail),
        result: label(row.result),
        canCancel: !published && (status === "pending" || status === "running" || status === "quota_wait"),
        canRetry: !published && (status === "dead" || status === "cancelled") && adminRetries < MAX_ADMIN_RETRIES,
        publicationUncertain: status === "publishing",
      });
    }
    return { available: true, counts, jobs, limit };
  } finally {
    db.close();
  }
}

/** Single job state for validating a mutation request. */
export function readJobState(path: string, id: number): { status: JobStatus; published: boolean } | null {
  if (!existsSync(path)) return null;
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    const row = db.query("SELECT status, publication_key FROM jobs WHERE id = ?").get(id) as
      | { status: string; publication_key: string | null }
      | null;
    if (!row || !isJobStatus(row.status)) return null;
    return { status: row.status, published: row.publication_key !== null || row.status === "publishing" };
  } finally {
    db.close();
  }
}

/** Dashboard totals contain no review text, user identities or raw payloads. */
export function discussionStats(path: string | null) {
  if (!path || !existsSync(path)) return null;
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    return db.query(`SELECT count(*) AS threads, coalesce(sum(up),0) AS up,
      coalesce(sum(down),0) AS down, count(lesson) AS verified, count(pending_base) AS pending FROM discussions`).get();
  } catch {
    return null; // No table yet on installations predating discussion sync.
  } finally {
    db?.close();
  }
}
