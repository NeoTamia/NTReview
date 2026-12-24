// Vibe plan guard: keeps a personal reserve of the real subscription, turns
// off deep (DeepSeek) passes above a threshold and pauses automatic reviews
// until the plan renews. Disabled by default: it activates only when
// NTREVIEW_PLAN_RESERVE_PERCENT or NTREVIEW_PLAN_DEEP_CUTOFF_PERCENT is set.
//
// Decisions rely on the account-wide snapshot returned by Vibe's
// "_account/read" (usage percentage and renewal date). The pay-as-you-go flag
// is stored for dashboard diagnostics, never to relax a threshold. When the
// latest snapshot is missing, too old, or predates a renewal that has already
// happened, the guard asks Vibe again WITHOUT sending a prompt (no model call)
// before any spending. If no fresh measurement is available the configured
// policy applies explicitly: "pause" (default) or "continue" without deep
// passes. The guard is consulted before every session: a pause stops the
// review, whatever the model, while the deep cutoff only skips DeepSeek.
// Local token quotas (usage.ts) stay in force independently. Nothing here
// changes Vibe settings and there is never a paid fallback.
import type { AccountBudget, UsageMonitor } from "./usage.ts";

export interface PlanPolicy {
  /** Pause when the plan usage reaches 100 - reservePercent. */
  reservePercent?: number;
  /** Disable deep passes (automatic and manual) from this usage percentage. */
  deepCutoffPercent?: number;
  /** A snapshot older than this is re-read before spending. */
  maxAgeSeconds: number;
  /** Behaviour when no fresh measurement can be obtained. */
  onUnknown: "pause" | "continue";
}

export type PlanAction = "allow" | "no_deep" | "pause";
export type PlanReason =
  | "disabled"
  | "ok"
  | "deep_cutoff"
  | "reserve"
  | "plan_exhausted"
  | "budget_missing"
  | "budget_stale"
  | "budget_pre_reset";

export interface PlanDecision {
  action: PlanAction;
  reason: PlanReason;
  usagePercentage: number | null;
  snapshotAt: string | null;
  resetAt: string | null;
  /** When a paused or deep-disabled job should be tried again (epoch ms). */
  resumeAt: number | null;
  at: number;
}

export const DEFAULT_PLAN_MAX_AGE_SECONDS = 900;
/** Retry delay when the measurement is unknown or the renewal date is. */
export const UNKNOWN_RETRY_MS = 15 * 60 * 1000;
/** Margin after the renewal date before resuming. */
const RESET_MARGIN_MS = 60 * 1000;
/** A snapshot dated in the future beyond this skew is not trusted. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;
/** At most one no-prompt budget read per interval. */
const FRESH_READ_INTERVAL_MS = 60 * 1000;

export const DEFAULT_PLAN_POLICY: PlanPolicy = {
  maxAgeSeconds: DEFAULT_PLAN_MAX_AGE_SECONDS,
  onUnknown: "pause",
};

export function planEnabled(policy: PlanPolicy | undefined): boolean {
  return policy !== undefined &&
    (policy.reservePercent !== undefined || policy.deepCutoffPercent !== undefined);
}

function percent(raw: string | undefined, name: string, min: number, max: number): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (!/^\d{1,3}(\.\d)?$/.test(raw)) throw new Error(`${name} must be a number between ${min} and ${max}`);
  const n = Number(raw);
  if (!(n >= min && n <= max)) throw new Error(`${name} must be a number between ${min} and ${max}`);
  return n;
}

/** Parse the plan policy. Invalid values throw: a guard never fails open. */
export function planPolicyFromEnv(env: NodeJS.ProcessEnv = process.env): PlanPolicy {
  const reservePercent = percent(env.NTREVIEW_PLAN_RESERVE_PERCENT, "NTREVIEW_PLAN_RESERVE_PERCENT", 0, 90);
  const deepCutoffPercent = percent(env.NTREVIEW_PLAN_DEEP_CUTOFF_PERCENT, "NTREVIEW_PLAN_DEEP_CUTOFF_PERCENT", 1, 100);
  const rawAge = env.NTREVIEW_PLAN_MAX_AGE_SECONDS;
  const rawUnknown = env.NTREVIEW_PLAN_ON_UNKNOWN;
  let maxAgeSeconds = DEFAULT_PLAN_MAX_AGE_SECONDS;
  if (rawAge !== undefined && rawAge !== "") {
    const n = Number(rawAge);
    if (!/^\d+$/.test(rawAge) || n < 60 || n > 86_400) {
      throw new Error("NTREVIEW_PLAN_MAX_AGE_SECONDS must be an integer between 60 and 86400");
    }
    maxAgeSeconds = n;
  }
  let onUnknown: PlanPolicy["onUnknown"] = "pause";
  if (rawUnknown !== undefined && rawUnknown !== "") {
    if (rawUnknown !== "pause" && rawUnknown !== "continue") {
      throw new Error('NTREVIEW_PLAN_ON_UNKNOWN must be "pause" or "continue"');
    }
    onUnknown = rawUnknown;
  }
  const policy: PlanPolicy = { maxAgeSeconds, onUnknown };
  if (reservePercent !== undefined) policy.reservePercent = reservePercent;
  if (deepCutoffPercent !== undefined) policy.deepCutoffPercent = deepCutoffPercent;
  if (!planEnabled(policy) && ((rawAge ?? "") !== "" || (rawUnknown ?? "") !== "")) {
    throw new Error("NTREVIEW_PLAN_MAX_AGE_SECONDS and NTREVIEW_PLAN_ON_UNKNOWN require a plan threshold");
  }
  return policy;
}

