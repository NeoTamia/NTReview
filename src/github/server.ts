// HTTP entry point for the GitHub App webhook. Verifies the HMAC-SHA256
// signature of every POST /webhook, filters PR events and review commands.
// Accepted deliveries are persisted to a SQLite queue BEFORE the 202 response
// and deduplicated by X-GitHub-Delivery. A single sequential worker processes
// jobs with bounded retries and backoff. Interrupted jobs are recovered on
// startup; jobs interrupted mid-publication ('publishing') are never blindly
// reposted. Configuration comes from the environment; publishing inline
// comments requires the explicit NTREVIEW_PUBLISH=1 at runtime (dry-run
// otherwise). A job's publish mode is captured at enqueue time and additionally
// checked against the current config before any GitHub write.
import { createServer, type Server } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { installationOctokit } from "./auth.ts";
import { reviewPullRequest } from "./pr.ts";
import { WebhookQueue, type QueuedJob } from "./queue.ts";
import { ReviewStore } from "./store.ts";
import { UsageMonitor, quotaConfigFromEnv, type QuotaConfig } from "../usage.ts";
import { metering, QuotaExceededError } from "../metering.ts";
import {
  parseDeepComment,
  parsePullRequestEvent,
  verifySignature,
  type PullRequestEvent,
} from "./webhook.ts";

export interface WebhookConfig {
  secret: string;
  appId: string;
  privateKeyPem: string;
  cacheDir: string;
  statePath: string;
  publish: boolean;
  port: number;
  host: string;
  model?: string;
  verifyModel?: string;
  /** SQLite queue database path. Default: <cacheDir>/queue.db */
  queuePath?: string;
  /** SQLite usage database path. Default: <cacheDir>/usage.db */
  usagePath?: string;
  quotas?: QuotaConfig;
}

const MAX_BODY_BYTES = 1_000_000;

export async function configFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<WebhookConfig> {
  const secret = env.NTREVIEW_WEBHOOK_SECRET;
  const appId = env.NTREVIEW_GITHUB_APP_ID;
  if (!secret) throw new Error("NTREVIEW_WEBHOOK_SECRET is required");
  if (!appId) throw new Error("NTREVIEW_GITHUB_APP_ID is required");
  let privateKeyPem: string | undefined;
  if (env.NTREVIEW_GITHUB_PRIVATE_KEY_PATH) {
    privateKeyPem = await readFile(env.NTREVIEW_GITHUB_PRIVATE_KEY_PATH, "utf8");
  } else if (env.NTREVIEW_GITHUB_PRIVATE_KEY) {
    privateKeyPem = env.NTREVIEW_GITHUB_PRIVATE_KEY.replace(/\\n/g, "\n");
  }
  if (!privateKeyPem) {
    throw new Error("NTREVIEW_GITHUB_PRIVATE_KEY_PATH or NTREVIEW_GITHUB_PRIVATE_KEY is required");
  }
  const cacheDir = env.NTREVIEW_CACHE_DIR ?? join(process.cwd(), ".ntreview", "cache");
  return {
    secret,
    appId,
    privateKeyPem,
    cacheDir,
    statePath: env.NTREVIEW_STATE_PATH ?? join(process.cwd(), ".ntreview", "reviewed.json"),
    publish: env.NTREVIEW_PUBLISH === "1",
    port: Number(env.NTREVIEW_PORT ?? 8787),
    host: env.NTREVIEW_HOST ?? "127.0.0.1",
    model: env.NTREVIEW_MODEL,
    verifyModel: env.NTREVIEW_VERIFY_MODEL,
    queuePath: env.NTREVIEW_QUEUE_PATH ?? join(cacheDir, "queue.db"),
    quotas: quotaConfigFromEnv(env),
    usagePath: env.NTREVIEW_USAGE_PATH ?? join(cacheDir, "usage.db"),
  };
}

export interface WebhookServerOptions {
  /** Injectable for tests; defaults to the real GitHub review flow. */
  handleJob?: (job: QueuedJob, config: WebhookConfig) => Promise<string>;
  log?: (message: string) => void;
  /** Injectable queue for tests. */
  queue?: WebhookQueue;
  /** Injectable usage monitor for tests. */
  usageMonitor?: UsageMonitor;
}

