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
// Administrative cancel/retry requests written by the dashboard into
// queue-admin.db are applied here, by the process that owns the queue; a
// cancelled running job is aborted and can no longer publish. The optional
// Vibe plan guard (plan.ts) pauses jobs before any spending and resumes them
// after the plan renews.
import { createServer, type Server } from "node:http";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CommandFeedback, type ReviewSummary } from "./command-feedback.ts";
import { finishCheck, prepareCheck, scanDiscussions } from "./discussions.ts";
import { appLogin, installationOctokit, resolveThread } from "./auth.ts";
import { releaseRemote } from "../sandbox.ts";
import { reviewPullRequest, type PullRequestResult } from "./pr.ts";
import type { ReviewReport } from "../pipeline.ts";
import { PublicationRefusedError, WebhookQueue, type QueuedJob } from "./queue.ts";
import { formatErrorDetail, type ErrorDetail } from "./error-detail.ts";
import { COMMAND_EXPIRY_MS, QueueAdminChannel } from "./queue-admin.ts";
import { ReviewStore } from "./store.ts";
import { removeStaleTemporaries } from "../durable.ts";
import { UsageMonitor, quotaConfigFromEnv, type AccountBudget, type QuotaConfig } from "../usage.ts";
import { metering, QuotaExceededError } from "../metering.ts";
import { PlanGate, planHooks, PlanPausedError } from "../plan.ts";
import { readBudgetWithoutPrompt } from "../acp.ts";
import { allowedModelsFromEnv } from "../repo-config.ts";
import { BOT_PR_COMMENT, extractPrAuthor, isBotAuthor } from "./bot-detector.ts";
import { SqliteErrorCommentStore, upsertErrorComment, clearErrorComment } from "./error-comment.ts";
import {
  DEFAULT_APP_SLUG,
  parseCommentCommand,
  parsePullRequestEvent,
  verifySignature,
  type PullRequestEvent,
} from "./webhook.ts";

export interface WebhookConfig {
  secret: string;
  appId: string;
  /** Name a PR comment mentions to run a command (@ntreview review). */
  appSlug?: string;
  /** Request changes while confirmed findings remain (default), or only comment. */
  requestChanges?: boolean;
  /** Approve a pull request reviewed in full with no confirmed issue (default). */
  approve?: boolean;
  /** Runner of sandboxed verifier scripts (src/sandbox.ts), when set up. */
  runner?: { socket: string; token: string };
  privateKeyPem: string;
  cacheDir: string;
  statePath: string;
  publish: boolean;
  /**
   * Lowercased owner/repo names allowed to publish when publish is on.
   * Undefined ("*"): every repository the App is installed on.
   */
  publishRepos?: ReadonlySet<string>;
  port: number;
  host: string;
  /** False when Nook exposes a public tunnel: only POST /webhook remains. */
  healthEndpoint?: boolean;
  model?: string;
  verifyModel?: string;
  /** SQLite queue database path. Default: <cacheDir>/queue.db */
  queuePath?: string;
  /** SQLite usage database path. Default: <cacheDir>/usage.db */
  usagePath?: string;
  quotas?: QuotaConfig;
  /**
   * Dashboard command channel (queue-admin.db). Default:
   * <NTREVIEW_DASHBOARD_DATA or ./.ntreview/dashboard>/queue-admin.db.
   * Only read when the dashboard has created it.
   */
  adminPath?: string;
  /** Operator allowlist of models a repository may select (NTREVIEW_ALLOWED_MODELS). */
  allowedModels?: string[];
  /** Time limit of one job (NTREVIEW_JOB_TIMEOUT_MINUTES). Default: 90 minutes. */
  jobTimeoutMs?: number;
  /** Total session timeout in ms (NTREVIEW_REVIEW_TIMEOUT_MS). Default: 10 min. */
  reviewTimeoutMs?: number;
  /** Idle session timeout in ms (NTREVIEW_REVIEW_IDLE_MS). Default: 6 min. */
  reviewIdleMs?: number;
  /** Post a comment on the PR when an automatic review fails terminally. Default: true. */
  errorComments?: boolean;
  /** Base URL of the dashboard, used in error comments for the details link. */
  dashboardUrl?: string;
}

