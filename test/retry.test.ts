import { afterAll, describe, expect, jest, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VibeAcpProvider } from "../src/acp.ts";
import { categorizeError, isTransientCategory, WebhookQueue } from "../src/github/queue.ts";
import { reviewFailure } from "../src/github/server.ts";
import { metering, QuotaExceededError } from "../src/metering.ts";
import { runReview, SESSION_RETRY_DELAYS_MS, type ReviewReport, type RunReviewOptions } from "../src/pipeline.ts";
import { isTransportFailure, type ProviderSessionRequest } from "../src/provider.ts";
import { usageFromAcp, UsageMonitor } from "../src/usage.ts";
import { FakeProvider, LIMITS_BASE, LIMITS_HEAD, makeRepo, VALID_FINDING } from "./helpers.ts";

const CLOSED = () => new Error("ACP connection closed");
const CONFIRM = [{ file: VALID_FINDING.file, line: 2, verdict: "confirm", evidence: "direct", reason: "ok" }];
const usage = usageFromAcp({ totalTokens: 80_000, cachedReadTokens: 30_000 })!;

/** Run a review with a recorded, instantaneous backoff. */
async function run(provider: FakeProvider | VibeAcpProvider, options: Partial<RunReviewOptions> = {}) {
  const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
  const delays: number[] = [];
  const report = await runReview({
    repo: dir, base, head, skill: "S",
    providerFactory: () => provider,
    sleep: async (ms) => void delays.push(ms),
    ...options,
  });
  return { report, delays };
}

test("only broken connections are transport failures", () => {
  for (const error of [CLOSED(), new Error("write EPIPE"), Object.assign(new Error("x"), { code: "ECONNRESET" })]) {
    expect(isTransportFailure(error)).toBe(true);
  }
  for (const error of [
    new Error("Unexpected ACP model: other"), new Error("Session stopped: max_turn_requests"),
    new Error("Missing review submission"), new Error("Missing token measurement with active limits"),
    new Error("The operation was aborted"), new Error("Internal error"),
    new Error("session timeout after 1 ms"), "ACP connection closed",
  ]) {
    expect(isTransportFailure(error)).toBe(false);
  }
});