/**
 * Process one queued job. Returns a compact result label for persistence.
 * Handles result objects with status="error" (not just thrown exceptions).
 * Checks quota before starting; parks until UTC midnight when exhausted.
 * Marks 'publishing' before any GitHub write when both the job and the
 * current config allow publication.
 */
async function defaultHandleJob(
  job: QueuedJob,
  config: WebhookConfig,
  queue: WebhookQueue,
  usage: UsageMonitor,
): Promise<string> {
  const event = job.event;
  const [owner, repo] = event.repoFullName.split("/");
  if (!owner || !repo) throw new Error(`Bad repository name: ${event.repoFullName}`);

  const reviewKey = `${event.repoFullName}#${event.number}`;

  const { octokit, gitToken } = await installationOctokit(
    config.appId,
    config.privateKeyPem,
    event.installationId,
  );
  const store = new ReviewStore(config.statePath);
  const startTime = Date.now() / 1000;

  // Publication requires BOTH the job's captured publish mode AND the
  // current config. A dry-run job enqueued before NTREVIEW_PUBLISH=1 was set
  // must not suddenly publish on retry.
  const effectivePublish = job.publish && config.publish;

  const result = await reviewPullRequest(
    {
      octokit,
      gitToken,
      store,
      cacheDir: config.cacheDir,
      publish: effectivePublish,
      reviewOptions: {
        model: config.model,
        verifyModel: config.verifyModel,
        ...metering(usage, reviewKey),
      },
      saveReport: async (report) => {
        const dir = join(config.cacheDir, "reports", owner, repo);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const suffix = event.action === "deep" ? "-deep" : "";
        const output = join(dir, `${event.number}-${report.head}${suffix}.json`);
        await writeFile(output, JSON.stringify(report, null, 2), { mode: 0o600 });
        const endTime = Date.now() / 1000;
        const timing = {
          start: startTime,
          end: endTime,
          elapsed: endTime - startTime,
          code: report.status === "ok" ? 0 : 1,
        };
        await writeFile(
          output.replace(/\.json$/, ".timing.json"),
          JSON.stringify(timing),
          { mode: 0o600 },
        );
      },
      // Called immediately before the GitHub createReview call so the queue
      // can persist the 'publishing' status. On crash recovery, publishing
      // jobs are NOT replayed (uncertain outcome, no blind repost).
      beforePublish: (head, base) => {
        queue.markPublishing(job.id, `${reviewKey}@${head}:${base}`);
      },
    },
    {
      owner,
      repo,
      number: event.number,
      ...(event.action === "deep"
        ? { requester: event.requester }
        : { headSha: event.headSha, baseSha: event.baseSha }),
    },
  );

  // Handle result objects with error status. QuotaExceededError propagates
  // from the pipeline. Classify other failures using the queue retry policy.
  if (result.status === "error") {
    const err = new Error(result.reason ?? "review failed");
    err.name = "ReviewFailedError";
    throw err;
  }
  return result.status;
}

