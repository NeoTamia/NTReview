import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebhookQueue } from "../src/github/queue.ts";
import { createWebhookServer, DEFAULT_JOB_TIMEOUT_MS, jobTimeoutFromEnv } from "../src/github/server.ts";
import { estimateTokens, metering, QuotaExceededError } from "../src/metering.ts";
import { DEFAULT_REVIEW_TIMEOUT_MS, runReview, type RunReviewOptions } from "../src/pipeline.ts";
import { decidePlan, PlanGate, planHooks, PlanPausedError } from "../src/plan.ts";
import { usageFromAcp, UsageMonitor, type AccountBudget, type QuotaConfig } from "../src/usage.ts";
import { FakeProvider, LIMITS_BASE, LIMITS_HEAD, makeRepo, VALID_FINDING, type FakeBehavior } from "./helpers.ts";

const DEEPSEEK = "deepseek-v4-1-flash-1017";
const KEY = "octo/demo#1";
const CONFIRM = [{ file: VALID_FINDING.file, line: 2, verdict: "confirm", evidence: "direct", reason: "ok" }];
const PLAN = { reservePercent: 30, deepCutoffPercent: 60, maxAgeSeconds: 900, onUnknown: "pause" } as const;
const budget = (usagePercentage: number): AccountBudget => ({
  usagePercentage, resetAt: "2099-01-01T00:00:00Z", paygEnabled: false, snapshotsAt: new Date().toISOString(),
});
const bulk = (name: string, chars: number) =>
  Array.from({ length: chars / 50 }, (_, i) => `${name}_${i} = `.padEnd(49, "x")).join("\n") + "\n";
/** Two batches of about 250,000 characters. */
const TWO_BATCHES = { "a.ts": bulk("a", 250_000), "b.ts": bulk("b", 250_000) };

let usage: UsageMonitor;
const monitor = (config: QuotaConfig) => (usage = new UsageMonitor(":memory:", config));
afterEach(() => usage?.close());

/** Run a review metered like a webhook job. Returns the sessions and what stopped it. */
async function metered(
  behavior: FakeBehavior,
  options: Partial<RunReviewOptions> = {},
  files: [Record<string, string>, Record<string, string>] = [LIMITS_BASE, LIMITS_HEAD],
) {
  const { dir, base, head } = await makeRepo(...files);
  const provider = new FakeProvider(behavior);
  const outcome = await runReview({
    repo: dir, base, head, skill: "S", providerFactory: () => provider, sleep: async () => {},
    ...metering(usage, KEY),
    ...(usage.planPolicy ? planHooks(new PlanGate(usage.planPolicy, usage, "webhook")) : {}),
    ...options,
  }).catch((error: unknown) => error);
  return { outcome, sessions: provider.requests.map((r) => `${r.mode}:${r.model}`) };
}

describe("plan guard before every session", () => {
  /** The plan crosses the reserve while the first session runs. */
  const crossing = (behavior: FakeBehavior, to = 75): FakeBehavior => {
    let first = true;
    return {
      ...behavior,
      onSession: (req) => {
        if (first) req.onBudget!(budget(to));
        first = false;
      },
    };
  };
  const expectPause = (outcome: unknown) => {
    expect(outcome).toBeInstanceOf(PlanPausedError);
    expect(outcome).toMatchObject({ consumed: true, decision: { action: "pause", reason: "reserve" } });
  };

  test("a pause after the first session stops batches, verification, DeepSeek and retries", async () => {
    for (const [behavior, options, files] of [
      [{}, {}, [{}, TWO_BATCHES]],
      [{ review: () => [VALID_FINDING], verify: () => CONFIRM }, {}, undefined],
      [{}, { deep: true }, undefined],
      [{ review: () => new Error("ACP connection closed") }, {}, undefined],
    ] as [FakeBehavior, Partial<RunReviewOptions>, [Record<string, string>, Record<string, string>] | undefined][]) {
      monitor({ plan: PLAN }).recordBudget(budget(50));
      const { outcome, sessions } = await metered(crossing(behavior), options, files);
      expectPause(outcome);
      expect(sessions).toEqual(["review:mistral-5-0-flash"]);
      usage.close();
    }
  });

  test("a pause before the first session spends nothing", async () => {
    monitor({ plan: PLAN }).recordBudget(budget(70));
    const { outcome, sessions } = await metered({});
    expect(outcome).toMatchObject({ name: "PlanPausedError", consumed: false });
    expect(sessions).toEqual([]);
  });

  test("the deep cutoff only skips DeepSeek", async () => {
    monitor({ plan: PLAN }).recordBudget(budget(50));
    const { outcome, sessions } = await metered(
      crossing({ review: () => [VALID_FINDING], verify: () => CONFIRM }, 65), { deep: true },
    );
    expect(sessions).toEqual(["review:mistral-5-0-flash", "verify:zai-glm-5-3"]);
    expect(outcome).toMatchObject({ status: "ok", review: { routing: { secondPassSkipped: "plan:deep_cutoff" } } });
  });
});

