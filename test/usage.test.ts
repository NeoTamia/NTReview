import { chmodSync } from "node:fs";
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  UsageMonitor,
  quotaConfigFromEnv,
  usageFromAcp,
  utcDay,
} from "../src/usage.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ntreview-usage-test-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("usageFromAcp", () => {
  test("computes outside-cache tokens", () => {
    const usage = usageFromAcp({
      totalTokens: 1000,
      inputTokens: 800,
      outputTokens: 200,
      cachedReadTokens: 300,
    });
    expect(usage).not.toBeNull();
    expect(usage!.totalTokens).toBe(1000);
    expect(usage!.cachedReadTokens).toBe(300);
    expect(usage!.outsideCacheTokens).toBe(700);
  });

  test("cachedReadTokens absent means zero cached", () => {
    const usage = usageFromAcp({ totalTokens: 500, inputTokens: 400, outputTokens: 100 });
    expect(usage).not.toBeNull();
    expect(usage!.cachedReadTokens).toBe(0);
    expect(usage!.outsideCacheTokens).toBe(500);
  });

  test("returns null when totalTokens is missing (unknown, not zero)", () => {
    expect(usageFromAcp({})).toBeNull();
    expect(usageFromAcp({ inputTokens: 100 })).toBeNull();
  });

  test("returns null when cached exceeds total (malformed)", () => {
    expect(usageFromAcp({ totalTokens: 6, cachedReadTokens: 7 })).toBeNull();
  });

  test("returns null for negative values", () => {
    expect(usageFromAcp({ totalTokens: -1 })).toBeNull();
  });

  test("accepts zero tokens as valid measurement", () => {
    const usage = usageFromAcp({ totalTokens: 0, cachedReadTokens: 0 });
    expect(usage).not.toBeNull();
    expect(usage!.outsideCacheTokens).toBe(0);
  });
});

describe("quotaConfigFromEnv", () => {
  test("returns undefined for unset variables (disabled by default)", () => {
    const config = quotaConfigFromEnv({});
    expect(config.dailyTokens).toBeUndefined();
    expect(config.prTokens).toBeUndefined();
  });

  test("parses valid positive integers", () => {
    const config = quotaConfigFromEnv({
      NTREVIEW_QUOTA_DAILY_TOKENS: "100000",
      NTREVIEW_QUOTA_PR_TOKENS: "5000",
    });
    expect(config.dailyTokens).toBe(100000);
    expect(config.prTokens).toBe(5000);
  });

  test("throws on invalid values (fail closed, not open)", () => {
    expect(() => quotaConfigFromEnv({ NTREVIEW_QUOTA_DAILY_TOKENS: "typo" })).toThrow();
    expect(() => quotaConfigFromEnv({ NTREVIEW_QUOTA_DAILY_TOKENS: "-5" })).toThrow();
    expect(() => quotaConfigFromEnv({ NTREVIEW_QUOTA_DAILY_TOKENS: "0" })).toThrow();
    expect(() => quotaConfigFromEnv({ NTREVIEW_QUOTA_PR_TOKENS: "abc" })).toThrow();
  });
});