describe("session retry", () => {
  test("a lost review and a lost verification restart alone, in fresh directories", async () => {
    const provider: FakeProvider = new FakeProvider({
      review: () => (provider.requests.length < 3 ? CLOSED() : [VALID_FINDING]),
      verify: () => (provider.requests.length < 5 ? CLOSED() : CONFIRM),
    });
    const { report, delays } = await run(provider);
    expect(report.status).toBe("ok");
    expect(report.findings).toHaveLength(1);
    expect(provider.requests.map((r) => r.mode)).toEqual(["review", "review", "review", "verify", "verify"]);
    expect(new Set(provider.requests.map((r) => r.workDir)).size).toBe(5);
    expect(new Set(provider.requests.map((r) => r.signal)).size).toBe(5);
    expect(delays).toEqual([2_000, 10_000, 2_000]);
    expect(report.review).toMatchObject({ sessionRetries: 3, passes: [{ submissions: 1 }] });
  });

  test("attempts are bounded and the queue still sees a Vibe connection error", async () => {
    const provider = new FakeProvider({ review: CLOSED });
    const { report, delays } = await run(provider);
    expect(provider.requests).toHaveLength(SESSION_RETRY_DELAYS_MS.length + 1);
    expect(delays).toEqual(SESSION_RETRY_DELAYS_MS);
    expect(report.status).toBe("error");
    expect(categorizeError(new Error(report.error))).toEqual({ category: "vibe_acp" });
  });

  test("terminal errors are not retried", async () => {
    const provider = new FakeProvider({ review: () => new Error("Unexpected ACP model: other") });
    const { report, delays } = await run(provider);
    expect(provider.requests).toHaveLength(1);
    expect(delays).toEqual([]);
    expect(report.review.sessionRetries).toBeUndefined();
  });

  test("an active review can finish after six minutes without being replayed", async () => {
    jest.useFakeTimers();
    try {
      const provider = new FakeProvider({
        onSession: (req) => {
          jest.advanceTimersByTime(5 * 60_000);
          req.onProgress?.();
          jest.advanceTimersByTime(65_000);
        },
      });
      const { report } = await run(provider);
      expect(report.status).toBe("ok");
      expect(provider.requests).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a stalled review and a continuously active review have separate limits", async () => {
    jest.useFakeTimers();
    try {
      for (const active of [false, true]) {
        const provider = new FakeProvider({
          onSession: (req) => {
            for (let minute = 1; minute <= 10; minute++) {
              jest.advanceTimersByTime(60_000);
              if (req.signal.aborted) break;
              if (active) req.onProgress?.();
            }
          },
        });
        const { report } = await run(provider);
        expect(report.errorCode).toBe("session_timeout");
        expect(report.error).toContain(active ? "session timeout after 600000 ms" : "session idle timeout after 360000 ms");
        expect(provider.requests).toHaveLength(1);
      }
    } finally {
      jest.useRealTimers();
    }
  });

  test("progress cannot override a fixed limit, even if the provider returns a late result", async () => {
    jest.useFakeTimers();
    try {
      const provider = new FakeProvider();
      const { report } = await run(provider, {
        reviewTimeoutMs: 100,
        providerFactory: () => ({
          id: "late",
          async runSession(req) {
            jest.advanceTimersByTime(75);
            req.onProgress?.();
            jest.advanceTimersByTime(30);
            return { model: req.model, submissions: [], trace: [] };
          },
        }),
      });
      expect(report).toMatchObject({ status: "error", errorCode: "session_timeout", findings: [] });
    } finally {
      jest.useRealTimers();
    }
  });

  test("a session killed by its own time budget is a timeout, not a lost connection", async () => {
    const provider = new FakeProvider({
      onSession: async ({ signal }) => {
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
        throw CLOSED();
      },
    });
    const { report, delays } = await run(provider, { reviewTimeoutMs: 20 });
    expect(provider.requests).toHaveLength(1);
    expect(delays).toEqual([]);
    expect(report).toMatchObject({ errorCode: "session_timeout", error: expect.stringContaining("session timeout after 20 ms") });
  });

  test("our own signals are recognized whatever the provider reports", async () => {
    for (const text of ["The operation was aborted", "Missing review submission", "ACP connection closed"]) {
      const onSession = async ({ signal }: ProviderSessionRequest) => {
        // Like acp.ts, a signal already aborted ends the session at once.
        if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve));
        throw new Error(text);
      };
      const timedOut = await run(new FakeProvider({ onSession }), { reviewTimeoutMs: 20 });
      expect(timedOut.report.errorCode).toBe("session_timeout");
      const cancelled = await run(new FakeProvider({ onSession }), { signal: AbortSignal.abort(new Error("cancelled by an administrator")) });
      expect(cancelled.report.errorCode).toBeUndefined();
      expect(cancelled.report.error).toContain("cancelled by an administrator");
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error("cancelled by an administrator")), 20);
      expect((await run(new FakeProvider({ onSession }), { signal: controller.signal })).report.error).toContain("cancelled");
      // A cancel after the checks, before the session starts: seen as a CI hang.
      const late = new AbortController();
      const checkPlan = async () => late.abort(new Error("cancelled by an administrator"));
      expect((await run(new FakeProvider({ onSession }), { signal: late.signal, checkPlan })).report.error).toContain("cancelled");
    }
    // A verification that runs out of time is terminal too.
    const verify = new FakeProvider({
      review: () => [VALID_FINDING],
      onSession: async ({ mode, signal }) => {
        if (mode === "verify") await new Promise((resolve) => signal.addEventListener("abort", resolve));
      },
    });
    expect((await run(verify, { verifyTimeoutMs: 20 })).report).toMatchObject({ errorCode: "session_timeout", findings: [] });
    // Ten reviews with real Git repositories: a slow CI runner needs more than 5 s.
  }, 30_000);

  test("the queue never restarts a timed-out or overdue job", async () => {
    for (const code of ["session_timeout", "review_deadline"] as const) {
      const report = { errorCode: code } as ReviewReport;
      const error = reviewFailure({ status: "error", reason: "Review session failed (m): session timeout after 1 ms", report });
      expect(categorizeError(error)).toEqual({ category: code });
      expect(isTransientCategory(code)).toBe(false);
      const queue = new WebhookQueue(":memory:");
      queue.enqueue("d", { action: "deep", requester: "a", number: 1, repoFullName: "o/r", installationId: 1 }, false);
      const job = queue.claimNext()!;
      expect(queue.fail(job.id, error)).toEqual({ retry: false, dead: true, category: code, detail: expect.any(Object) });
      expect(queue.claimNext()).toBeNull();
      // An administrator can still ask for it.
      expect(queue.retry(job.id).ok).toBe(true);
      queue.close();
    }
  });

  test("the job deadline stops a session, a backoff and the next session, after a cancellation", async () => {
    for (const during of ["session", "backoff", "next"]) {
      const controller = new AbortController();
      const provider = new FakeProvider({
        review: () => (during === "next" ? [VALID_FINDING] : CLOSED()),
        verify: () => CONFIRM,
        onSession: () => {
          if (during !== "backoff") controller.abort();
        },
      });
      // FakeProvider reports an aborted session by itself: hide the signal to end "next" normally.
      const factory = () => ({
        id: "fake",
        runSession: (req: ProviderSessionRequest) =>
          provider.runSession(during === "next" ? { ...req, signal: new AbortController().signal } : req),
      });
      const { report } = await run(provider, {
        providerFactory: factory,
        deadline: controller.signal,
        sleep: async () => controller.abort(),
      });
      expect(report).toMatchObject({ status: "error", errorCode: "review_deadline", findings: [] });
      expect(provider.requests).toHaveLength(1);
    }
    const both = await run(new FakeProvider(), {
      deadline: AbortSignal.abort(), signal: AbortSignal.abort(new Error("cancelled by an administrator")),
    });
    expect(both.report.errorCode).toBeUndefined();
    expect(both.report.error).toContain("cancelled");
  });

  test("a cancellation wins during a session and during the backoff", async () => {
    for (const during of ["session", "backoff"]) {
      const controller = new AbortController();
      const cancel = () => controller.abort(new Error("cancelled by an administrator"));
      const provider = new FakeProvider({
        review: () => {
          if (during === "session") cancel();
          return CLOSED();
        },
      });
      // The default timer is used for the backoff: only the abort can end it.
      const pending = run(provider, { signal: controller.signal, sleep: undefined });
      if (during === "backoff") setTimeout(cancel, 300);
      const started = Date.now();
      const { report } = await pending;
      expect(report.error).toContain("cancelled by an administrator");
      expect(provider.requests).toHaveLength(1);
      expect(Date.now() - started).toBeLessThan(SESSION_RETRY_DELAYS_MS[0]!);
    }
  });

  test("each attempt is charged once and the quota is checked before the next one", async () => {
    const monitor = new UsageMonitor(":memory:", { dailyTokens: 100_000 });
    const provider = new FakeProvider({
      review: CLOSED,
      onSession: (req) => {
        const id = `session-${provider.requests.length}`;
        req.onUsage!(id, usage);
        req.onUsage!(id, usage);
      },
    });
    await expect(run(provider, metering(monitor, "octo/demo#1"))).rejects.toBeInstanceOf(QuotaExceededError);
    expect(provider.requests).toHaveLength(2);
    expect(monitor.dailyUsed()).toBe(100_000);
    monitor.close();
  });
});

