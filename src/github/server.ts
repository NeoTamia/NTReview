// HTTP entry point for the GitHub App webhook. Verifies the HMAC-SHA256
// signature of every POST /webhook, filters PR events and review commands, answers 202
// immediately and processes the review asynchronously. Configuration comes
// from the environment; publishing inline comments requires the explicit
// NTREVIEW_PUBLISH=1 at runtime (dry-run otherwise).
import { createServer, type Server } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { installationOctokit } from "./auth.ts";
import { reviewPullRequest } from "./pr.ts";
import { ReviewStore } from "./store.ts";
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
  };
}

export interface WebhookServerOptions {
  /** Injectable for tests; defaults to the real GitHub review flow. */
  handleEvent?: (event: PullRequestEvent, config: WebhookConfig) => Promise<void>;
  log?: (message: string) => void;
}

async function defaultHandleEvent(event: PullRequestEvent, config: WebhookConfig): Promise<void> {
  const [owner, repo] = event.repoFullName.split("/");
  if (!owner || !repo) throw new Error(`Bad repository name: ${event.repoFullName}`);
  const { octokit, gitToken } = await installationOctokit(
    config.appId,
    config.privateKeyPem,
    event.installationId,
  );
  const store = new ReviewStore(config.statePath);
  const startTime = Date.now() / 1000;
  const result = await reviewPullRequest(
    {
      octokit,
      gitToken,
      store,
      cacheDir: config.cacheDir,
      publish: config.publish,
      reviewOptions: { model: config.model, verifyModel: config.verifyModel },
      saveReport: async (report) => {
        const dir = join(config.cacheDir, "reports", owner, repo);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const suffix = event.action === "deep" ? "-deep" : "";
        const output = join(dir, `${event.number}-${report.head}${suffix}.json`);
        await writeFile(output, JSON.stringify(report, null, 2), { mode: 0o600 });
        // Write a timing sidecar so the dashboard can show real duration
        // without re-running the review.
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
        console.error(`[ntreview] report saved to ${output}`);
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
  console.error(
    `[ntreview] ${event.repoFullName}#${event.number} (${event.action}): ${result.status}` +
      (result.reason ? ` — ${result.reason}` : "") +
      (result.report ? ` — ${result.report.findings.length} finding(s)` : ""),
  );
}

export function createWebhookServer(
  config: WebhookConfig,
  options: WebhookServerOptions = {},
): Server {
  const log = options.log ?? ((message: string) => console.error(message));
  const handleEvent = options.handleEvent ?? defaultHandleEvent;
  // One worker protects the shared Git cache and JSON state against concurrent deliveries.
  let pending = Promise.resolve();
  return createServer(async (req, res) => {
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
    res.writeHead(202);
    res.end("accepted");
    pending = pending
      .then(() => handleEvent(event, config))
      .catch((error: unknown) =>
        log(`webhook handling failed: ${error instanceof Error ? error.message : String(error)}`),
      );
  });
}
