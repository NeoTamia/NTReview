import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VibeAcpProvider } from "../src/acp.ts";
import { categorizeError } from "../src/github/queue.ts";
import { metering, QuotaExceededError } from "../src/metering.ts";
import { runReview, SESSION_RETRY_DELAYS_MS, type RunReviewOptions } from "../src/pipeline.ts";
import { isTransportFailure } from "../src/provider.ts";
import { usageFromAcp, UsageMonitor } from "../src/usage.ts";
import { FakeProvider, LIMITS_BASE, LIMITS_HEAD, makeRepo, VALID_FINDING } from "./helpers.ts";

const CLOSED = () => new Error("ACP connection closed");
const CONFIRM = [{ file: VALID_FINDING.file, line: 2, verdict: "confirm", evidence: "direct", reason: "ok" }];
const usage = usageFromAcp({ totalTokens: 80, cachedReadTokens: 30 })!;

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
    expect(report.error).toContain("session timeout after 20 ms");
    expect(categorizeError(new Error(report.error))).toEqual({ category: "timeout" });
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
    const monitor = new UsageMonitor(":memory:", { dailyTokens: 100 });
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
    expect(monitor.dailyUsed()).toBe(100);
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
    expect(report.tokens?.byModel).toEqual({ "mistral-5-0-flash": 100, "zai-glm-5-3": 50 });
  });
});
