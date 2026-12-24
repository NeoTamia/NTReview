import type { PlannedSession, RunReviewOptions } from "./pipeline.ts";
import type { SessionMode } from "./provider.ts";
import type { UsageMonitor } from "./usage.ts";

export class QuotaExceededError extends Error {
  constructor(
    readonly scope: "day" | "pr",
    readonly key: string,
    readonly consumed = false,
    /** Waiting for the next day cannot help: the job must not start again. */
    readonly terminal = scope === "pr",
    detail = "",
  ) {
    super(`quota exhausted: ${scope}:${key}${detail}`);
    this.name = "QuotaExceededError";
  }
}

/**
 * Uncached tokens a session spends besides reading its prompt once, rounded
 * from recorded sessions (averages: 47,000 per review, 12,000 per verification).
 */
const SESSION_WORK_TOKENS: Record<SessionMode, number> = { review: 40_000, verify: 10_000 };
const CHARS_PER_TOKEN = 4;

/**
 * Tokens needed to get through the planned sessions. A session may overrun its
 * limit, so the last one only counts for its prompt. That keeps small limits
 * usable for a review of one session.
 */
export function estimateTokens(planned: PlannedSession[]): number {
  return planned.reduce((sum, { mode, characters }, index) =>
    sum + Math.ceil(characters / CHARS_PER_TOKEN) +
    (index < planned.length - 1 ? SESSION_WORK_TOKENS[mode] : 0), 0);
}

/** Share session-level accounting across GitHub jobs and local reviews. */
export function metering(usage: UsageMonitor, reviewKey?: string) {
  let consumed = false;
  // Sessions of this review whose connection broke before any measurement.
  const lost: string[] = [];
  // A review that spends a whole untouched day would spend the next one too.
  const wholeDay = usage.dailyUsed() === 0;
  return {
    checkQuota() {
      const exhausted = usage.checkQuotas(reviewKey, Date.now(), lost);
      const scope = exhausted.find(q => q.kind === "pr") ?? exhausted[0];
      if (scope) {
        throw new QuotaExceededError(scope.kind, scope.key, consumed, scope.kind === "pr" || (consumed && wholeDay));
      }
    },
    preflight(planned) {
      const needed = estimateTokens(planned);
      const short = usage.quotaState(reviewKey).filter(q => q.remainingTokens < needed);
      const scope = short.find(q => q.kind === "pr") ?? short[0];
      if (!scope) return;
      throw new QuotaExceededError(scope.kind, scope.key, false, scope.kind === "pr" || needed > scope.limitTokens,
        ` (${planned.length} session(s) need about ${needed} tokens, ${scope.remainingTokens} left)`);
    },
    onUsage(id, data, model, mode) {
      consumed = true;
      usage.recordSession(id, reviewKey ?? "cli", model, mode, data);
    },
    onMissingUsage(id, model, mode) {
      consumed = true;
      usage.recordSession(id, reviewKey ?? "cli", model, mode, null);
      if (usage.quotaState(reviewKey).length) throw new Error("Missing token measurement with active limits");
    },
    // The unknown usage stays recorded and blocks every other review. Only this
    // one goes on, within what is measured, so that it can replace the session.
    onLostSession(id) {
      lost.push(id);
    },
    onBudget(budget) {
      usage.recordBudget(budget);
    },
  } satisfies Partial<RunReviewOptions>;
}