/** Per-job context handed to the job handler. */
export interface JobContext extends ReviewSummary {
  /** Aborted when an administrator cancels the running job. */
  signal: AbortSignal;
  /** Throws when the job is no longer active (cancelled). */
  assertActive: () => void;
}

export class JobCancelledError extends Error {
  constructor() {
    super("job cancelled by an administrator");
    this.name = "JobCancelledError";
  }
}

const MAX_BODY_BYTES = 1_000_000;

/**
 * Shared deadline for all batches, passes, retries and verifications.
 * Large diffs may exhaust it even when individual sessions are healthy.
 */
export const DEFAULT_JOB_TIMEOUT_MS = 90 * 60_000;

/** Parse NTREVIEW_JOB_TIMEOUT_MINUTES. An invalid value stops the server. */
export function jobTimeoutFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = env.NTREVIEW_JOB_TIMEOUT_MINUTES;
  if (raw === undefined || raw === "") return DEFAULT_JOB_TIMEOUT_MS;
  const minutes = Number(raw);
  if (!/^\d+$/.test(raw) || minutes < 10 || minutes > 1440) {
    throw new Error("NTREVIEW_JOB_TIMEOUT_MINUTES must be an integer between 10 and 1440");
  }
  return minutes * 60_000;
}

/** Parse an optional integer env var in milliseconds. Returns undefined when unset. */
function intFromEnv(env: NodeJS.ProcessEnv, key: string): number | undefined {
  const raw = env[key];
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${key} must be a positive integer (milliseconds)`);
  }
  return value;
}

/**
 * NTREVIEW_PUBLISH_REPOS: a comma-separated owner/repo list, or "*" for every
 * repository (undefined). With NTREVIEW_PUBLISH=1 the variable is required, so
 * a missing or misspelt line never opens publication to the whole installation.
 */
export function publishReposFromEnv(env: NodeJS.ProcessEnv): ReadonlySet<string> | undefined {
  const raw = env.NTREVIEW_PUBLISH_REPOS?.trim();
  if (!raw) {
    if (env.NTREVIEW_PUBLISH === "1") {
      throw new Error("NTREVIEW_PUBLISH=1 requires NTREVIEW_PUBLISH_REPOS (owner/repo list, or * for every repository)");
    }
    return new Set();
  }
  if (raw === "*") return undefined;
  const repos = new Set<string>();
  for (const entry of raw.split(",")) {
    const name = entry.trim();
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name)) {
      throw new Error(`NTREVIEW_PUBLISH_REPOS: invalid repository "${name}", expected owner/repo`);
    }
    repos.add(name.toLowerCase());
  }
  return repos;
}

/** Whether a job for this repository may publish under the current config. */
export function publishesTo(config: Pick<WebhookConfig, "publish" | "publishRepos">, repoFullName: string): boolean {
  if (!config.publish) return false;
  return !config.publishRepos || config.publishRepos.has(repoFullName.toLowerCase());
}

/** The runner, from NTREVIEW_RUNNER_SOCKET and NTREVIEW_RUNNER_TOKEN_FILE, both or neither. */
async function runnerFromEnv(env: NodeJS.ProcessEnv): Promise<{ runner?: { socket: string; token: string } }> {
  const socket = env.NTREVIEW_RUNNER_SOCKET?.trim();
  const tokenFile = env.NTREVIEW_RUNNER_TOKEN_FILE?.trim();
  if (!socket && !tokenFile) return {};
  if (!socket || !tokenFile) throw new Error("NTREVIEW_RUNNER_SOCKET and NTREVIEW_RUNNER_TOKEN_FILE go together");
  const token = (await readFile(tokenFile, "utf8")).trim();
  if (token.length < 32) throw new Error("NTREVIEW_RUNNER_TOKEN_FILE must hold a token of at least 32 characters");
  return { runner: { socket, token } };
}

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
  const appSlug = env.NTREVIEW_GITHUB_APP_SLUG?.trim() || DEFAULT_APP_SLUG;
  if (!/^[a-z0-9][a-z0-9-]{0,38}$/i.test(appSlug)) throw new Error("NTREVIEW_GITHUB_APP_SLUG is not a GitHub App name");
  return {
    secret,
    appId,
    appSlug,
    requestChanges: env.NTREVIEW_REQUEST_CHANGES !== "0",
    approve: env.NTREVIEW_APPROVE !== "0",
    ...(await runnerFromEnv(env)),
    privateKeyPem,
    cacheDir,
    statePath: env.NTREVIEW_STATE_PATH ?? join(process.cwd(), ".ntreview", "reviewed.json"),
    publish: env.NTREVIEW_PUBLISH === "1",
    publishRepos: publishReposFromEnv(env),
    port: Number(env.NTREVIEW_PORT ?? 8787),
    host: env.NTREVIEW_HOST ?? "127.0.0.1",
    healthEndpoint: env.NOOK_TUNNEL_URL ? false : undefined,
    model: env.NTREVIEW_MODEL,
    verifyModel: env.NTREVIEW_VERIFY_MODEL,
    queuePath: env.NTREVIEW_QUEUE_PATH ?? join(cacheDir, "queue.db"),
    quotas: quotaConfigFromEnv(env),
    usagePath: env.NTREVIEW_USAGE_PATH ?? join(cacheDir, "usage.db"),
    adminPath: env.NTREVIEW_QUEUE_ADMIN_PATH ??
      join(env.NTREVIEW_DASHBOARD_DATA ?? join(process.cwd(), ".ntreview", "dashboard"), "queue-admin.db"),
    allowedModels: allowedModelsFromEnv(env),
    jobTimeoutMs: jobTimeoutFromEnv(env),
    reviewTimeoutMs: intFromEnv(env, "NTREVIEW_REVIEW_TIMEOUT_MS"),
    reviewIdleMs: intFromEnv(env, "NTREVIEW_REVIEW_IDLE_MS"),
    errorComments: env.NTREVIEW_ERROR_COMMENTS !== "0",
    dashboardUrl: env.NTREVIEW_DASHBOARD_URL,
  };
}

export interface WebhookServerOptions {
  /** Injectable for tests; defaults to the real GitHub review flow. */
  handleJob?: (job: QueuedJob, config: WebhookConfig, context: JobContext) => Promise<string>;
  log?: (message: string) => void;
  /** Injectable queue for tests. */
  queue?: WebhookQueue;
  /** Injectable usage monitor for tests. */
  usageMonitor?: UsageMonitor;
  /** Injectable no-prompt budget reader for tests (plan guard). */
  readBudget?: () => Promise<AccountBudget | null>;
  /** Admin command polling interval in ms (default 1000). */
  adminPollMs?: number;
}

/**
 * Error handed to the queue for a failed review, with its stable cause: the
 * errorCode as `code`, the class name and code of the original error as
 * `cause`. A refused publication becomes a PublicationRefusedError: the job may
 * then leave 'publishing'. A failed publication keeps its HTTP status for the label.
 */
export function reviewFailure(result: PullRequestResult): Error {
  const message = result.reason ?? "review failed";
  const { publication } = result;
  if (publication?.refused && publication.status !== undefined) {
    return new PublicationRefusedError(publication.status, message, publication.headers);
  }
  const error = new Error(message);
  error.name = "ReviewFailedError";
  const code = result.errorCode ?? result.report?.errorCode;
  if (result.report?.errorCause) error.cause = result.report.errorCause;
  return Object.assign(
    error,
    code ? { code } : {},
    publication?.status !== undefined ? { status: publication.status } : {},
  );
}

/** " - <detail>" for a log line, already redacted by the queue. */
function why(detail: ErrorDetail): string {
  return ` - ${formatErrorDetail(detail)}`;
}

/**
 * Latest successful report saved for a head: a rerun after a deep review
 * writes the newer one. The deep one wins a tie, being the most complete.
 * Null when missing or unreadable: the review is then a full one.
 */
export async function loadSavedReport(dir: string, number: number, head: string): Promise<ReviewReport | null> {
  let latest: { report: ReviewReport; at: number } | null = null;
  for (const suffix of ["-deep", ""]) {
    try {
      const path = join(dir, `${number}-${head}${suffix}.json`);
      const report = JSON.parse(await readFile(path, "utf8")) as ReviewReport;
      const at = (await stat(path)).mtimeMs;
      if (report.status === "ok" && report.head === head && (!latest || at > latest.at)) latest = { report, at };
    } catch {
      // Try the next file.
    }
  }
  return latest?.report ?? null;
}

/**
 * Post a comment on a bot-authored PR explaining that automatic review was
 * skipped, with instructions to trigger manually. Uses the installation token.
 */
async function postBotComment(
  config: WebhookConfig,
  repoFullName: string,
  number: number,
  installationId: number,
): Promise<void> {
  const [owner, repo] = repoFullName.split("/");
  const { octokit } = await installationOctokit(config.appId, config.privateKeyPem, installationId, {
    repository: repoFullName,
    publish: true,
  });
  await octokit.issues.createComment({
    owner,
    repo,
    issue_number: number,
    body: BOT_PR_COMMENT,
  });
}

/** Post or update the error comment on a PR after a terminal review failure. */
async function postErrorComment(
  job: QueuedJob,
  config: WebhookConfig,
  store: SqliteErrorCommentStore,
  category: string,
): Promise<void> {
  const event = job.event;
  if (!("headSha" in event)) return;
  const { octokit } = await installationOctokit(config.appId, config.privateKeyPem, event.installationId, {
    repository: event.repoFullName,
    publish: true,
  });
  await upsertErrorComment(
    octokit,
    store,
    event.repoFullName,
    event.number,
    category,
    event.headSha,
    config.dashboardUrl,
  );
}

/** Clear the error comment on a PR after a successful review. */
async function clearErrorCommentOnSuccess(
  job: QueuedJob,
  config: WebhookConfig,
  store: SqliteErrorCommentStore,
): Promise<void> {
  const event = job.event;
  const { octokit } = await installationOctokit(config.appId, config.privateKeyPem, event.installationId, {
    repository: event.repoFullName,
    publish: true,
  });
  await clearErrorComment(octokit, store, event.repoFullName, event.number);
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
  plan: PlanGate | undefined,
  context: JobContext,
): Promise<string> {
  const event = job.event;
  const [owner, repo] = event.repoFullName.split("/");
  if (!owner || !repo) throw new Error(`Bad repository name: ${event.repoFullName}`);

  const reviewKey = `${event.repoFullName}#${event.number}`;
  const deadline = AbortSignal.timeout(config.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS);

  // Plan guard before any spending (a fresh budget read sends no prompt).
  if (plan?.enabled) {
    const decision = await plan.evaluate();
    if (decision.action === "pause") throw new PlanPausedError(decision);
    // A manual deep request waits for the renewal instead of degrading into a
    // duplicate simple review.
    if (decision.action === "no_deep" && event.action === "deep") throw new PlanPausedError(decision);
  }
  context.assertActive();

  // Publication requires BOTH the job's captured publish mode AND the
  // current config. A dry-run job enqueued before NTREVIEW_PUBLISH=1 was set
  // must not suddenly publish on retry. A repository taken out of
  // NTREVIEW_PUBLISH_REPOS stops publishing, even for queued jobs.
  const effectivePublish = job.publish && publishesTo(config, event.repoFullName);
  // The token only reaches this repository, read-only unless it publishes.
  const scope = { repository: repo, publish: effectivePublish && event.action !== "feedback" };
  const { octokit, gitToken } = await installationOctokit(
    config.appId,
    config.privateKeyPem,
    event.installationId,
    scope,
  );
  const store = new ReviewStore(config.statePath);
  const startTime = Date.now() / 1000;
  // One sandbox per job, removed when the job ends.
  const execution = event.action !== "feedback" && config.runner
    ? { ...config.runner, key: `${reviewKey}:job-${job.id}` }
    : undefined;
  const reportDir = join(config.cacheDir, "reports", owner, repo);

  const check = event.action === "feedback" && effectivePublish
    ? await prepareCheck(octokit, event, head => loadSavedReport(reportDir, event.number, head))
    : undefined;
  if (event.action === "feedback" && !check) return "skipped";
  const result = await reviewPullRequest(
    {
      octokit,
      gitToken,
      store,
      cacheDir: config.cacheDir,
      publish: effectivePublish,
      ...(effectivePublish && !check ? { lessons: (id: string) => queue.discussions.memory(id) } : {}),
      // A publishing review may request changes or dismiss earlier ones, even
      // with new requests turned off.
      ...(effectivePublish ? { appLogin: await appLogin(config.appId, config.privateKeyPem) } : {}),
      requestChanges: config.requestChanges !== false,
      approve: config.approve !== false,
      reviewOptions: {
        model: config.model,
        verifyModel: config.verifyModel,
        ...(config.reviewTimeoutMs !== undefined ? { reviewTimeoutMs: config.reviewTimeoutMs } : {}),
        ...(config.reviewIdleMs !== undefined ? { reviewIdleMs: config.reviewIdleMs } : {}),
        ...metering(usage, reviewKey),
        signal: context.signal,
        repoConfig: { allowedModels: config.allowedModels },
        ...(execution ? { execution: { access: execution } } : {}),
        ...(check ? { recheck: { finding: check.finding, reply: check.reply.text } } : {}),
        deadline,
        ...(plan?.enabled ? planHooks(plan) : {}),
      },
      assertActive: context.assertActive,
      refreshOctokit: async () =>
        (await installationOctokit(config.appId, config.privateKeyPem, event.installationId, scope)).octokit,
      saveReport: async (report) => {
        await mkdir(reportDir, { recursive: true, mode: 0o700 });
        const suffix = event.action === "deep" ? "-deep" : event.action === "sast" ? "-sast" : "";
        const output = join(reportDir, `${event.number}-${report.head}${suffix}.json`);
        // A failed rerun keeps the report of the review it repeats: the next
        // push reuses it, the dashboard shows it. The queue keeps the failure.
        if (report.status !== "ok" && event.action === "rerun" && (await loadSavedReport(reportDir, event.number, report.head))) {
          return;
        }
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
      ...(event.action === "synchronize"
        ? { loadReport: (head: string) => loadSavedReport(reportDir, event.number, head) }
        : {}),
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
      ...("requester" in event
        ? {
          requester: event.requester,
          deep: event.action === "deep",
          sast: event.action === "sast",
          ...(event.requestedAt !== undefined ? { requestedAt: event.requestedAt } : {}),
        }
        : { headSha: event.headSha, baseSha: event.baseSha }),
    },
  ).finally(async () => {
    if (execution) await releaseRemote(execution);
  });

  // Handle result objects with error status. QuotaExceededError propagates
  // from the pipeline. Classify other failures using the queue retry policy.
  if (result.status === "error") throw reviewFailure(result);
  if (event.action === "feedback" && check) {
    const verdict = result.report?.verification.verdicts[0];
    if (!verdict) return result.status === "stale" ? "stale" : "skipped";
    return finishCheck(octokit, event, queue.discussions, check, verdict, context.assertActive);
  }
  context.reviewId = result.reviewId;
  context.report = result.report;
  return result.inline === false ? "published:body" : result.status;
}

export function createWebhookServer(
  config: WebhookConfig,
  options: WebhookServerOptions = {},
): Server {
  const log = options.log ?? ((message: string) => console.error(message));
  const queue =
    options.queue ?? new WebhookQueue(config.queuePath ?? join(config.cacheDir, "queue.db"));
  const feedback = new CommandFeedback(queue, (repo) => publishesTo(config, repo),
    async (installation, repo) => (await installationOctokit(config.appId, config.privateKeyPem, installation,
      { repository: repo, publish: true }, AbortSignal.timeout(5000))).octokit, log);
  // Error comments on failed automatic reviews. Separate SQLite connection
  // to the same queue database: SQLite handles concurrent readers fine.
  // Only active when publishing is enabled: dry-run never writes to GitHub.
  const errorCommentsEnabled = config.errorComments !== false && config.publish;
  const errorCommentStore = errorCommentsEnabled
    ? new SqliteErrorCommentStore(new Database(config.queuePath ?? join(config.cacheDir, "queue.db")))
    : null;
  let usage = options.usageMonitor;
  let plan: PlanGate | undefined;
  let releaseWorker: (() => void) | undefined;
  const handleJob = options.handleJob ??
    ((job: QueuedJob, cfg: WebhookConfig, context: JobContext) =>
      defaultHandleJob(job, cfg, queue, usage!, plan, context));

  // The job currently handled by the worker, so a cancel can abort it.
  let current: { id: number; controller: AbortController } | null = null;
  let admin: QueueAdminChannel | null = null;
  let adminTimer: ReturnType<typeof setInterval> | null = null;
  const adminPath = config.adminPath;

  // Installation tokens are scoped to one repository. Limit the number of
  // requests per round and rotate through the backlog.
  let scanning: Promise<void> | undefined;
  let scanTimer: ReturnType<typeof setInterval> | undefined;
  const scanned = new Map<number, number>();
  const unavailable = new Map<string, number>();
  async function scan() {
    const targets = queue.discussionTargets()
      .filter(({ id, target }) => (scanned.get(id) ?? 0) <= Date.now() && publishesTo(config, target.repoFullName))
      .sort((a, b) => (scanned.get(a.id) ?? 0) - (scanned.get(b.id) ?? 0));
    for (const { id, target } of targets.slice(0, 12)) {
      if (stopped) break;
      const repo = target.repoFullName.split("/")[1]!;
      scanned.set(id, Date.now());
      if ((unavailable.get(target.repoFullName) ?? 0) > Date.now()) continue;
      try {
        const { octokit } = await installationOctokit(config.appId, config.privateKeyPem, target.installationId,
          { repository: repo, publish: false }, AbortSignal.timeout(8000));
        if (stopped) break;
        const closed = await scanDiscussions(octokit, target, queue, async (thread, stillCurrent) => {
          const resolved = await resolveThread(config.appId, config.privateKeyPem, target.installationId,
            repo, thread, async () => !stopped && await stillCurrent() && !stopped);
          if (resolved) log(`resolved review thread on ${target.repoFullName}#${target.number}`);
          return resolved;
        });
        if (closed) scanned.set(id, Date.now() + 24 * 3600_000);
      } catch (error) {
        if ((error as { status?: number }).status === 422) {
          unavailable.set(target.repoFullName, Date.now() + 24 * 3600_000);
        }
        log(`cannot sync review threads for ${target.repoFullName}#${target.number}`);
        scanned.set(id, Date.now() + 15 * 60_000);
      }
    }
  }
  function scheduleDiscussionScan() {
    if (!scanning && !stopped) scanning = scan().catch(() => log("cannot read discussion targets"))
      .finally(() => { scanning = undefined; });
  }

  async function dispose() {
    if (scanTimer) clearInterval(scanTimer);
    await scanning;
    await feedback.close();
    if (adminTimer) clearInterval(adminTimer);
    admin?.close();
    if (!options.usageMonitor) usage?.close();
    if (!options.queue) queue.close();
    releaseWorker?.();
    server.emit("drained");
  }

  /**
   * Apply dashboard requests. The channel file is untrusted input: every
   * request is revalidated and applied through guarded queue transitions.
   * Runs on its own timer so a cancel reaches a job while it is running.
   */
  function applyAdminCommands(now = Date.now()): void {
    if (!adminPath) return;
    try {
      if (!admin) {
        if (!existsSync(adminPath)) return;
        admin = new QueueAdminChannel(adminPath, { create: false });
      }
      admin.rejectMalformed(now);
      for (const command of admin.requested(20)) {
        if (now - command.requestedAt > COMMAND_EXPIRY_MS || command.requestedAt > now + 60_000) {
          admin.resolve(command.id, "expired", "expired", now);
          log(`admin command ${command.id}: expired`);
          continue;
        }
        if (command.action === "retry" && current?.id === command.jobId) {
          admin.resolve(command.id, "rejected", "still_running", now);
          continue;
        }
        const outcome = command.action === "cancel"
          ? queue.cancel(command.jobId)
          : queue.retry(command.jobId);
        if (outcome.ok) {
          admin.resolve(command.id, "applied", `from:${outcome.previous}`, now);
          log(`admin command ${command.id}: ${command.action} job ${command.jobId} applied`);
          if (command.action === "cancel" && current?.id === command.jobId) {
            current.controller.abort(new JobCancelledError());
          } else {
            void feedback.update(queue.job(command.jobId));
          }
          if (command.action === "retry") wake();
        } else {
          admin.resolve(command.id, "rejected", outcome.reason, now);
          log(`admin command ${command.id}: ${command.action} job ${command.jobId} rejected (${outcome.reason})`);
        }
      }
      admin.prune();
    } catch {
      // Never let a damaged channel file stop the webhook.
      log("admin channel unavailable");
      admin?.close();
      admin = null;
    }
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
        const controller = new AbortController();
        current = { id: job.id, controller };
        const context: JobContext = {
          signal: controller.signal,
          assertActive: () => {
            if (controller.signal.aborted || queue.status(job.id) !== "running") {
              throw new JobCancelledError();
            }
          },
        };
        try {
          void feedback.update(job);
          const result = await handleJob(job, config, context);
          if (queue.complete(job.id, result)) {
            log(`job ${job.id} (${job.deliveryId}): ${result}`);
            // A successful review clears any previous error comment on the PR.
            if (errorCommentStore && result === "published" && !("requester" in job.event) && publishesTo(config, job.event.repoFullName)) {
              void clearErrorCommentOnSuccess(job, config, errorCommentStore).catch(() => {});
            }
          } else log(`job ${job.id}: cancelled, result discarded`);
        } catch (error) {
          if (queue.status(job.id) !== "running" && queue.status(job.id) !== "publishing") {
            log(`job ${job.id}: cancelled`);
          } else if (error instanceof PlanPausedError) {
            const until = error.decision.resumeAt ?? Date.now() + 15 * 60_000;
            queue.parkUntil(job.id, until, `plan:${error.decision.reason}`, error.consumed);
            log(`job ${job.id}: paused by the plan guard (${error.decision.reason}) until ${new Date(until).toISOString()}`);
          } else if (error instanceof QuotaExceededError) {
            if (!error.terminal) {
              queue.parkUntilUtcMidnight(job.id, "quota:day", error.consumed);
              log(`job ${job.id}: daily quota exhausted`);
            } else {
              // The PR quota covers all revisions and never resets. A review
              // that needs more than a whole day would restart every day.
              const { detail } = queue.fail(job.id, error);
              log(`job ${job.id}: ${error.scope} quota too small for this review (${error.key}), terminal${why(detail)}`);
              if (errorCommentStore && !("requester" in job.event) && publishesTo(config, job.event.repoFullName)) {
                void postErrorComment(job, config, errorCommentStore, "quota_exhausted").catch(() => {});
              }
            }
          } else {
            const { retry, dead, category, refused, detail } = queue.fail(job.id, error);
            const cause = refused ? `publication refused by GitHub, ${category}` : category;
            if (dead) {
              log(`job ${job.id}: dead (${cause})${why(detail)}`);
              // Post an error comment on the PR for terminal failures of
              // automatic reviews. Command-triggered reviews already have
              // their tracking comment updated by CommandFeedback.
              if (errorCommentStore && !refused && !("requester" in job.event) && publishesTo(config, job.event.repoFullName)) {
                void postErrorComment(job, config, errorCommentStore, category).catch(() => {});
              }
            }
            else if (retry) log(`job ${job.id}: retry scheduled (${cause})${why(detail)}`);
            else log(`job ${job.id}: check publication manually (${category})${why(detail)}`);
          }
        } finally {
          current = null;
          if ("requester" in job.event && job.event.commentId) {
            void feedback.update(queue.job(job.id), context);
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
      if (config.healthEndpoint !== false && req.method === "GET" && req.url === "/health") {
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
        kind === "issue_comment" ? parseCommentCommand(payload, config.appSlug) : parsePullRequestEvent(payload);
      if (!event) {
        res.writeHead(202);
        res.end("ignored");
        return;
      }

      // Validate delivery ID first: bot skips must also deduplicate redeliveries.
      const deliveryId = req.headers["x-github-delivery"];
      if (typeof deliveryId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(deliveryId)) {
        res.writeHead(400);
        res.end("missing or invalid delivery id");
        return;
      }

      // Skip automatic reviews for bot-authored PRs (renovate, dependabot, etc.).
      // Post a comment inviting a human to trigger a review manually.
      // The delivery is recorded (without a job) so redeliveries are deduplicated.
      if (kind === "pull_request" && event.action !== "feedback" && !("requester" in event)) {
        const author = extractPrAuthor(payload);
        if (author && isBotAuthor(author.login, author.type)) {
          const recorded = queue.recordSkippedDelivery(deliveryId, event.action);
          if (!recorded) {
            res.writeHead(202);
            res.end("duplicate");
            return;
          }
          log(`bot PR detected: ${author.login} on ${event.repoFullName}#${event.number}, skipping auto-review`);
          // Post the bot comment asynchronously; don't block the webhook response.
          void postBotComment(config, event.repoFullName, event.number, event.installationId).catch((err) => {
            log(`bot comment failed: ${err instanceof Error ? err.message : String(err)}`);
          });
          res.writeHead(202);
          res.end("bot-skipped");
          return;
        }
      }

      // Persist BEFORE responding 202. Deduplicate by X-GitHub-Delivery.
      const enqueued = queue.enqueue(deliveryId, event, publishesTo(config, event.repoFullName));
      if (!enqueued) {
        res.writeHead(202);
        res.end("duplicate");
        return;
      }

      res.writeHead(202);
      res.end("accepted");
      if ("requester" in event && event.commentId) void feedback.update(queue.job(deliveryId));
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
      if (!options.handleJob || options.usageMonitor) {
        usage ??= new UsageMonitor(config.usagePath ?? join(config.cacheDir, "usage.db"), config.quotas);
        plan = new PlanGate(
          usage.planPolicy,
          usage,
          "webhook",
          options.readBudget ?? (() => readBudgetWithoutPrompt(config.model)),
        );
        if (plan.enabled) log("plan guard enabled");
      }
      // The worker lock makes this process the only writer of the state file.
      try {
        const removed = removeStaleTemporaries(config.statePath);
        if (removed > 0) log(`removed ${removed} stale temporary state file(s)`);
      } catch {
        log("cannot clean temporary state files");
      }
      const recovered = queue.recover();
      if (recovered.running > 0) log(`recovered ${recovered.running} interrupted job(s)`);
      if (recovered.publishing > 0)
        log(`${recovered.publishing} job(s) interrupted during publication - manual review needed`);
      if (!options.handleJob && config.publish) {
        scanTimer = setInterval(scheduleDiscussionScan, 120_000);
        scanTimer.unref();
        scheduleDiscussionScan();
      }
      pollTimer = setInterval(wake, WORKER_POLL_MS);
      pollTimer.unref?.();
      applyAdminCommands();
      adminTimer = setInterval(applyAdminCommands, options.adminPollMs ?? 1000);
      adminTimer.unref?.();
      wake();
    } catch (error) {
      server.close();
      server.emit("error", error);
    }
  });

  server.on("close", () => {
    stopped = true;
    if (pollTimer) clearInterval(pollTimer);
    if (adminTimer) clearInterval(adminTimer);
    if (!workerRunning) dispose();
  });

  return server;
}
