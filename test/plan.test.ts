import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decidePlan,
  PlanGate,
  planPolicyFromEnv,
  stricterPolicy,
  UNKNOWN_RETRY_MS,
  type PlanPolicy,
} from "../src/plan.ts";
import { quotaConfigFromEnv, UsageMonitor, type AccountBudget } from "../src/usage.ts";
import { runReview } from "../src/pipeline.ts";
import { main } from "../src/cli.ts";
import { FakeProvider, LIMITS_BASE, LIMITS_HEAD, makeRepo, VALID_FINDING } from "./helpers.ts";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const policy: PlanPolicy = { reservePercent: 20, deepCutoffPercent: 60, maxAgeSeconds: 900, onUnknown: "pause" };

function budget(pct: number, overrides: Partial<AccountBudget> = {}): AccountBudget {
  return {
    usagePercentage: pct,
    resetAt: "2027-01-01T00:00:00.000Z",
    paygEnabled: false,
    snapshotsAt: new Date(NOW - 60_000).toISOString(),
    ...overrides,
  };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ntreview-plan-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("policy from the environment", () => {
  test("is disabled by default and validated strictly", () => {
    expect(planPolicyFromEnv({})).toEqual({ maxAgeSeconds: 900, onUnknown: "pause" });
    expect(quotaConfigFromEnv({}).plan).toBeUndefined();
    expect(planPolicyFromEnv({ NTREVIEW_PLAN_RESERVE_PERCENT: "12.5", NTREVIEW_PLAN_ON_UNKNOWN: "continue" }))
      .toEqual({ reservePercent: 12.5, maxAgeSeconds: 900, onUnknown: "continue" });
    for (const env of [
      { NTREVIEW_PLAN_RESERVE_PERCENT: "95" },
      { NTREVIEW_PLAN_RESERVE_PERCENT: "-1" },
      { NTREVIEW_PLAN_RESERVE_PERCENT: "1e1" },
      { NTREVIEW_PLAN_DEEP_CUTOFF_PERCENT: "0" },
      { NTREVIEW_PLAN_DEEP_CUTOFF_PERCENT: "60", NTREVIEW_PLAN_MAX_AGE_SECONDS: "10" },
      { NTREVIEW_PLAN_DEEP_CUTOFF_PERCENT: "60", NTREVIEW_PLAN_ON_UNKNOWN: "ignore" },
      { NTREVIEW_PLAN_ON_UNKNOWN: "pause" },
    ]) {
      expect(() => planPolicyFromEnv(env)).toThrow();
    }
  });

  test("stricterPolicy keeps the safest value of each setting", () => {
    expect(stricterPolicy(
      { reservePercent: 10, deepCutoffPercent: 70, maxAgeSeconds: 600, onUnknown: "continue" },
      { reservePercent: 25, maxAgeSeconds: 900, onUnknown: "pause" },
    )).toEqual({ reservePercent: 25, deepCutoffPercent: 70, maxAgeSeconds: 600, onUnknown: "pause" });
    expect(stricterPolicy(undefined, undefined)).toBeUndefined();
  });
});

describe("decisions", () => {
  test("thresholds, renewal and explicit unknown handling", () => {
    expect(decidePlan(undefined, null, NOW)).toMatchObject({ action: "allow", reason: "disabled" });
    expect(decidePlan(policy, budget(40), NOW)).toMatchObject({ action: "allow", reason: "ok", resumeAt: null });
    expect(decidePlan(policy, budget(60), NOW)).toMatchObject({ action: "no_deep", reason: "deep_cutoff" });
    const paused = decidePlan(policy, budget(80), NOW);
    expect(paused).toMatchObject({ action: "pause", reason: "reserve", usagePercentage: 80 });
    expect(paused.resumeAt).toBe(Date.parse("2027-01-01T00:01:00.000Z"));
    expect(decidePlan({ ...policy, reservePercent: undefined }, budget(100, { paygEnabled: true }), NOW))
      .toMatchObject({ action: "pause", reason: "plan_exhausted" });
    expect(decidePlan(policy, budget(85, { resetAt: null }), NOW).resumeAt).toBe(NOW + UNKNOWN_RETRY_MS);

    expect(decidePlan(policy, null, NOW)).toMatchObject({ action: "pause", reason: "budget_missing", resumeAt: NOW + UNKNOWN_RETRY_MS });
    expect(decidePlan({ ...policy, onUnknown: "continue" }, null, NOW)).toMatchObject({ action: "no_deep", reason: "budget_missing" });
    expect(decidePlan(policy, budget(10, { snapshotsAt: new Date(NOW - 3_600_000).toISOString() }), NOW).reason).toBe("budget_stale");
    expect(decidePlan(policy, budget(10, { snapshotsAt: new Date(NOW + 3_600_000).toISOString() }), NOW).reason).toBe("budget_stale");
    // The plan renewed after the snapshot: the old percentage no longer applies.
    expect(decidePlan(policy, budget(95, { resetAt: new Date(NOW - 30_000).toISOString() }), NOW).reason).toBe("budget_pre_reset");
  });
});

describe("operator values of deploy/env.example", () => {
  const env = Object.fromEntries(
    readFileSync(new URL("../deploy/env.example", import.meta.url), "utf8")
      .split("\n")
      .filter((line) => /^[A-Z_]+=/.test(line))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  const config = quotaConfigFromEnv(env);

  test("reserve 30 %, no deep pass from 60 %, pause on unknown data, dry-run, no token cap", () => {
    expect(config).toEqual({
      dailyTokens: undefined,
      prTokens: undefined,
      plan: { reservePercent: 30, deepCutoffPercent: 60, maxAgeSeconds: 900, onUnknown: "pause" },
    });
    expect(env.NTREVIEW_PUBLISH).toBe("0");
    for (const [used, action, reason] of [
      [59.9, "allow", "ok"],
      [60, "no_deep", "deep_cutoff"],
      [69.9, "no_deep", "deep_cutoff"],
      [70, "pause", "reserve"],
      [100, "pause", "plan_exhausted"],
    ] as const) {
      expect(decidePlan(config.plan, budget(used), NOW)).toMatchObject({ action, reason });
    }
    // One second past the maximum age, or no measurement at all.
    for (const [value, reason] of [
      [budget(10, { snapshotsAt: new Date(NOW - 901_000).toISOString() }), "budget_stale"],
      [null, "budget_missing"],
    ] as const) {
      expect(decidePlan(config.plan, value, NOW)).toMatchObject({ action: "pause", reason, resumeAt: NOW + UNKNOWN_RETRY_MS });
    }
    expect(decidePlan(config.plan, budget(10, { snapshotsAt: new Date(NOW - 900_000).toISOString() }), NOW).action).toBe("allow");
  });

  test("after the renewal the old percentage is dropped and reviews resume", async () => {
    const usage = new UsageMonitor(join(dir, "usage.db"), config);
    const now = Date.now();
    // 70 % used, then the plan renews 30 seconds ago, after the snapshot.
    usage.recordBudget({
      usagePercentage: 70, paygEnabled: false,
      resetAt: new Date(now - 30_000).toISOString(), snapshotsAt: new Date(now - 60_000).toISOString(),
    });
    let fresh: AccountBudget | null = null;
    const gate = new PlanGate(usage.planPolicy, usage, "webhook", async () => fresh);
    try {
      expect(await gate.evaluate(now)).toMatchObject({ action: "pause", reason: "budget_pre_reset" });
      fresh = { usagePercentage: 1, paygEnabled: false, resetAt: null, snapshotsAt: new Date(now).toISOString() };
      expect(await gate.evaluate(now + 61_000)).toMatchObject({ action: "allow", reason: "ok", usagePercentage: 1 });
    } finally {
      usage.close();
    }
  });

  test("token caps still apply next to the plan guard", () => {
    const both = quotaConfigFromEnv({ ...env, NTREVIEW_QUOTA_DAILY_TOKENS: "50" });
    const usage = new UsageMonitor(join(dir, "usage.db"), both);
    usage.recordSession("s", "o/r#1", "m", "review", {
      totalTokens: 50, inputTokens: 50, outputTokens: 0, cachedReadTokens: 0, outsideCacheTokens: 50,
    });
    expect(usage.planPolicy).toEqual(config.plan);
    expect(usage.checkQuotas("o/r#1").map((q) => q.kind)).toEqual(["day"]);
    usage.close();
  });
});

describe("PlanGate", () => {
  test("re-reads the budget without a prompt when stale, then records the decision", async () => {
    const usage = new UsageMonitor(join(dir, "usage.db"), { plan: policy });
    let reads = 0;
    const gate = new PlanGate(usage.planPolicy, usage, "webhook", async () => {
      reads++;
      return { ...budget(30), snapshotsAt: new Date().toISOString() };
    });
    try {
      const first = await gate.evaluate();
      expect(reads).toBe(1);
      expect(first).toMatchObject({ action: "allow", reason: "ok", usagePercentage: 30 });
      expect(usage.latestBudget()?.usagePercentage).toBe(30);
      await gate.evaluate();
      expect(reads).toBe(1); // fresh snapshot: no extra read
      expect(usage.recentPlanDecisions(5)).toHaveLength(2);
      expect(usage.recentPlanDecisions(1)[0]).toMatchObject({ scope: "webhook", action: "allow" });
    } finally {
      usage.close();
    }
  });

  test("a failed read keeps the explicit unknown decision and is throttled", async () => {
    const usage = new UsageMonitor(join(dir, "usage.db"), { plan: policy });
    let reads = 0;
    const gate = new PlanGate(usage.planPolicy, usage, "webhook", async () => {
      reads++;
      throw new Error("vibe-acp unavailable");
    });
    try {
      expect(await gate.evaluate()).toMatchObject({ action: "pause", reason: "budget_missing" });
      expect(await gate.evaluate()).toMatchObject({ action: "pause", reason: "budget_missing" });
      expect(reads).toBe(1);
    } finally {
      usage.close();
    }
  });

  test("the webhook persists its policy for the dashboard and the CLI keeps the stricter one", () => {
    const path = join(dir, "usage.db");
    new UsageMonitor(path, { plan: policy }).close();
    const readonly = new UsageMonitor(path, {}, { readonly: true });
    expect(readonly.planPolicy).toEqual(policy);
    readonly.close();
    const local = new UsageMonitor(path, { plan: { reservePercent: 30, maxAgeSeconds: 900, onUnknown: "continue" } }, { local: true });
    expect(local.planPolicy).toEqual({ reservePercent: 30, deepCutoffPercent: 60, maxAgeSeconds: 900, onUnknown: "pause" });
    local.close();
    // Restarting the webhook without a policy clears it.
    new UsageMonitor(path, {}).close();
    const cleared = new UsageMonitor(path, {}, { readonly: true });
    expect(cleared.planPolicy).toBeUndefined();
    cleared.close();
  });
});

describe("pipeline and CLI", () => {
  test("a blocked deep pass is skipped but GLM verification still runs", async () => {
    const { dir: repo, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const provider = new FakeProvider({
      review: () => [VALID_FINDING],
      verify: () => [{ file: VALID_FINDING.file, line: VALID_FINDING.line, verdict: "confirm", evidence: "direct", reason: "ok" }],
    });
    const report = await runReview({
      repo, base, head, deep: true, providerFactory: () => provider,
      secondPassGate: () => "plan:deep_cutoff",
    });
    expect(report.status).toBe("ok");
    expect(report.review.routing).toMatchObject({ deep: true, secondPass: null, secondPassSkipped: "plan:deep_cutoff" });
    expect(provider.requests.map((r) => r.mode)).toEqual(["review", "verify"]);
    expect(report.findings).toHaveLength(1);
  });

  test("the plan gate also blocks a repository-selected primary DeepSeek pass", async () => {
    const config = "version: 1\nmodels:\n  review: deepseek-v4-1-flash-1017\n";
    const { dir: repo, base, head } = await makeRepo(
      { ...LIMITS_BASE, ".ntreview.yml": config },
      { ...LIMITS_HEAD, ".ntreview.yml": config },
    );
    const provider = new FakeProvider({ review: () => [VALID_FINDING] });
    let calls = 0;
    const report = await runReview({
      repo, base, head, providerFactory: () => provider,
      secondPassGate: (reason) => {
        calls++;
        expect(reason).toBe("manual");
        return "plan:deep_cutoff";
      },
    });
    expect(report.status).toBe("error");
    expect(report.error).toContain("plan:deep_cutoff");
    expect(calls).toBe(1);
    expect(provider.requests).toHaveLength(0);
  });

  test("the CLI refuses to spend when the reserve is reached", async () => {
    const { dir: repo, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const provider = new FakeProvider();
    const errors: string[] = [];
    const code = await main(["review", "--repo", repo, "--base", base, "--head", head], {
      providerFactory: () => provider,
      usagePath: join(dir, "usage.db"),
      env: { NTREVIEW_PLAN_RESERVE_PERCENT: "20" },
      readBudget: async () => ({ ...budget(85), snapshotsAt: new Date().toISOString() }),
      stdout: () => {},
      stderr: (t) => errors.push(t),
    });
    expect(code).toBe(1);
    expect(errors.join("")).toContain("plan guard: review paused (reserve)");
    expect(provider.requests).toHaveLength(0);
    const usage = new UsageMonitor(join(dir, "usage.db"), {}, { readonly: true });
    expect(usage.recentPlanDecisions(1)[0]).toMatchObject({ scope: "cli", action: "pause", reason: "reserve" });
    usage.close();
  });

  test("without a policy the CLI never reads the plan", async () => {
    const { dir: repo, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    let reads = 0;
    const code = await main(["review", "--repo", repo, "--base", base, "--head", head], {
      providerFactory: () => new FakeProvider(),
      usagePath: join(dir, "usage.db"),
      env: {},
      readBudget: async () => {
        reads++;
        return null;
      },
      stdout: () => {},
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(reads).toBe(0);
  });
});