describe("UsageMonitor", () => {
  test("disabled by default", () => {
    const monitor = new UsageMonitor(join(dir, "usage.db"));
    expect(monitor.enabled).toBe(false);
    expect(monitor.checkQuotas("octo/demo#1")).toEqual([]);
    monitor.close();
  });

  test("recordSession is idempotent by session ID", () => {
    const monitor = new UsageMonitor(join(dir, "usage.db"), { dailyTokens: 10000 });
    const usage = usageFromAcp({ totalTokens: 1000, cachedReadTokens: 200 })!;
    expect(monitor.recordSession("s1", "octo/demo#1", "mistral-5-0-flash", "review", usage)).toBe(true);
    expect(monitor.recordSession("s1", "octo/demo#1", "mistral-5-0-flash", "review", usage)).toBe(false);
    expect(monitor.dailyUsed()).toBe(800);
    monitor.close();
  });

  test("dailyUsed bounds query to the UTC day", () => {
    const monitor = new UsageMonitor(join(dir, "usage.db"), { dailyTokens: 10000 });
    const usage = usageFromAcp({ totalTokens: 1000, cachedReadTokens: 0 })!;
    monitor.recordSession("s1", "octo/demo#1", "mistral", "review", usage);
    // Today includes the entry.
    expect(monitor.dailyUsed()).toBe(1000);
    // Yesterday does not.
    expect(monitor.dailyUsed(Date.now() - 86_400_000)).toBe(0);
    // Tomorrow does not.
    expect(monitor.dailyUsed(Date.now() + 86_400_000)).toBe(0);
    monitor.close();
  });

  test("checkQuotas returns exhausted scopes", () => {
    const monitor = new UsageMonitor(join(dir, "usage.db"), { dailyTokens: 500, prTokens: 300 });
    const usage = usageFromAcp({ totalTokens: 600, cachedReadTokens: 0 })!;
    monitor.recordSession("s1", "octo/demo#1", "mistral", "review", usage);

    // Daily: 600 >= 500 → exhausted. PR: 600 >= 300 → exhausted.
    const exhausted = monitor.checkQuotas("octo/demo#1");
    expect(exhausted).toHaveLength(2);
    expect(exhausted[0]!.kind).toBe("day");
    expect(exhausted[1]!.kind).toBe("pr");

    // A different PR is under its own limit but still blocked by daily.
    const other = monitor.checkQuotas("octo/other#2");
    expect(other).toHaveLength(1);
    expect(other[0]!.kind).toBe("day");
    monitor.close();
  });

  test("checkQuotas returns empty when under limits", () => {
    const monitor = new UsageMonitor(join(dir, "usage.db"), { dailyTokens: 10000, prTokens: 5000 });
    const usage = usageFromAcp({ totalTokens: 1000, cachedReadTokens: 0 })!;
    monitor.recordSession("s1", "octo/demo#1", "mistral", "review", usage);
    expect(monitor.checkQuotas("octo/demo#1")).toEqual([]);
    monitor.close();
  });

  test("quotaState returns used/remaining for dashboard", () => {
    const monitor = new UsageMonitor(join(dir, "usage.db"), { dailyTokens: 10000, prTokens: 5000 });
    const usage = usageFromAcp({ totalTokens: 3000, cachedReadTokens: 1000 })!;
    monitor.recordSession("s1", "octo/demo#1", "mistral", "review", usage);

    const state = monitor.quotaState("octo/demo#1");
    expect(state).toHaveLength(2);
    const day = state.find((s) => s.kind === "day")!;
    expect(day.usedTokens).toBe(2000);
    expect(day.limitTokens).toBe(10000);
    expect(day.remainingTokens).toBe(8000);
    const pr = state.find((s) => s.kind === "pr")!;
    expect(pr.usedTokens).toBe(2000);
    expect(pr.remainingTokens).toBe(3000);
    monitor.close();
  });

  test("usageByModel breaks down consumption", () => {
    const monitor = new UsageMonitor(join(dir, "usage.db"), { dailyTokens: 10000 });
    monitor.recordSession("s1", "octo/demo#1", "mistral-5-0-flash", "review",
      usageFromAcp({ totalTokens: 1000, cachedReadTokens: 0 })!);
    monitor.recordSession("s2", "octo/demo#1", "zai-glm-5-3", "verify",
      usageFromAcp({ totalTokens: 500, cachedReadTokens: 100 })!);
    monitor.recordSession("s3", "octo/demo#1", "mistral-5-0-flash", "review",
      usageFromAcp({ totalTokens: 200, cachedReadTokens: 0 })!);

    const byModel = monitor.usageByModel("octo/demo#1");
    expect(byModel).toHaveLength(2);
    expect(byModel[0]!.model).toBe("mistral-5-0-flash");
    expect(byModel[0]!.outsideCacheTokens).toBe(1200);
    expect(byModel[0]!.sessions).toBe(2);
    expect(byModel[1]!.model).toBe("zai-glm-5-3");
    expect(byModel[1]!.outsideCacheTokens).toBe(400);
    monitor.close();
  });

  test("utcDay returns YYYY-MM-DD", () => {
    expect(utcDay(0)).toBe("1970-01-01");
    expect(utcDay(Date.UTC(2026, 0, 15, 12, 0, 0))).toBe("2026-01-15");
  });

  test("recordBudget persists only the 4 validated fields", () => {
    const monitor = new UsageMonitor(join(dir, "usage.db"));
    monitor.recordBudget({
      usagePercentage: 42.5,
      resetAt: "2026-02-01T00:00:00Z",
      paygEnabled: false,
      snapshotsAt: "2026-01-15T10:00:00Z",
    });
    const budget = monitor.latestBudget();
    expect(budget).not.toBeNull();
    expect(budget!.usagePercentage).toBe(42.5);
    expect(budget!.resetAt).toBe("2026-02-01T00:00:00Z");
    expect(budget!.paygEnabled).toBe(false);
    expect(budget!.snapshotsAt).toBe("2026-01-15T10:00:00Z");
    monitor.close();
  });

  test("latestBudget returns the most recent snapshot", () => {
    const monitor = new UsageMonitor(join(dir, "usage.db"));
    monitor.recordBudget({
      usagePercentage: 10,
      resetAt: null,
      paygEnabled: true,
      snapshotsAt: "2026-01-15T08:00:00Z",
    });
    monitor.recordBudget({
      usagePercentage: 55,
      resetAt: "2026-02-01T00:00:00Z",
      paygEnabled: false,
      snapshotsAt: "2026-01-15T12:00:00Z",
    });
    const budget = monitor.latestBudget();
    expect(budget!.usagePercentage).toBe(55);
    expect(budget!.snapshotsAt).toBe("2026-01-15T12:00:00Z");
    monitor.close();
  });

  test("budget history stays bounded while latestBudget remains current", () => {
    const path = join(dir, "usage.db");
    const monitor = new UsageMonitor(path);
    for (let i = 0; i < 250; i++) {
      monitor.recordBudget({
        usagePercentage: i,
        resetAt: null,
        paygEnabled: false,
        snapshotsAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
      });
    }
    expect(monitor.latestBudget()!.usagePercentage).toBe(249);
    monitor.close();
    const raw = new Database(path, { readonly: true });
    expect((raw.query("SELECT COUNT(*) AS n FROM budget_snapshot").get() as { n: number }).n).toBe(200);
    raw.close();
  });

  test("latestBudget returns null when no snapshot recorded", () => {
    const monitor = new UsageMonitor(join(dir, "usage.db"));
    expect(monitor.latestBudget()).toBeNull();
    monitor.close();
  });

  test("recordBudget throws in readonly mode", () => {
    // First create a DB in write mode.
    const writeMonitor = new UsageMonitor(join(dir, "usage.db"));
    writeMonitor.close();

    const readMonitor = new UsageMonitor(join(dir, "usage.db"), {}, { readonly: true });
    expect(() =>
      readMonitor.recordBudget({
        usagePercentage: 50,
        resetAt: null,
        paygEnabled: false,
        snapshotsAt: "2026-01-15T00:00:00Z",
      }),
    ).toThrow("readonly");
    readMonitor.close();
  });

  test("readonly mode reads persisted config and budget without writing", () => {
    // Write mode: persist config and a budget snapshot.
    const writeMonitor = new UsageMonitor(join(dir, "usage.db"), {
      dailyTokens: 5000,
      prTokens: 1000,
    });
    writeMonitor.recordBudget({
      usagePercentage: 75,
      resetAt: "2026-02-01T00:00:00Z",
      paygEnabled: true,
      snapshotsAt: "2026-01-15T10:00:00Z",
    });
    writeMonitor.recordSession("s1", "octo/demo#1", "mistral", "review",
      usageFromAcp({ totalTokens: 2000, cachedReadTokens: 500 })!);
    writeMonitor.close();

    // Readonly mode: reads everything, writes nothing.
    const readMonitor = new UsageMonitor(join(dir, "usage.db"), {}, { readonly: true });
    expect(readMonitor.enabled).toBe(true);
    expect(readMonitor.latestBudget()!.usagePercentage).toBe(75);
    expect(readMonitor.dailyUsed()).toBe(1500);
    expect(readMonitor.quotaState("octo/demo#1")).toHaveLength(2);
    expect(readMonitor.usageByModel("octo/demo#1")).toHaveLength(1);
    readMonitor.close();
  });

  test("readonly mode on missing DB returns empty state", () => {
    const readMonitor = new UsageMonitor(join(dir, "nonexistent.db"), {}, { readonly: true });
    expect(readMonitor.enabled).toBe(false);
    expect(readMonitor.latestBudget()).toBeNull();
    expect(readMonitor.quotaState()).toEqual([]);
    expect(readMonitor.usageByModel()).toEqual([]);
    readMonitor.close();
  });
});

