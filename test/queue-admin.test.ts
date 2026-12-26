import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { CommandFeedback } from "../src/github/command-feedback.ts";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWebhookServer, type WebhookConfig } from "../src/github/server.ts";
import { MAX_ADMIN_RETRIES, WebhookQueue } from "../src/github/queue.ts";
import { COMMAND_EXPIRY_MS, MAX_PENDING_COMMANDS, QueueAdminChannel } from "../src/github/queue-admin.ts";
import { readQueueView } from "../src/github/queue-view.ts";
import { PlanPausedError } from "../src/plan.ts";
import type { PullRequestEvent } from "../src/github/webhook.ts";

let dir: string;
let queue: WebhookQueue;

const event: PullRequestEvent = {
  action: "opened",
  number: 7,
  repoFullName: "octo/demo",
  installationId: 1,
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  draft: false,
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ntreview-admin-test-"));
  queue = new WebhookQueue(join(dir, "queue.db"), { maxAttempts: 3, baseBackoffMs: 0, maxBackoffMs: 0 });
});

afterEach(() => {
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("administrative transitions", () => {
  test("cancels a pending job and retries it without changing the publish mode", () => {
    queue.enqueue("d1", event, false);
    const id = queue.claimNext()!.id;
    queue.fail(id, new Error("ECONNREFUSED")); // back to pending
    expect(queue.cancel(id)).toEqual({ ok: true, previous: "pending" });
    expect(queue.status(id)).toBe("cancelled");
    expect(queue.claimNext()).toBeNull();
    expect(queue.cancel(id)).toEqual({ ok: false, reason: "not_cancellable" });
    expect(queue.retry(id)).toEqual({ ok: true, previous: "cancelled" });
    const again = queue.claimNext()!;
    expect(again.id).toBe(id);
    expect(again.attempts).toBe(1);
    expect(again.publish).toBe(false);
    expect(again.adminRetries).toBe(1);
  });

  test("a cancelled running job cannot be completed, failed, parked or published", () => {
    queue.enqueue("d1", event, true);
    const job = queue.claimNext()!;
    expect(queue.cancel(job.id)).toEqual({ ok: true, previous: "running" });
    expect(queue.complete(job.id, "published")).toBe(false);
    expect(queue.fail(job.id, new Error("ECONNREFUSED")).inactive).toBe(true);
    queue.parkUntilUtcMidnight(job.id, "quota:day");
    expect(() => queue.markPublishing(job.id, "octo/demo#7@a:b")).toThrow();
    expect(queue.status(job.id)).toBe("cancelled");
    expect(queue.recover().running).toBe(0);
    expect(queue.status(job.id)).toBe("cancelled");
  });

  test("never cancels or retries a publication in progress or uncertain", () => {
    queue.enqueue("d1", event, true);
    const job = queue.claimNext()!;
    queue.markPublishing(job.id, "octo/demo#7@a:b");
    expect(queue.cancel(job.id)).toEqual({ ok: false, reason: "publishing" });
    queue.fail(job.id, new Error("network timeout"));
    expect(queue.status(job.id)).toBe("publishing");
    expect(queue.retry(job.id)).toEqual({ ok: false, reason: "publishing" });
  });

  test("only dead or cancelled jobs are retried, within a bounded number of retries", () => {
    queue.enqueue("d1", event, false);
    const job = queue.claimNext()!;
    expect(queue.retry(job.id)).toEqual({ ok: false, reason: "not_retryable" });
    queue.fail(job.id, Object.assign(new Error("denied"), { status: 401 }));
    expect(queue.status(job.id)).toBe("dead");
    for (let i = 0; i < MAX_ADMIN_RETRIES; i++) {
      expect(queue.retry(job.id).ok).toBe(true);
      const claimed = queue.claimNext()!;
      queue.fail(claimed.id, Object.assign(new Error("denied"), { status: 401 }));
    }
    expect(queue.retry(job.id)).toEqual({ ok: false, reason: "retry_limit" });
    expect(queue.retry(999)).toEqual({ ok: false, reason: "not_found" });
    expect(queue.cancel(999)).toEqual({ ok: false, reason: "not_found" });
  });

  test("parkUntil refunds an unspent attempt and keeps the reason", () => {
    queue.enqueue("d1", event, false);
    const job = queue.claimNext()!;
    queue.parkUntil(job.id, Date.now() + 3_600_000, "plan:reserve");
    expect(queue.status(job.id)).toBe("quota_wait");
    expect(queue.releaseQuotaWaits()).toBe(0);
    expect(queue.releaseQuotaWaits(Date.now() + 3_700_000)).toBe(1);
    const next = queue.claimNext()!;
    expect(next.attempts).toBe(1);
    expect(next.lastError).toBe("plan:reserve");
  });
});

describe("command channel", () => {
  test("deduplicates and bounds requests, rejects malformed rows", () => {
    const channel = new QueueAdminChannel(join(dir, "dash", "queue-admin.db"));
    try {
      expect(channel.request(1, "cancel", "local").ok).toBe(true);
      expect(channel.request(1, "cancel", "local")).toEqual({ ok: false, reason: "duplicate" });
      expect(channel.request(1, "retry", "token").ok).toBe(true);
      expect(() => channel.request(0, "cancel", "local")).toThrow();
      expect(() => channel.request(1, "delete" as never, "local")).toThrow();
      for (let i = 2; channel.requested(100).length < MAX_PENDING_COMMANDS; i++) channel.request(i, "cancel", "local");
      expect(channel.request(10_000, "cancel", "local")).toEqual({ ok: false, reason: "too_many" });
    } finally {
      channel.close();
    }
    // A tampered file: the worker rejects what it does not understand.
    const raw = new Database(join(dir, "dash", "queue-admin.db"));
    raw.query("INSERT INTO commands (job_id, action, requested_by, requested_at) VALUES ('1; DROP', 'cancel', 'local', 1)").run();
    raw.query("INSERT INTO commands (job_id, action, requested_by, requested_at) VALUES (1, 'purge', 'local', 1)").run();
    raw.close();
    const worker = new QueueAdminChannel(join(dir, "dash", "queue-admin.db"), { create: false });
    try {
      expect(worker.rejectMalformed()).toBe(2);
      expect(worker.requested(100).every((c) => c.action === "cancel" || c.action === "retry")).toBe(true);
    } finally {
      worker.close();
    }
  });

  test("the worker side never creates the file", () => {
    expect(() => new QueueAdminChannel(join(dir, "missing.db"), { create: false })).toThrow();
  });

  test("the dashboard expires stale requests and frees capacity while the worker is offline", () => {
    const channel = new QueueAdminChannel(join(dir, "dash", "queue-admin.db"));
    const now = Date.now();
    const stale = now - COMMAND_EXPIRY_MS - 1000;
    try {
      for (let i = 1; i <= MAX_PENDING_COMMANDS; i++) {
        expect(channel.request(i, "cancel", "local", stale).ok).toBe(true);
      }
      expect(channel.recent(100, now).every((command) => command.status === "expired")).toBe(true);
      expect(channel.request(10_000, "cancel", "local", now).ok).toBe(true);
    } finally {
      channel.close();
    }
  });

  test("command history stays bounded during repeated dashboard writes", () => {
    const path = join(dir, "dash", "queue-admin.db");
    const channel = new QueueAdminChannel(path);
    try {
      for (let i = 1; i <= 550; i++) {
        const result = channel.request(i, "cancel", "local", 1);
        if (result.ok) channel.resolve(result.command.id, "applied", null, 1);
      }
      channel.recent(1, 2);
    } finally {
      channel.close();
    }
    const raw = new Database(path, { readonly: true });
    try {
      expect((raw.query("SELECT COUNT(*) AS n FROM commands").get() as { n: number }).n).toBe(500);
    } finally {
      raw.close();
    }
  });
});

describe("sanitized queue view", () => {
  test("returns whitelisted fields only and computes allowed actions", () => {
    const secretEvent = { ...event, token: "ghs_secret", repoFullName: "octo/demo" } as PullRequestEvent;
    queue.enqueue("d1", secretEvent, false);
    queue.enqueue("d2", { ...event, repoFullName: "<script>/x" }, true);
    queue.enqueue("d3", event, true);
    const first = queue.claimNext()!;
    queue.fail(first.id, Object.assign(new Error("ghs_secret leaked at /home/x"), { status: 401 }));
    const second = queue.claimNext()!;
    const third = queue.claimNext()!;
    queue.markPublishing(third.id, "octo/demo#7@a:b");
    const raw = new Database(join(dir, "queue.db"));
    raw.query("UPDATE jobs SET last_error = 'Error: token ghs_secret' WHERE id = ?").run(second.id);
    raw.close();

    const view = readQueueView(join(dir, "queue.db"), { limit: 1000 });
    expect(view.available).toBe(true);
    expect(view.limit).toBe(200);
    const text = JSON.stringify(view);
    expect(text).not.toContain("ghs_secret");
    expect(text).not.toContain("/home");
    expect(text).not.toContain("<script>");
    expect(text).not.toContain("event_json");
    const byId = new Map(view.jobs.map((j) => [j.id, j]));
    expect(byId.get(first.id)).toMatchObject({
      repo: "octo/demo", number: 7, status: "dead", error: "github_auth:401", canRetry: true, canCancel: false,
    });
    expect(byId.get(second.id)).toMatchObject({ repo: null, status: "running", error: "unknown", canCancel: true });
    expect(byId.get(third.id)).toMatchObject({
      status: "publishing", canCancel: false, canRetry: false, publicationUncertain: true,
    });
    expect(readQueueView(join(dir, "queue.db"), { status: "dead" }).jobs.map((j) => j.id)).toEqual([first.id]);
    expect(readQueueView(join(dir, "nope.db")).available).toBe(false);
  });
});

describe("webhook worker applies dashboard commands", () => {
  function makeConfig(): WebhookConfig {
    return {
      secret: "s", appId: "1", privateKeyPem: "unused", cacheDir: dir,
      statePath: join(dir, "state.json"), publish: true, port: 0, host: "127.0.0.1",
      queuePath: join(dir, "worker-queue.db"), usagePath: join(dir, "usage.db"),
      adminPath: join(dir, "dash", "queue-admin.db"),
    };
  }

  async function waitFor(check: () => boolean, ms = 5000) {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error("timeout");
      await Bun.sleep(10);
    }
  }

  test("cancelling a running job aborts it before publication; retry runs it again", async () => {
    const config = makeConfig();
    const inspect = new WebhookQueue(config.queuePath!);
    const channel = new QueueAdminChannel(config.adminPath!);
    inspect.enqueue("d1", event, true);
    const started = Promise.withResolvers<void>();
    let runs = 0;
    let publishedAfterCancel = false;
    const server = createWebhookServer(config, {
      adminPollMs: 20,
      handleJob: async (_job, _cfg, context) => {
        runs++;
        if (runs === 1) {
          started.resolve();
          await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve()));
          try {
            context.assertActive();
            publishedAfterCancel = true;
          } catch {
            // the real flow stops here, before markPublishing
          }
          throw new Error("Review session failed: aborted");
        }
        return "dry-run";
      },
      log: () => {},
    });
    server.listen(0, "127.0.0.1");
    try {
      await started.promise;
      expect(inspect.status(1)).toBe("running");
      const cancel = channel.request(1, "cancel", "local");
      expect(cancel.ok).toBe(true);
      await waitFor(() => channel.recent(5).some((c) => c.action === "cancel" && c.status === "applied"));
      await waitFor(() => inspect.status(1) === "cancelled");
      await Bun.sleep(50);
      expect(inspect.status(1)).toBe("cancelled");
      expect(publishedAfterCancel).toBe(false);

      expect(channel.request(1, "retry", "local").ok).toBe(true);
      await waitFor(() => inspect.status(1) === "done");
      expect(runs).toBe(2);
      expect(channel.recent(5).find((c) => c.action === "retry")).toMatchObject({ status: "applied", reason: "from:cancelled" });
    } finally {
      server.close();
      channel.close();
      inspect.close();
    }
  });

  test("an admin retry reports queued while a different job occupies the worker", async () => {
    const config = makeConfig();
    const channel = new QueueAdminChannel(config.adminPath!);
    queue.enqueue("first", event, false);
    queue.enqueue("command", { action: "rerun", commentId: 81, installationId: 1,
      requester: "alex", number: 7, repoFullName: "octo/demo" }, true);
    queue.cancel(2);
    const held = Promise.withResolvers<void>();
    const feedback = spyOn(CommandFeedback.prototype, "update").mockResolvedValue(undefined);
    const server = createWebhookServer(config, {
      queue, adminPollMs: 20, log: () => {},
      handleJob: async () => { await held.promise; return "ok"; },
    });
    server.listen(0, "127.0.0.1");
    try {
      await waitFor(() => queue.status(1) === "running");
      expect(channel.request(2, "retry", "local").ok).toBe(true);
      await waitFor(() => queue.status(2) === "pending");
      expect(feedback.mock.calls.some(([job]) => job?.id === 2 && job.status === "pending")).toBe(true);
    } finally {
      const drained = new Promise(resolve => server.once("drained", resolve));
      server.close();
      held.resolve();
      await drained;
      feedback.mockRestore();
      channel.close();
    }
  });

  test("expired, invalid and publishing requests are refused", async () => {
    const config = makeConfig();
    const inspect = new WebhookQueue(config.queuePath!);
    const channel = new QueueAdminChannel(config.adminPath!);
    inspect.enqueue("d1", event, true);
    inspect.enqueue("d2", event, true);
    const publishing = inspect.claimNext()!;
    inspect.markPublishing(publishing.id, "octo/demo#7@a:b");
    const held = Promise.withResolvers<void>();
    channel.request(2, "cancel", "local", Date.now() - COMMAND_EXPIRY_MS - 1000);
    channel.request(publishing.id, "cancel", "local");
    channel.request(publishing.id, "retry", "token");
    const server = createWebhookServer(config, {
      adminPollMs: 20,
      handleJob: async () => {
        await held.promise;
        return "done";
      },
      log: () => {},
    });
    server.listen(0, "127.0.0.1");
    try {
      await waitFor(() => channel.requested().length === 0);
      const outcomes = channel.recent(10).map((c) => [c.action, c.status, c.reason]);
      expect(outcomes).toContainEqual(["cancel", "expired", "expired"]);
      expect(outcomes).toContainEqual(["cancel", "rejected", "publishing"]);
      expect(outcomes).toContainEqual(["retry", "rejected", "publishing"]);
      expect(inspect.status(publishing.id)).toBe("publishing");
    } finally {
      held.resolve();
      server.close();
      channel.close();
      inspect.close();
    }
  });

  test("a plan pause parks the job until the renewal without spending an attempt", async () => {
    const config = makeConfig();
    const inspect = new WebhookQueue(config.queuePath!);
    inspect.enqueue("d1", event, false);
    const resumeAt = Date.now() + 2 * 3_600_000;
    const handled = Promise.withResolvers<void>();
    const server = createWebhookServer(config, {
      handleJob: async () => {
        handled.resolve();
        throw new PlanPausedError({
          action: "pause", reason: "reserve", usagePercentage: 85, snapshotAt: new Date().toISOString(),
          resetAt: new Date(resumeAt - 60_000).toISOString(), resumeAt, at: Date.now(),
        });
      },
      log: () => {},
    });
    server.listen(0, "127.0.0.1");
    try {
      await handled.promise;
      await waitFor(() => inspect.status(1) === "quota_wait");
      const view = readQueueView(config.queuePath!);
      expect(view.jobs[0]).toMatchObject({ status: "quota_wait", attempts: 0, error: "plan:reserve", nextAttemptAt: resumeAt });
    } finally {
      server.close();
      inspect.close();
    }
  });
});