export function createWebhookServer(
  config: WebhookConfig,
  options: WebhookServerOptions = {},
): Server {
  const log = options.log ?? ((message: string) => console.error(message));
  const queue =
    options.queue ?? new WebhookQueue(config.queuePath ?? join(config.cacheDir, "queue.db"));
  let usage = options.usageMonitor;
  let releaseWorker: (() => void) | undefined;
  const handleJob = options.handleJob ??
    ((job: QueuedJob, cfg: WebhookConfig) => defaultHandleJob(job, cfg, queue, usage!));

  function dispose() {
    if (!options.usageMonitor) usage?.close();
    if (!options.queue) queue.close();
    releaseWorker?.();
    server.emit("drained");
  }

  // Sequential worker: one job at a time, polling for pending work.
  // Started on 'listening' (not at creation) and stopped on 'close'.
  let workerRunning = false;
  let stopped = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  const WORKER_POLL_MS = 500;

  async function workerLoop(): Promise<void> {
    if (workerRunning || stopped) return;
    workerRunning = true;
    try {
      for (;;) {
        if (stopped) break;
        // Release quota-parked jobs whose wait has elapsed (daily reset).
        queue.releaseQuotaWaits();
        const job = queue.claimNext();
        if (!job) break; // No work ready; poll again after a delay.
        try {
          const result = await handleJob(job, config);
          queue.complete(job.id, result);
          log(`job ${job.id} (${job.deliveryId}): ${result}`);
        } catch (error) {
          if (error instanceof QuotaExceededError) {
            if (error.scope === "day") {
              queue.parkUntilUtcMidnight(job.id, "quota:day", error.consumed);
              log(`job ${job.id}: daily quota exhausted`);
            } else {
              // PR quota covers all revisions — it does not reset daily.
              // Mark terminal (dead) rather than looping forever.
              queue.fail(job.id, error);
              log(`job ${job.id}: PR quota exhausted (${error.key}), terminal`);
            }
          } else {
            const { retry, dead, category } = queue.fail(job.id, error);
            if (dead) log(`job ${job.id}: dead (${category})`);
            else if (retry) log(`job ${job.id}: retry scheduled (${category})`);
            else log(`job ${job.id}: check publication manually (${category})`);
          }
        }
      }
    } finally {
      workerRunning = false;
      if (stopped) dispose();
    }
  }

  const server = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("ok");
        return;
      }
      if (req.method !== "POST" || req.url !== "/webhook") {
        res.writeHead(404);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of req) {
          const buffer = chunk as Buffer;
          size += buffer.length;
          if (size > MAX_BODY_BYTES) {
            res.writeHead(413);
            res.end("body too large");
            return;
          }
          chunks.push(buffer);
        }
      } catch {
        res.destroy();
        return;
      }
      const raw = Buffer.concat(chunks);
      const signatureHeader = req.headers["x-hub-signature-256"];
      const signature = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
      if (!verifySignature(config.secret, raw, signature)) {
        res.writeHead(401);
        res.end("invalid signature");
        return;
      }
      const kind = req.headers["x-github-event"];
      if (kind !== "pull_request" && kind !== "issue_comment") {
        res.writeHead(202);
        res.end("ignored");
        return;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(raw.toString("utf8"));
      } catch {
        res.writeHead(400);
        res.end("invalid JSON");
        return;
      }
      const event =
        kind === "issue_comment" ? parseDeepComment(payload) : parsePullRequestEvent(payload);
      if (!event) {
        res.writeHead(202);
        res.end("ignored");
        return;
      }

      // Persist BEFORE responding 202. Deduplicate by X-GitHub-Delivery.
      const deliveryId = req.headers["x-github-delivery"];
      if (typeof deliveryId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(deliveryId)) {
        res.writeHead(400);
        res.end("missing or invalid delivery id");
        return;
      }
      const enqueued = queue.enqueue(deliveryId, event, config.publish);
      if (!enqueued) {
        res.writeHead(202);
        res.end("duplicate");
        return;
      }

      res.writeHead(202);
      res.end("accepted");
      // Kick the worker for the new job.
      wake();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!res.headersSent) {
        res.writeHead(500);
        res.end("internal error");
      }
      log(`request error: ${message}`);
    }
  });

  function wake() {
    void workerLoop().catch(() => log("worker error accessing queue"));
  }

  server.on("listening", () => {
    try {
      releaseWorker = queue.acquireWorker();
      if (!options.handleJob) {
        usage ??= new UsageMonitor(config.usagePath ?? join(config.cacheDir, "usage.db"), config.quotas);
      }
      const recovered = queue.recover();
      if (recovered.running > 0) log(`recovered ${recovered.running} interrupted job(s)`);
      if (recovered.publishing > 0)
        log(`${recovered.publishing} job(s) interrupted during publication — manual review needed`);
      pollTimer = setInterval(wake, WORKER_POLL_MS);
      pollTimer.unref?.();
      wake();
    } catch (error) {
      server.close();
      server.emit("error", error);
    }
  });

  server.on("close", () => {
    stopped = true;
    if (pollTimer) clearInterval(pollTimer);
    if (!workerRunning) dispose();
  });

  return server;
}