describe("active token limits", () => {
  const key = "octo/demo#1";

  test("a lost session without any measurement is replaced, then blocks the other reviews", async () => {
    for (const config of [{ dailyTokens: 1_000_000 }, { prTokens: 1_000_000 }]) {
      const monitor = new UsageMonitor(":memory:", config);
      const provider: FakeProvider = new FakeProvider({
        review: () => (provider.requests.length === 1 ? CLOSED() : [VALID_FINDING]),
        verify: () => CONFIRM,
        // Like the ACP provider: the callback runs before the session error is known.
        onSession: (req) => {
          const id = `s${provider.requests.length}`;
          if (id === "s1") req.onMissingUsage!(id);
          else req.onUsage!(id, usage);
        },
      });
      const { report, delays } = await run(provider, metering(monitor, key));
      expect(report).toMatchObject({ status: "ok", tokens: null, review: { sessionRetries: 1 } });
      expect(report.findings).toHaveLength(1);
      expect(delays).toEqual([2_000]);
      // The total stays unknown for everybody else.
      expect(monitor.prUsed(key)).toBeNull();
      expect(() => metering(monitor, key).checkQuota()).toThrow(QuotaExceededError);
      monitor.close();
    }
  });

  test("when every attempt is lost the connection error is reported and the next job is refused", async () => {
    const monitor = new UsageMonitor(":memory:", { dailyTokens: 1_000_000 });
    const provider: FakeProvider = new FakeProvider({
      review: CLOSED,
      onSession: (req) => req.onMissingUsage!(`s${provider.requests.length}`),
    });
    const { report } = await run(provider, metering(monitor, key));
    expect(provider.requests).toHaveLength(3);
    expect(categorizeError(new Error(report.error))).toEqual({ category: "vibe_acp" });
    await expect(run(provider, metering(monitor, key))).rejects.toBeInstanceOf(QuotaExceededError);
    expect(provider.requests).toHaveLength(3);
    monitor.close();
  });

  test("a finished session without measurement still fails closed", async () => {
    const monitor = new UsageMonitor(":memory:", { dailyTokens: 1_000_000 });
    const provider = new FakeProvider({ onSession: (req) => req.onMissingUsage!("s") });
    const { report } = await run(provider, metering(monitor, key));
    expect(report.error).toContain("Missing token measurement with active limits");
    expect(provider.requests).toHaveLength(1);
    monitor.close();
  });
});

