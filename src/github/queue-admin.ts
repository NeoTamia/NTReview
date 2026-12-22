// Administrative command channel between the unprivileged dashboard and the
// webhook worker. The dashboard never writes the queue database: it appends
// cancel/retry requests to a small SQLite file in its own data directory
// (queue-admin.db). The webhook process, which owns queue.db and the worker
// lock, applies them with the guarded transitions of WebhookQueue and records
// the outcome. Every row is treated as untrusted input by the worker: the
// action, job id and age are revalidated before anything is applied, and
// requests older than the expiry are refused instead of surprising the
// operator later. Only ids, action names, timestamps and compact reason codes
// are stored; never payloads, tokens or messages.
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type AdminAction = "cancel" | "retry";
export type AdminActor = "local" | "token";
export type CommandStatus = "requested" | "applied" | "rejected" | "expired";

export interface AdminCommand {
  id: number;
  jobId: number;
  action: AdminAction;
  requestedBy: AdminActor;
  requestedAt: number;
  status: CommandStatus;
  reason: string | null;
  appliedAt: number | null;
}

/** Requests not applied within this delay are expired by the worker. */
export const COMMAND_EXPIRY_MS = 10 * 60 * 1000;
/** Maximum number of unapplied requests accepted from the dashboard. */
export const MAX_PENDING_COMMANDS = 50;
/** Rows kept after pruning (audit trail shown in the dashboard). */
const KEEP_COMMANDS = 500;

const ACTIONS = new Set<AdminAction>(["cancel", "retry"]);
const ACTORS = new Set<AdminActor>(["local", "token"]);
const REASON = /^[a-z0-9_:.-]{1,64}$/;

export class QueueAdminChannel {
  private readonly db: Database;

  /**
   * @param create When false (webhook side), the file must already exist:
   *   the worker never creates files inside the dashboard data directory.
   */
  constructor(path: string, options: { create?: boolean } = {}) {
    if (options.create === false && !existsSync(path)) {
      throw new Error("Queue admin channel not found");
    }
    if (options.create !== false) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA journal_mode = DELETE");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS commands (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id INTEGER NOT NULL,
        action TEXT NOT NULL,
        requested_by TEXT NOT NULL,
        requested_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'requested',
        reason TEXT,
        applied_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_commands_status ON commands(status, id);
    `);
  }

  /**
   * Record a request. Returns null when the same action is already waiting
   * for this job (idempotent double click) or when too many requests wait.
   */
  request(jobId: number, action: AdminAction, actor: AdminActor, now = Date.now()):
    | { ok: true; command: AdminCommand }
    | { ok: false; reason: "duplicate" | "too_many" } {
    if (!Number.isSafeInteger(jobId) || jobId < 1 || !ACTIONS.has(action) || !ACTORS.has(actor)) {
      throw new Error("Invalid admin command");
    }
    return this.db.transaction(() => {
      this.expire(now);
      this.prune();
      const duplicate = this.db
        .query("SELECT id FROM commands WHERE status = 'requested' AND job_id = ? AND action = ?")
        .get(jobId, action);
      if (duplicate) return { ok: false as const, reason: "duplicate" as const };
      const waiting = this.db
        .query("SELECT COUNT(*) AS n FROM commands WHERE status = 'requested'")
        .get() as { n: number };
      if (waiting.n >= MAX_PENDING_COMMANDS) return { ok: false as const, reason: "too_many" as const };
      const row = this.db
        .query(`INSERT INTO commands (job_id, action, requested_by, requested_at)
                VALUES (?, ?, ?, ?) RETURNING *`)
        .get(jobId, action, actor, now) as Record<string, unknown>;
      return { ok: true as const, command: toCommand(row)! };
    })();
  }

  /** Oldest unapplied requests first, bounded. */
  requested(limit = 20): AdminCommand[] {
    const rows = this.db
      .query("SELECT * FROM commands WHERE status = 'requested' ORDER BY id LIMIT ?")
      .all(Math.min(Math.max(1, limit), 100)) as Record<string, unknown>[];
    return rows.map(toCommand).filter((c): c is AdminCommand => c !== null);
  }

  /** Expire stale requests even while the webhook worker is offline. */
  expire(now = Date.now()): number {
    return this.db
      .query(`UPDATE commands SET status = 'expired', reason = 'expired', applied_at = ?
              WHERE status = 'requested' AND (requested_at < ? OR requested_at > ?)`)
      .run(now, now - COMMAND_EXPIRY_MS, now + 60_000).changes;
  }

  /** Malformed rows (unknown action, bad id) are rejected, never applied. */
  rejectMalformed(now = Date.now()): number {
    return this.db
      .query(`UPDATE commands SET status = 'rejected', reason = 'invalid', applied_at = ?
              WHERE status = 'requested' AND (action NOT IN ('cancel', 'retry')
                OR requested_by NOT IN ('local', 'token')
                OR typeof(job_id) != 'integer' OR job_id < 1
                OR typeof(requested_at) != 'integer')`)
      .run(now).changes;
  }

  resolve(id: number, status: Exclude<CommandStatus, "requested">, reason: string | null, now = Date.now()): void {
    const safeReason = reason !== null && REASON.test(reason) ? reason : reason === null ? null : "unknown";
    this.db
      .query("UPDATE commands SET status = ?, reason = ?, applied_at = ? WHERE id = ? AND status = 'requested'")
      .run(status, safeReason, now, id);
  }

  /** Most recent requests for display. */
  recent(limit = 30, now = Date.now()): AdminCommand[] {
    this.expire(now);
    this.prune();
    const rows = this.db
      .query("SELECT * FROM commands ORDER BY id DESC LIMIT ?")
      .all(Math.min(Math.max(1, limit), 200)) as Record<string, unknown>[];
    return rows.map(toCommand).filter((c): c is AdminCommand => c !== null);
  }

  prune(): void {
    this.db
      .query(`DELETE FROM commands WHERE status != 'requested' AND id <= (
                SELECT id FROM commands ORDER BY id DESC LIMIT 1 OFFSET ?)`)
      .run(KEEP_COMMANDS);
  }

  close(): void {
    this.db.close();
  }
}

function toCommand(row: Record<string, unknown>): AdminCommand | null {
  const action = row.action as AdminAction;
  const actor = row.requested_by as AdminActor;
  const status = row.status as CommandStatus;
  if (!ACTIONS.has(action) || !ACTORS.has(actor)) return null;
  if (!["requested", "applied", "rejected", "expired"].includes(status)) return null;
  const jobId = Number(row.job_id);
  if (!Number.isSafeInteger(jobId) || jobId < 1) return null;
  const reason = typeof row.reason === "string" && REASON.test(row.reason) ? row.reason : null;
  return {
    id: Number(row.id),
    jobId,
    action,
    requestedBy: actor,
    requestedAt: Number(row.requested_at),
    status,
    reason,
    appliedAt: row.applied_at === null ? null : Number(row.applied_at),
  };
}
