import type { RunReviewOptions } from "./pipeline.ts";
import type { UsageMonitor } from "./usage.ts";

export class QuotaExceededError extends Error {
  constructor(
    readonly scope: "day" | "pr",
    readonly key: string,
    readonly consumed = false,
  ) {
    super(`quota exhausted: ${scope}:${key}`);
    this.name = "QuotaExceededError";
  }
}

/** Share session-level accounting across GitHub jobs and local reviews. */
export function metering(usage: UsageMonitor, reviewKey?: string) {
  let consumed = false;
  return {
    checkQuota() {
      const exhausted = usage.checkQuotas(reviewKey);
      const scope = exhausted.find(q => q.kind === "pr") ?? exhausted[0];
      if (scope) throw new QuotaExceededError(scope.kind, scope.key, consumed);
    },
    onUsage(id, data, model, mode) {
      consumed = true;
      usage.recordSession(id, reviewKey ?? "cli", model, mode, data);
    },
    onMissingUsage(id, model, mode) {
      usage.recordSession(id, reviewKey ?? "cli", model, mode, null);
      if (usage.quotaState(reviewKey).length) throw new Error("Missing token measurement with active limits");
    },
    onBudget(budget) {
      usage.recordBudget(budget);
    },
  } satisfies Partial<RunReviewOptions>;
}