test("dashboard can read a closed usage database on a read-only mount", () => {
  const path = join(dir, "usage.db");
  new UsageMonitor(path, { dailyTokens: 10 }).close();
  chmodSync(path, 0o400);
  chmodSync(dir, 0o500);
  try {
    const reader = new UsageMonitor(path, {}, { readonly: true });
    expect(reader.enabled).toBe(true);
    reader.close();
  } finally {
    chmodSync(dir, 0o700);
  }
});

test("CLI inherits a daily limit without modifying webhook limits, which can be removed", () => {
  const path = join(dir, "usage.db");
  new UsageMonitor(path, { dailyTokens: 10, prTokens: 12 }).close();
  const local = new UsageMonitor(path, {}, { local: true });
  expect(local.quotaState()[0]?.limitTokens).toBe(10);
  local.close();
  const reader = new UsageMonitor(path, {}, { readonly: true });
  expect(reader.quotaState("demo#1")).toHaveLength(2);
  reader.close();
  new UsageMonitor(path, {}).close();
  const disabled = new UsageMonitor(path, {}, { readonly: true });
  expect(disabled.enabled).toBe(false);
  disabled.close();
});

test("rejects fractional and invalid ACP counters", () => {
  expect(usageFromAcp({totalTokens: 4.5})).toBeNull();
  expect(usageFromAcp({totalTokens: 45, cachedReadTokens: NaN})).toBeNull();
  expect(usageFromAcp({totalTokens: Infinity})).toBeNull();
});