describe("token preflight", () => {
  test("the estimate counts every prompt, and the work of all sessions but the last", () => {
    expect(estimateTokens([])).toBe(0);
    expect(estimateTokens([{ mode: "review", characters: 4_000 }])).toBe(1_000);
    expect(estimateTokens([
      { mode: "review", characters: 4_000 }, { mode: "verify", characters: 400 }, { mode: "review", characters: 4 },
    ])).toBe(1_000 + 40_000 + 100 + 10_000 + 1);
  });

  test("a review that cannot be finished calls no model", async () => {
    // Two batches and an automatic second pass: about 370,000 tokens.
    const used = usageFromAcp({ totalTokens: 200_000 })!;
    for (const [config, terminal, scope] of [
      [{ dailyTokens: 500_000 }, false, "day"], // fits in a whole day: wait for it
      [{ dailyTokens: 300_000 }, true, "day"], // never fits
      [{ prTokens: 500_000 }, true, "pr"], // never resets
    ] as const) {
      monitor(config).recordSession("earlier", KEY, "m", "review", used);
      const { outcome, sessions } = await metered({}, {}, [{}, TWO_BATCHES]);
      expect(outcome).toBeInstanceOf(QuotaExceededError);
      expect(outcome).toMatchObject({ scope, terminal, consumed: false });
      expect(sessions).toEqual([]);
      usage.close();
    }
    // The same review starts when the day is large enough.
    monitor({ dailyTokens: 900_000 }).recordSession("earlier", KEY, "m", "review", used);
    let id = 0;
    const { outcome, sessions } = await metered(
      { onSession: (req) => req.onUsage!(`s${id++}`, usageFromAcp({ totalTokens: 100_000 })!) }, {}, [{}, TWO_BATCHES],
    );
    expect(outcome).toMatchObject({ status: "ok" });
    expect(sessions.filter((s) => s.endsWith(DEEPSEEK))).toHaveLength(2);
  });

  test("a review that spent a whole day is not started again the next day", async () => {
    let id = 0;
    const spend: FakeBehavior = {
      review: () => [VALID_FINDING],
      onSession: (req) => req.onUsage!(`s${id++}`, usageFromAcp({ totalTokens: 60_000 })!),
    };
    monitor({ dailyTokens: 60_000 });
    expect((await metered(spend)).outcome).toMatchObject({ scope: "day", consumed: true, terminal: true });
    usage.close();
    // Other reviews had used a part of the day: a whole one may be enough.
    monitor({ dailyTokens: 60_000 }).recordSession("other", "octo/demo#2", "m", "review", usageFromAcp({ totalTokens: 10 })!);
    expect((await metered(spend)).outcome).toMatchObject({ scope: "day", consumed: true, terminal: false });
  });
});

describe("worker", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ntreview-budget-test-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function outcomeOf(error: Error) {
    const queue = new WebhookQueue(join(dir, "queue.db"));
    queue.enqueue("d", { action: "deep", requester: "a", number: 1, repoFullName: "o/r", installationId: 1 }, false);
    const logs: string[] = [];
    const logged = Promise.withResolvers<void>();
    const server = createWebhookServer({
      secret: "s", appId: "1", privateKeyPem: "unused", cacheDir: dir, statePath: join(dir, "state.json"),
      publish: false, port: 0, host: "127.0.0.1", queuePath: join(dir, "queue.db"),
    }, {
      queue,
      handleJob: async () => {
        throw error;
      },
      log: (text) => {
        logs.push(text);
        if (text.startsWith("job 1")) logged.resolve();
      },
    });
    server.listen(0, "127.0.0.1");
    await logged.promise;
    const status = queue.status(1);
    queue.releaseQuotaWaits(Number.MAX_SAFE_INTEGER);
    const attempts = queue.claimNext()?.attempts;
    const drained = new Promise((resolve) => server.once("drained", resolve));
    server.close();
    await drained;
    queue.close();
    rmSync(dir, { recursive: true, force: true });
    return { status, attempts };
  }

  test("a plan pause parks the job, and counts the attempt only when a session ran", async () => {
    const decision = decidePlan(PLAN, budget(75));
    // The next claim adds one to the attempts kept.
    expect(await outcomeOf(new PlanPausedError(decision))).toEqual({ status: "quota_wait", attempts: 1 });
    expect(await outcomeOf(Object.assign(new PlanPausedError(decision), { consumed: true })))
      .toEqual({ status: "quota_wait", attempts: 2 });
  });

  test("a daily limit parks the job unless waiting cannot help", async () => {
    expect((await outcomeOf(new QuotaExceededError("day", "d"))).status).toBe("quota_wait");
    expect((await outcomeOf(new QuotaExceededError("day", "d", true, true))).status).toBe("dead");
    expect((await outcomeOf(new QuotaExceededError("pr", KEY))).status).toBe("dead");
  });

  test("the job time limit is validated", () => {
    expect(jobTimeoutFromEnv({})).toBe(DEFAULT_JOB_TIMEOUT_MS);
    expect(jobTimeoutFromEnv({ NTREVIEW_JOB_TIMEOUT_MINUTES: "120" })).toBe(120 * 60_000);
    // Above six review sessions and five verifications at their own limits.
    expect(DEFAULT_JOB_TIMEOUT_MS).toBeGreaterThan(6 * DEFAULT_REVIEW_TIMEOUT_MS + 5 * 240_000);
    for (const value of ["9", "1441", "1.5", "-20", "abc"]) {
      expect(() => jobTimeoutFromEnv({ NTREVIEW_JOB_TIMEOUT_MINUTES: value })).toThrow("NTREVIEW_JOB_TIMEOUT_MINUTES");
    }
  });
});