/** Combine two policies, keeping the stricter value of each setting. */
export function stricterPolicy(a: PlanPolicy | undefined, b: PlanPolicy | undefined): PlanPolicy | undefined {
  if (!planEnabled(a)) return planEnabled(b) ? b : undefined;
  if (!planEnabled(b)) return a;
  const max = (x?: number, y?: number) => (x === undefined ? y : y === undefined ? x : Math.max(x, y));
  const min = (x?: number, y?: number) => (x === undefined ? y : y === undefined ? x : Math.min(x, y));
  const out: PlanPolicy = {
    maxAgeSeconds: Math.min(a!.maxAgeSeconds, b!.maxAgeSeconds),
    onUnknown: a!.onUnknown === "pause" || b!.onUnknown === "pause" ? "pause" : "continue",
  };
  const reserve = max(a!.reservePercent, b!.reservePercent);
  const cutoff = min(a!.deepCutoffPercent, b!.deepCutoffPercent);
  if (reserve !== undefined) out.reservePercent = reserve;
  if (cutoff !== undefined) out.deepCutoffPercent = cutoff;
  return out;
}

function parseTime(value: string | null): number | null {
  if (value === null) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

/** Why a snapshot cannot be used, or null when it is fresh. */
export function budgetFreshness(
  policy: PlanPolicy,
  budget: AccountBudget | null,
  now: number,
): "budget_missing" | "budget_stale" | "budget_pre_reset" | null {
  if (!budget) return "budget_missing";
  const taken = parseTime(budget.snapshotsAt);
  if (taken === null || taken > now + CLOCK_SKEW_MS) return "budget_stale";
  if (now - taken > policy.maxAgeSeconds * 1000) return "budget_stale";
  const reset = parseTime(budget.resetAt);
  if (reset !== null && reset <= now && taken < reset) return "budget_pre_reset";
  return null;
}

function resumeAfterReset(budget: AccountBudget, now: number): number {
  const reset = parseTime(budget.resetAt);
  return reset !== null && reset > now ? reset + RESET_MARGIN_MS : now + UNKNOWN_RETRY_MS;
}

/** Pure decision from a policy and the latest snapshot. */
export function decidePlan(policy: PlanPolicy | undefined, budget: AccountBudget | null, now = Date.now()): PlanDecision {
  const base = {
    usagePercentage: budget?.usagePercentage ?? null,
    snapshotAt: budget?.snapshotsAt ?? null,
    resetAt: budget?.resetAt ?? null,
    at: now,
  };
  if (!planEnabled(policy)) return { ...base, action: "allow", reason: "disabled", resumeAt: null };
  const p = policy!;
  const unknown = budgetFreshness(p, budget, now);
  if (unknown) {
    return {
      ...base,
      action: p.onUnknown === "pause" ? "pause" : "no_deep",
      reason: unknown,
      resumeAt: now + UNKNOWN_RETRY_MS,
    };
  }
  const pct = budget!.usagePercentage;
  if (pct >= 100) return { ...base, action: "pause", reason: "plan_exhausted", resumeAt: resumeAfterReset(budget!, now) };
  if (p.reservePercent !== undefined && pct >= 100 - p.reservePercent) {
    return { ...base, action: "pause", reason: "reserve", resumeAt: resumeAfterReset(budget!, now) };
  }
  if (p.deepCutoffPercent !== undefined && pct >= p.deepCutoffPercent) {
    return { ...base, action: "no_deep", reason: "deep_cutoff", resumeAt: resumeAfterReset(budget!, now) };
  }
  return { ...base, action: "allow", reason: "ok", resumeAt: null };
}

export type PlanScope = "webhook" | "cli";

/**
 * Stateful guard bound to the usage database. evaluate() re-reads the budget
 * without a prompt when the snapshot cannot be trusted, then records the
 * decision so the dashboard can show it.
 */
export class PlanGate {
  private lastFreshRead = 0;

  constructor(
    readonly policy: PlanPolicy | undefined,
    private readonly usage: UsageMonitor,
    private readonly scope: PlanScope,
    private readonly readFresh?: () => Promise<AccountBudget | null>,
  ) {}

  get enabled(): boolean {
    return planEnabled(this.policy);
  }

  async evaluate(now = Date.now()): Promise<PlanDecision> {
    if (!this.enabled) return decidePlan(undefined, null, now);
    let budget = this.usage.latestBudget();
    let decision = decidePlan(this.policy, budget, now);
    const unknown = decision.reason.startsWith("budget_");
    if (unknown && this.readFresh && now - this.lastFreshRead >= FRESH_READ_INTERVAL_MS) {
      this.lastFreshRead = now;
      let fresh: AccountBudget | null = null;
      try {
        fresh = await this.readFresh();
      } catch {
        fresh = null;
      }
      if (fresh) {
        this.usage.recordBudget(fresh);
        budget = fresh;
        decision = decidePlan(this.policy, budget, Date.now());
      }
    }
    this.usage.recordPlanDecision(this.scope, decision);
    return decision;
  }
}

/**
 * Pipeline hooks. A pause stops the review before its next session, whatever
 * the model. A closed deep cutoff only skips DeepSeek.
 */
export function planHooks(gate: PlanGate) {
  const evaluate = async () => {
    const decision = await gate.evaluate();
    if (decision.action === "pause") throw new PlanPausedError(decision);
    return decision;
  };
  return {
    checkPlan: async () => void (await evaluate()),
    secondPassGate: async () => {
      const decision = await evaluate();
      return decision.action === "allow" ? null : `plan:${decision.reason}`;
    },
  };
}

/** Raised before a session when the plan guard pauses a job. */
export class PlanPausedError extends Error {
  /** True once a session was started: the attempt then counts. */
  consumed = false;

  constructor(readonly decision: PlanDecision) {
    super(`plan guard: ${decision.action} (${decision.reason})`);
    this.name = "PlanPausedError";
  }
}
