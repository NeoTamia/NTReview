// Vibe consumption monitoring and configurable quotas, backed by bun:sqlite.
// Disabled by default: quotas activate only when NTREVIEW_QUOTA_DAILY_TOKENS
// or NTREVIEW_QUOTA_PR_TOKENS is set. Usage is recorded per ACP session ID
// (idempotent — retries and re-runs never double-count). Only token counts are
// stored; never prompt text, never session content.
//
// Token accounting uses the ACP PromptResponse.usage contract verified against
// the installed Vibe (agent.py): totalTokens and cachedReadTokens are per-turn
// deltas. Tokens outside cache = totalTokens - cachedReadTokens. The
// latest cumulative update is a fallback for a single-prompt session.
import { Database } from "bun:sqlite";
import { mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import {
  planEnabled,
  planPolicyFromEnv,
  stricterPolicy,
  type PlanDecision,
  type PlanPolicy,
  type PlanScope,
} from "./plan.ts";

/** Token usage for one ACP session turn, from PromptResponse.usage. */
export interface SessionUsage {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  /** Tokens outside cache: totalTokens - cachedReadTokens. */
  outsideCacheTokens: number;
}

/**
 * Derive SessionUsage from the raw ACP Usage object.
 * Returns null when the data is missing (no measurement — explicitly unknown,
 * not zero) or malformed (cachedReadTokens > totalTokens is impossible).
 */
export function usageFromAcp(raw: {
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number | null;
}): SessionUsage | null {
  // No measurement at all: explicitly unknown, not zero.
  if (typeof raw.totalTokens !== "number") return null;
  const total = raw.totalTokens;
  const cached = raw.cachedReadTokens ?? 0;
  const input = raw.inputTokens ?? 0;
  const output = raw.outputTokens ?? 0;
  if ([total, cached, input, output].some(n => !Number.isSafeInteger(n) || n < 0)) return null;
  if (cached > total) return null;
  return {
    totalTokens: total,
    inputTokens: input,
    outputTokens: output,
    cachedReadTokens: cached,
    outsideCacheTokens: total - cached,
  };
}

export interface QuotaScope {
  kind: "day" | "pr";
  key: string;
  limitTokens: number;
  usedTokens: number | null;
  remainingTokens: number;
  /** UTC day key (YYYY-MM-DD) for day-scoped quotas. */
  period: string;
}

export interface QuotaConfig {
  /** Daily token budget (UTC day). undefined = disabled. */
  dailyTokens?: number;
  /** Per-PR token budget. undefined = disabled. */
  prTokens?: number;
  /** Vibe plan guard (plan.ts). undefined or no threshold = disabled. */
  plan?: PlanPolicy;
}

/** A recorded plan guard decision, as shown by the dashboard. */
export interface PlanDecisionRecord extends PlanDecision {
  scope: PlanScope;
}

const PLAN_DECISIONS_KEPT = 200;
const BUDGET_SNAPSHOTS_KEPT = 200;

/**
 * Validated subset of the Vibe account budget, from the "_account/read"
 * extension method. ONLY these 4 fields are persisted — no other account
 * data, no tokens, no identifiers.
 */
export interface AccountBudget {
  usagePercentage: number;
  resetAt: string | null;
  paygEnabled: boolean;
  /** ISO timestamp of when this snapshot was taken. */
  snapshotsAt: string;
}

export function quotaConfigFromEnv(env: NodeJS.ProcessEnv = process.env): QuotaConfig {
  const rawDaily = env.NTREVIEW_QUOTA_DAILY_TOKENS;
  const rawPr = env.NTREVIEW_QUOTA_PR_TOKENS;

  // An invalid value must NOT silently disable a configured quota — that
  // would fail open. Throw instead so the misconfiguration is visible.
  function parse(raw: string | undefined, name: string): number | undefined {
    if (raw === undefined || raw === "") return undefined;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
    }
    return n;
  }

  const plan = planPolicyFromEnv(env);
  return {
    dailyTokens: parse(rawDaily, "NTREVIEW_QUOTA_DAILY_TOKENS"),
    prTokens: parse(rawPr, "NTREVIEW_QUOTA_PR_TOKENS"),
    ...(planEnabled(plan) ? { plan } : {}),
  };
}