describe("Vibe ACP process", () => {
  let dir = "";
  afterAll(() => rm(dir, { recursive: true, force: true }));

  // Speaks JSON-RPC over stdio. The first prompt records a submission, reports
  // its usage, then the process dies.
  const agent = (counter: string) => `#!/usr/bin/env bun
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const send = (payload) => console.log(JSON.stringify({jsonrpc:"2.0", ...payload}));
const model = process.env.VIBE_ACTIVE_MODEL;
const first = !existsSync(${JSON.stringify(counter)});
const sessionId = first ? "one" : "two";
for await (const line of console) {
  const {id, method} = JSON.parse(line);
  if (id == null) continue;
  let result;
  if (method === "initialize") result = {protocolVersion:1, agentCapabilities:{}};
  if (method === "session/new") result = {sessionId, configOptions:[{id:"model", name:"Model",
    type:"select", currentValue:model, options:[{value:model,name:model}]}]};
  if (method === "session/prompt") {
    writeFileSync(${JSON.stringify(counter)}, "started");
    appendFileSync("submissions.jsonl", ${JSON.stringify(JSON.stringify(VALID_FINDING) + "\n")});
    if (first) {
      send({method:"session/update", params:{sessionId, update:{sessionUpdate:"usage_update",
        used:1, size:9, _meta:{totalTokens:40, cachedTokens:0}}}});
      setTimeout(() => process.exit(1), 50);
      continue;
    }
    result = {stopReason:"end_turn", usage:{totalTokens:60, cachedReadTokens:0}};
  }
  send({id, result});
}`;

  test("a dead process is replaced, its submissions dropped and its tokens counted", async () => {
    dir = await mkdtemp(join(tmpdir(), "ntreview-retry-"));
    const command = join(dir, "agent.ts");
    const counter = join(dir, "started");
    await writeFile(command, agent(counter), { mode: 0o700 });
    const vibe = new VibeAcpProvider({ command });
    const verifier = new FakeProvider({
      verify: () => CONFIRM,
      onSession: (req) => req.onUsage!("verify", usage),
    });
    const { report, delays } = await run(vibe, { providerFactory: (mode) => (mode === "review" ? vibe : verifier) });
    expect(await readFile(counter, "utf8")).toBe("started");
    expect(report.status).toBe("ok");
    expect(delays).toEqual([2_000]);
    expect(report.review.passes).toEqual([{ model: "mistral-5-0-flash", inspections: 0, submissions: 1 }]);
    expect(report.tokens?.byModel).toEqual({ "mistral-5-0-flash": 100, "zai-glm-5-3": 50_000 });
  });
});