/** UTC day key for quota periods. */
export function utcDay(now: number = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

// Empty scope = 0. If any session has NULL counters, the sum is unknown.
const NET_SUM = `CASE WHEN COUNT(*) = COUNT(outside_cache_tokens)
                 THEN COALESCE(SUM(outside_cache_tokens), 0) END`;

const NOT_EXCEPTED = "session_id NOT IN (SELECT value FROM json_each(?))";

export class UsageMonitor {
  private readonly db: Database;
  private readonly config: QuotaConfig;
  private readonly readonly: boolean;
  /** Effective plan guard policy (undefined when disabled). */
  readonly planPolicy: PlanPolicy | undefined;

  constructor(
    dbPath: string,
    config: QuotaConfig = {},
    options: { readonly?: boolean; local?: boolean } = {},
  ) {
    this.readonly = options.readonly ?? false;
    if (this.readonly) {
      // Read-only mode: open existing DB without creating files or directories.
      // Used by the dashboard which must never write to the usage database.
      // If the DB file does not exist, fall back to an in-memory empty DB so
      // the dashboard still works (returns empty state, not an error).
      if (existsSync(dbPath)) {
        this.db = new Database(dbPath, { readonly: true });
        this.db.exec("PRAGMA busy_timeout = 5000");
        this.config = this.readPersistedConfig() ?? config;
        this.planPolicy = this.readPersistedPlan() ?? (planEnabled(config.plan) ? config.plan : undefined);
      } else {
        this.db = new Database(":memory:");
        this.migrate();
        this.config = config;
        this.planPolicy = planEnabled(config.plan) ? config.plan : undefined;
      }
    } else {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
      this.db = new Database(dbPath);
      this.db.exec("PRAGMA busy_timeout = 5000");
      // The dashboard mounts the cache read-only. WAL would require it to
      // recreate -shm and -wal when no other connection is open.
      this.db.exec("PRAGMA journal_mode = DELETE");
      this.migrate();
      if (options.local) {
        // A CLI invocation must never clear the webhook's configured limits.
        const daily = this.readPersistedConfig()?.dailyTokens;
        this.config = { dailyTokens: daily && config.dailyTokens
          ? Math.min(daily, config.dailyTokens) : daily ?? config.dailyTokens };
        // Same for the plan guard: keep the stricter of both policies.
        this.planPolicy = stricterPolicy(this.readPersistedPlan() ?? undefined, config.plan);
      } else {
        this.config = config;
        this.planPolicy = planEnabled(config.plan) ? config.plan : undefined;
        this.db.transaction(() => {
          this.db.exec("DELETE FROM quota_config");
          this.persistConfig(config);
          this.db.exec("DELETE FROM plan_policy");
          if (this.planPolicy) {
            this.db
              .query("INSERT INTO plan_policy (id, policy_json, updated_at) VALUES (1, ?, ?)")
              .run(JSON.stringify(this.planPolicy), Date.now());
          }
        })();
      }
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_usage (
        session_id TEXT PRIMARY KEY,
        review_key TEXT NOT NULL,
        model TEXT NOT NULL,
        mode TEXT NOT NULL,
        total_tokens INTEGER,
        input_tokens INTEGER,
        output_tokens INTEGER,
        cached_read_tokens INTEGER,
        outside_cache_tokens INTEGER,
        recorded_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_session_usage_review
        ON session_usage(review_key);
      CREATE INDEX IF NOT EXISTS idx_session_usage_recorded
        ON session_usage(recorded_at);
      CREATE TABLE IF NOT EXISTS budget_snapshot (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        usage_percentage REAL NOT NULL,
        reset_at TEXT,
        payg_enabled INTEGER NOT NULL,
        snapshots_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS quota_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS plan_policy (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        policy_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS plan_decision (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL,
        action TEXT NOT NULL,
        reason TEXT NOT NULL,
        usage_percentage REAL,
        snapshot_at TEXT,
        reset_at TEXT,
        resume_at INTEGER,
        decided_at INTEGER NOT NULL
      );
    `);
  }

  /** Persisted plan policy (validated), or null when absent or unreadable. */
  private readPersistedPlan(): PlanPolicy | null {
    let row: { policy_json: string } | null;
    try {
      row = this.db.query("SELECT policy_json FROM plan_policy WHERE id = 1").get() as
        | { policy_json: string }
        | null;
    } catch {
      return null; // database written by an older version
    }
    if (!row) return null;
    const raw = JSON.parse(row.policy_json) as Record<string, unknown>;
    // Re-validate through the same parser as the environment.
    const env: NodeJS.ProcessEnv = {};
    if (raw.reservePercent !== undefined) env.NTREVIEW_PLAN_RESERVE_PERCENT = String(raw.reservePercent);
    if (raw.deepCutoffPercent !== undefined) env.NTREVIEW_PLAN_DEEP_CUTOFF_PERCENT = String(raw.deepCutoffPercent);
    env.NTREVIEW_PLAN_MAX_AGE_SECONDS = String(raw.maxAgeSeconds);
    env.NTREVIEW_PLAN_ON_UNKNOWN = String(raw.onUnknown);
    const policy = planPolicyFromEnv(env);
    return planEnabled(policy) ? policy : null;
  }

  /** Record a plan guard decision (kept bounded). */
  recordPlanDecision(scope: PlanScope, decision: PlanDecision): void {
    if (this.readonly) throw new Error("Cannot record a plan decision in readonly mode");
    this.db.transaction(() => {
      this.db
        .query(`INSERT INTO plan_decision (scope, action, reason, usage_percentage, snapshot_at,
                reset_at, resume_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(scope, decision.action, decision.reason, decision.usagePercentage, decision.snapshotAt,
          decision.resetAt, decision.resumeAt, decision.at);
      this.db
        .query(`DELETE FROM plan_decision WHERE id <= (
                  SELECT id FROM plan_decision ORDER BY id DESC LIMIT 1 OFFSET ?)`)
        .run(PLAN_DECISIONS_KEPT);
    })();
  }

  /** Most recent plan decisions, newest first. Read-only. */
  recentPlanDecisions(limit = 10): PlanDecisionRecord[] {
    try {
      const rows = this.db
        .query("SELECT * FROM plan_decision ORDER BY id DESC LIMIT ?")
        .all(Math.min(Math.max(1, limit), 50)) as Record<string, unknown>[];
      return rows.map((r) => ({
        scope: r.scope as PlanScope,
        action: r.action as PlanDecision["action"],
        reason: r.reason as PlanDecision["reason"],
        usagePercentage: r.usage_percentage as number | null,
        snapshotAt: r.snapshot_at as string | null,
        resetAt: r.reset_at as string | null,
        resumeAt: r.resume_at as number | null,
        at: r.decided_at as number,
      }));
    } catch {
      return [];
    }
  }

  /** Persist the effective quota config (write mode only). */
  private persistConfig(config: QuotaConfig): void {
    const now = Date.now();
    const upsert = this.db.query(
      "INSERT OR REPLACE INTO quota_config (key, value, updated_at) VALUES (?, ?, ?)",
    );
    if (config.dailyTokens !== undefined) {
      upsert.run("dailyTokens", String(config.dailyTokens), now);
    }
    if (config.prTokens !== undefined) {
      upsert.run("prTokens", String(config.prTokens), now);
    }
  }

  /** Read the persisted quota config (readonly mode). */
  private readPersistedConfig(): QuotaConfig | null {
    const rows = this.db.query("SELECT key, value FROM quota_config").all() as {
      key: string;
      value: string;
    }[];
    if (rows.length === 0) return null;
    const config: QuotaConfig = {};
    for (const row of rows) {
      const n = Number(row.value);
      if (!Number.isSafeInteger(n) || n <= 0) throw new Error("Invalid stored quota");
      if (row.key === "dailyTokens") config.dailyTokens = n;
      if (row.key === "prTokens") config.prTokens = n;
    }
    return config;
  }

  /**
   * Persist a Vibe account budget snapshot. ONLY the 4 validated fields are
   * stored — no other account data. Each call appends a new snapshot row;
   * latestBudget() returns the most recent.
   */
  recordBudget(budget: AccountBudget): void {
    if (this.readonly) throw new Error("Cannot recordBudget in readonly mode");
    if (!Number.isFinite(budget.usagePercentage) || budget.usagePercentage < 0 ||
        typeof budget.paygEnabled !== "boolean" || !Number.isFinite(Date.parse(budget.snapshotsAt)) ||
        (budget.resetAt !== null && !Number.isFinite(Date.parse(budget.resetAt)))) {
      throw new Error("Invalid budget snapshot");
    }
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO budget_snapshot (usage_percentage, reset_at, payg_enabled, snapshots_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(
          budget.usagePercentage,
          budget.resetAt,
          budget.paygEnabled ? 1 : 0,
          budget.snapshotsAt,
        );
      this.db
        .query(`DELETE FROM budget_snapshot WHERE id <= (
                  SELECT id FROM budget_snapshot ORDER BY id DESC LIMIT 1 OFFSET ?)`)
        .run(BUDGET_SNAPSHOTS_KEPT);
    })();
  }

  /** Most recent budget snapshot, or null if none recorded. Read-only. */
  latestBudget(): AccountBudget | null {
    try {
      const row = this.db
        .query(
          `SELECT usage_percentage, reset_at, payg_enabled, snapshots_at
           FROM budget_snapshot ORDER BY id DESC LIMIT 1`,
        )
        .get() as {
        usage_percentage: number;
        reset_at: string | null;
        payg_enabled: number;
        snapshots_at: string;
      } | null;
      if (!row) return null;
      return {
        usagePercentage: row.usage_percentage,
        resetAt: row.reset_at,
        paygEnabled: row.payg_enabled === 1,
        snapshotsAt: row.snapshots_at,
      };
    } catch {
      return null;
    }
  }

  get enabled(): boolean {
    return this.config.dailyTokens !== undefined || this.config.prTokens !== undefined;
  }

  /**
   * Record usage for one ACP session. Idempotent by session_id: re-recording
   * the same session (e.g. after a retry that reuses the session) is a no-op,
   * preventing double-counting. Returns true if newly recorded.
   */
  recordSession(
    sessionId: string,
    reviewKey: string,
    model: string,
    mode: string,
    usage: SessionUsage | null,
  ): boolean {
    const result = this.db
      .query(
        `INSERT INTO session_usage
         (session_id, review_key, model, mode, total_tokens, input_tokens, output_tokens,
          cached_read_tokens, outside_cache_tokens, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id) DO NOTHING`,
      )
      .run(
        sessionId,
        reviewKey,
        model,
        mode,
        usage?.totalTokens ?? null,
        usage?.inputTokens ?? null,
        usage?.outputTokens ?? null,
        usage?.cachedReadTokens ?? null,
        usage?.outsideCacheTokens ?? null,
        Date.now(),
      );
    return result.changes === 1;
  }

  /** A missing counter makes the entire scoped sum unknown. */
  dailyUsed(now: number = Date.now(), except: string[] = []): number | null {
    const day = utcDay(now);
    const dayStart = new Date(day + "T00:00:00.000Z").getTime();
    const dayEnd = dayStart + 86_400_000;
    const row = this.db
      .query(
        `SELECT ${NET_SUM} as n FROM session_usage
         WHERE recorded_at >= ? AND recorded_at < ? AND ${NOT_EXCEPTED}`,
      )
      .get(dayStart, dayEnd, JSON.stringify(except)) as { n: number | null };
    return row.n;
  }

  /** Lifetime of a PR, including all revisions and verification sessions. */
  prUsed(reviewKey: string, except: string[] = []): number | null {
    const row = this.db
      .query(
        `SELECT ${NET_SUM} as n FROM session_usage WHERE review_key = ? AND ${NOT_EXCEPTED}`,
      )
      .get(reviewKey, JSON.stringify(except)) as { n: number | null };
    return row.n;
  }

  /**
   * Check whether a session may start given current quotas. Returns the list
   * of exhausted scopes. When quotas are disabled, always returns [].
   * Unknown future usage is not estimated — the check is against recorded
   * consumption only. A session that pushes usage over the limit mid-flight
   * is allowed to finish; the next session is blocked. Sessions listed in
   * "except" are left out of the sums (see metering.ts).
   */
  checkQuotas(reviewKey?: string, now: number = Date.now(), except: string[] = []): QuotaScope[] {
    return this.quotaState(reviewKey, now, except).filter(scope => !scope.remainingTokens);
  }

  /** Full quota state for dashboard / CLI display. Read-only. */
  quotaState(reviewKey?: string, now: number = Date.now(), except: string[] = []): QuotaScope[] {
    if (!this.enabled) return [];
    const scopes: QuotaScope[] = [];
    const day = utcDay(now);

    if (this.config.dailyTokens !== undefined) {
      const used = this.dailyUsed(now, except);
      scopes.push({
        kind: "day",
        key: day,
        limitTokens: this.config.dailyTokens,
        usedTokens: used,
        remainingTokens: used === null ? 0 : Math.max(0, this.config.dailyTokens - used),
        period: day,
      });
    }

    if (this.config.prTokens !== undefined && reviewKey) {
      const used = this.prUsed(reviewKey, except);
      scopes.push({
        kind: "pr",
        key: reviewKey,
        limitTokens: this.config.prTokens,
        usedTokens: used,
        remainingTokens: used === null ? 0 : Math.max(0, this.config.prTokens - used),
        period: day,
      });
    }

    return scopes;
  }

  /** Usage broken down by model for a review key. Read-only. */
  usageByModel(reviewKey?: string): { model: string; outsideCacheTokens: number | null; sessions: number }[] {
    const sql = reviewKey
      ? `SELECT model, ${NET_SUM} as tokens, COUNT(*) as sessions
         FROM session_usage WHERE review_key = ? GROUP BY model ORDER BY tokens DESC`
      : `SELECT model, ${NET_SUM} as tokens, COUNT(*) as sessions
         FROM session_usage GROUP BY model ORDER BY tokens DESC`;
    const rows = reviewKey
      ? this.db.query(sql).all(reviewKey)
      : this.db.query(sql).all();
    return (rows as { model: string; tokens: number | null; sessions: number }[]).map((r) => ({
      model: r.model,
      outsideCacheTokens: r.tokens,
      sessions: r.sessions,
    }));
  }

  close(): void {
    this.db.close();
  }
}
