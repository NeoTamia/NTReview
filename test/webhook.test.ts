import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { createHmac } from "node:crypto";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { configFromEnv, createWebhookServer, publishesTo, type WebhookConfig } from "../src/github/server.ts";
import { WebhookQueue } from "../src/github/queue.ts";
import {
  commandOf,
  DEFAULT_APP_SLUG,
  parseCommentCommand,
  parsePullRequestEvent,
  verifySignature,
  type PullRequestEvent,
} from "../src/github/webhook.ts";

const SECRET = "test-webhook-secret";
const fixture = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)), "utf8");
const sign = (body: string, secret = SECRET) =>
  "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

let dir: string;
let config: WebhookConfig;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ntreview-webhook-test-"));
  config = {
    secret: SECRET,
    appId: "1",
    privateKeyPem: "unused-in-tests",
    cacheDir: dir,
    statePath: join(dir, "state.json"),
    publish: false,
    port: 0,
    host: "127.0.0.1",
    queuePath: join(dir, "queue.db"),
    usagePath: join(dir, "usage.db"),
  };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Open a separate read connection to inspect queue state during tests. */
function inspectQueue(): WebhookQueue {
  return new WebhookQueue(config.queuePath!);
}

describe("verifySignature", () => {
  test("accepts a valid signature and rejects tampered or foreign ones", () => {
    const body = fixture("webhook-opened.json");
    expect(verifySignature(SECRET, body, sign(body))).toBe(true);
    expect(verifySignature(SECRET, body, sign(body) + "zz")).toBe(false);
    expect(verifySignature(SECRET, body, sign(body + " "))).toBe(false);
    expect(verifySignature(SECRET, body + "x", sign(body))).toBe(false);
    expect(verifySignature("other-secret", body, sign(body))).toBe(false);
    expect(verifySignature(SECRET, body, null)).toBe(false);
    expect(verifySignature(SECRET, body, undefined)).toBe(false);
    expect(verifySignature(SECRET, body, "sha1=abcdef")).toBe(false);
    expect(verifySignature(SECRET, body, "sha256=zz")).toBe(false);
  });
});

describe("parsePullRequestEvent", () => {
  test("parses handled actions and ignores the rest", () => {
    const opened = parsePullRequestEvent(JSON.parse(fixture("webhook-opened.json")));
    expect(opened).toMatchObject({
      action: "opened",
      number: 42,
      headSha: "1111111111111111111111111111111111111111",
      baseSha: "2222222222222222222222222222222222222222",
      repoFullName: "octo/demo",
      installationId: 1234,
      draft: false,
    });
    expect(parsePullRequestEvent(JSON.parse(fixture("webhook-synchronize.json")))?.action).toBe(
      "synchronize",
    );
    expect(parsePullRequestEvent(JSON.parse(fixture("webhook-ready.json")))?.action).toBe(
      "ready_for_review",
    );
    expect(parsePullRequestEvent(JSON.parse(fixture("webhook-closed.json")))).toBeNull();
    expect(parsePullRequestEvent({ action: "opened" })).toBeNull();
    expect(parsePullRequestEvent(null)).toBeNull();
    expect(parsePullRequestEvent("opened")).toBeNull();
    const badSha = JSON.parse(fixture("webhook-opened.json"));
    badSha.pull_request.head.sha = "not-a-sha";
    expect(parsePullRequestEvent(badSha)).toBeNull();
  });
});

describe("webhook server", () => {
  test("verifies signatures, filters events and enqueues handled ones", async () => {
    // Block the worker so enqueued jobs stay pending during assertions.
    const release = Promise.withResolvers<void>();
    const server = createWebhookServer(config, {
      handleJob: async () => {
        await release.promise;
        return "done";
      },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const post = (body: string, headers: Record<string, string>) =>
      fetch(`http://127.0.0.1:${port}/webhook`, { method: "POST", headers, body });
    const inspect = inspectQueue();
    try {
      const opened = fixture("webhook-opened.json");
      // Valid signature, handled event → enqueued before 202.
      let res = await post(opened, {
        "x-github-event": "pull_request",
        "x-hub-signature-256": sign(opened),
        "x-github-delivery": "delivery-1",
        "content-type": "application/json",
      });
      expect(res.status).toBe(202);
      expect(await res.text()).toBe("accepted");
      expect(inspect.pendingCount()).toBe(1);

      // Same delivery ID → deduplicated.
      res = await post(opened, {
        "x-github-event": "pull_request",
        "x-hub-signature-256": sign(opened),
        "x-github-delivery": "delivery-1",
      });
      expect(res.status).toBe(202);
      expect(await res.text()).toBe("duplicate");
      expect(inspect.pendingCount()).toBe(1);

      // Invalid signature.
      res = await post(opened, {
        "x-github-event": "pull_request",
        "x-hub-signature-256": sign(opened + "tampered"),
      });
      expect(res.status).toBe(401);

      // Missing signature.
      res = await post(opened, { "x-github-event": "pull_request" });
      expect(res.status).toBe(401);

      // Other event type: ignored even with a valid signature.
      res = await post(opened, {
        "x-github-event": "push",
        "x-hub-signature-256": sign(opened),
      });
      expect(res.status).toBe(202);
      expect(await res.text()).toBe("ignored");

      // Unhandled pull_request action: ignored.
      const closed = fixture("webhook-closed.json");
      res = await post(closed, {
        "x-github-event": "pull_request",
        "x-hub-signature-256": sign(closed),
      });
      expect(res.status).toBe(202);
      expect(await res.text()).toBe("ignored");

      // Invalid JSON with a valid signature.
      res = await post("{not json", {
        "x-github-event": "pull_request",
        "x-hub-signature-256": sign("{not json"),
      });
      expect(res.status).toBe(400);

      // Health endpoint and 404.
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${port}/nope`)).status).toBe(404);
    } finally {
      release.resolve();
      inspect.close();
      server.close();
    }
  });

  test("worker processes enqueued jobs sequentially", async () => {
    const processed: string[] = [];
    const first = Promise.withResolvers<void>();
    const last = Promise.withResolvers<void>();
    const server = createWebhookServer(config, {
      handleJob: async (job) => {
        processed.push(job.deliveryId);
        if (job.deliveryId === "d1") await first.promise;
        if (job.deliveryId === "d3") last.resolve();
        return "done";
      },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const body = fixture("webhook-opened.json");
    const inspect = inspectQueue();
    try {
      for (const id of ["d1", "d2", "d3"]) {
        await fetch(`http://127.0.0.1:${port}/webhook`, {
          method: "POST",
          body,
          headers: {
            "x-github-event": "pull_request",
            "x-hub-signature-256": sign(body),
            "x-github-delivery": id,
          },
        });
      }
      expect(processed).toEqual(["d1"]);
      expect(inspect.counts().pending).toBe(2);
      first.resolve();
      await last.promise;
      const drained = once(server, "drained");
      server.close();
      await drained;
      expect(processed).toEqual(["d1", "d2", "d3"]);
      expect(inspect.counts().done).toBe(3);
    } finally {
      first.resolve();
      inspect.close();
      if (server.listening) server.close();
    }
  });
});

test("Nook tunnel disables the health endpoint in environment config", async () => {
  const env = {
    NTREVIEW_GITHUB_APP_ID: "1",
    NTREVIEW_WEBHOOK_SECRET: SECRET,
    NTREVIEW_GITHUB_PRIVATE_KEY: "unused",
  };
  expect((await configFromEnv(env)).healthEndpoint).toBeUndefined();
  expect((await configFromEnv({
    ...env,
    NOOK_TUNNEL_URL: "https://ntreview-webhook.alwyn974.re",
  })).healthEndpoint).toBe(false);
});

test("public tunnel keeps the webhook route but refuses health and other paths", async () => {
  config.healthEndpoint = false;
  const server = createWebhookServer(config, { handleJob: async () => "done" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404);
    const res = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: "POST",
      body: fixture("webhook-opened.json"),
      headers: { "x-github-event": "pull_request" },
    });
    expect(res.status).toBe(401);
  } finally {
    server.close();
  }
});

const deepPayload = {
  action: "created",
  repository: { full_name: "octo/demo" },
  installation: { id: 1234 },
  issue: { number: 42, pull_request: {} },
  comment: { body: "/review deep", user: { login: "alex", type: "User" } },
};

test("only an exact new command from a human on a PR is accepted", () => {
  for (const override of [
    { action: "edited" },
    { issue: { number: 42 } },
    { issue: { number: 0, pull_request: {} } },
    { comment: { ...deepPayload.comment, body: "please /review deep" } },
    { comment: { ...deepPayload.comment, body: "/review deep\nother" } },
    { comment: { ...deepPayload.comment, user: { login: "alex", type: "Bot" } } },
    { repository: { full_name: "octo/.." } },
    { installation: null },
  ])
    expect(parseCommentCommand({ ...deepPayload, ...override })).toBeNull();
});

test("a comment that is only a command mentioning the app, or /review, asks for a review", () => {
  for (const [body, command] of [
    ["/review deep", "deep"], ["@ntreview deep", "deep"], ["@NTReview  review\ndeep ", "deep"],
    ["/review", "rerun"], ["@ntreview", "rerun"], [" @ntreview review ", "rerun"],
    ["@ntreview please review", null], ["@other review", null], ["hi @ntreview", null], ["/reviews", null],
  ] as const) {
    expect(commandOf(body)).toBe(command);
    const event = parseCommentCommand({ ...deepPayload, comment: { ...deepPayload.comment, body } });
    expect(event?.action ?? null).toBe(command);
  }
  expect(commandOf("@ntreview[bot] review")).toBe("rerun");
  expect(commandOf("@ntreview[bot]x review")).toBeNull();
  const written = parseCommentCommand({
    ...deepPayload,
    comment: { ...deepPayload.comment, id: 8098335225, body: "@ntreview", created_at: "2026-12-25T09:06:31Z" },
  });
  expect(written).toMatchObject({ action: "rerun", commentId: 8098335225, requestedAt: Date.parse("2026-12-25T09:06:31Z") });
  expect(parseCommentCommand({ ...deepPayload, comment: { ...deepPayload.comment, created_at: "soon" } }))
    .not.toHaveProperty("requestedAt");
  expect(commandOf("@my-reviewer review", "my-reviewer")).toBe("rerun");
  expect(commandOf("@ntreview review", "my-reviewer")).toBeNull();
});

test("the organization owning the repository can be mentioned with a verb, since GitHub links it", () => {
  for (const [body, command] of [
    ["@neotamia review", "rerun"], ["@NeoTamia  deep", "deep"], ["@neotamia review deep", "deep"],
    ["@neotamia", null], ["hi @neotamia review", null], ["@neotamia please review", null], ["@other review", null],
  ] as const) {
    expect(commandOf(body, DEFAULT_APP_SLUG, "NeoTamia")).toBe(command);
    const payload = { ...deepPayload, repository: { full_name: "NeoTamia/NTSchema", owner: { type: "Organization" } } };
    expect(parseCommentCommand({ ...payload, comment: { ...deepPayload.comment, body } })?.action ?? null).toBe(command);
  }
  // Another owner's name is not a command, nor a person who owns the repository.
  expect(parseCommentCommand({ ...deepPayload, comment: { ...deepPayload.comment, body: "@neotamia review" } })).toBeNull();
  const personal = { ...deepPayload, repository: { full_name: "alwyn974/notes", owner: { type: "User" } } };
  expect(parseCommentCommand({ ...personal, comment: { ...deepPayload.comment, body: "@alwyn974 review" } })).toBeNull();
});

test("the runner is set by its socket and token file together", async () => {
  const env = { NTREVIEW_WEBHOOK_SECRET: "s", NTREVIEW_GITHUB_APP_ID: "1", NTREVIEW_GITHUB_PRIVATE_KEY: "k" };
  expect((await configFromEnv(env)).runner).toBeUndefined();
  const dir = mkdtempSync(join(tmpdir(), "ntreview-runner-env-"));
  try {
    const tokenFile = join(dir, "token");
    await Bun.write(tokenFile, "a".repeat(64) + "\n");
    expect((await configFromEnv({ ...env, NTREVIEW_RUNNER_SOCKET: "/r.sock", NTREVIEW_RUNNER_TOKEN_FILE: tokenFile })).runner)
      .toEqual({ socket: "/r.sock", token: "a".repeat(64) });
    await expect(configFromEnv({ ...env, NTREVIEW_RUNNER_SOCKET: "/r.sock" })).rejects.toThrow("go together");
    await Bun.write(tokenFile, "short");
    await expect(configFromEnv({ ...env, NTREVIEW_RUNNER_SOCKET: "/r.sock", NTREVIEW_RUNNER_TOKEN_FILE: tokenFile }))
      .rejects.toThrow("at least 32");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the app name of the command comes from NTREVIEW_GITHUB_APP_SLUG", async () => {
  const env = { NTREVIEW_WEBHOOK_SECRET: "s", NTREVIEW_GITHUB_APP_ID: "1", NTREVIEW_GITHUB_PRIVATE_KEY: "k" };
  expect((await configFromEnv(env)).appSlug).toBe("ntreview");
  expect((await configFromEnv({ ...env, NTREVIEW_GITHUB_APP_SLUG: "my-reviewer" })).appSlug).toBe("my-reviewer");
  await expect(configFromEnv({ ...env, NTREVIEW_GITHUB_APP_SLUG: "a b" })).rejects.toThrow("NTREVIEW_GITHUB_APP_SLUG");
});

test("dispatches a signed issue_comment command into the queue", async () => {
  const received = Promise.withResolvers<PullRequestEvent>();
  const server = createWebhookServer(config, {
    handleJob: async job => {
      received.resolve(job.event);
      return "done";
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const body = JSON.stringify(deepPayload);
  const send = (kind: string, signature = sign(body), delivery?: string) =>
    fetch(`http://127.0.0.1:${port}/webhook`, {
      method: "POST",
      body,
      headers: {
        "x-github-event": kind,
        "x-hub-signature-256": signature,
        ...(delivery ? { "x-github-delivery": delivery } : {}),
      },
    });
  try {
    expect((await send("issue_comment", sign("bad"))).status).toBe(401);
    expect(await (await send("pull_request", sign(body), "d-pr")).text()).toBe("ignored");
    expect(await (await send("issue_comment", sign(body), "d-deep")).text()).toBe("accepted");
    expect(await received.promise).toEqual({
      action: "deep",
      number: 42,
      repoFullName: "octo/demo",
      installationId: 1234,
      requester: "alex",
    });
    expect((await send("issue_comment")).status).toBe(400);
  } finally {
    server.close();
  }
});

test("serve rejects invalid quotas before receiving any delivery", async () => {
  await expect(configFromEnv({
    NTREVIEW_GITHUB_APP_ID: "1",
    NTREVIEW_WEBHOOK_SECRET: SECRET,
    NTREVIEW_GITHUB_PRIVATE_KEY: "unused",
    NTREVIEW_QUOTA_DAILY_TOKENS: "0.5",
  })).rejects.toThrow("NTREVIEW_QUOTA_DAILY_TOKENS");
});

test("shutdown drains the current job before releasing the SQLite lock", async () => {
  const inspect = inspectQueue();
  inspect.enqueue("blocked", parseCommentCommand(deepPayload)!, false);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const server = createWebhookServer(config, {
    handleJob: async () => {
      started.resolve();
      await release.promise;
      return "done";
    },
  });
  server.listen(0, "127.0.0.1");
  await started.promise;
  const closed = once(server, "close");
  const drained = once(server, "drained");
  server.close();
  await closed;
  try {
    expect(inspect.counts().running).toBe(1);
    expect(() => inspect.acquireWorker()).toThrow();
  } finally {
    release.resolve();
    await drained;
  }
  expect(inspect.counts().done).toBe(1);
  inspect.acquireWorker()();
  inspect.close();
});

describe("publication allowlist", () => {
  const env = { NTREVIEW_GITHUB_APP_ID: "1", NTREVIEW_WEBHOOK_SECRET: SECRET, NTREVIEW_GITHUB_PRIVATE_KEY: "unused" };

  test("NTREVIEW_PUBLISH_REPOS is parsed case-insensitively and validated", async () => {
    // Dry-run: no list needed, and none allowed to publish.
    expect([...(await configFromEnv(env)).publishRepos!]).toEqual([]);
    expect([...(await configFromEnv({ ...env, NTREVIEW_PUBLISH_REPOS: " " })).publishRepos!]).toEqual([]);
    // Publishing without a list fails closed: a lost or misspelt line never publishes everywhere.
    await expect(configFromEnv({ ...env, NTREVIEW_PUBLISH: "1" })).rejects.toThrow("requires NTREVIEW_PUBLISH_REPOS");
    await expect(configFromEnv({ ...env, NTREVIEW_PUBLISH: "1", NTREVIEW_PUBLISH_REPO: "octo/demo" })).rejects.toThrow(
      "requires NTREVIEW_PUBLISH_REPOS",
    );
    expect((await configFromEnv({ ...env, NTREVIEW_PUBLISH: "1", NTREVIEW_PUBLISH_REPOS: "*" })).publishRepos).toBeUndefined();
    await expect(configFromEnv({ ...env, NTREVIEW_PUBLISH_REPOS: "*,octo/demo" })).rejects.toThrow("invalid repository");
    const repos = (await configFromEnv({ ...env, NTREVIEW_PUBLISH_REPOS: "Octo/Demo, octo/other" })).publishRepos;
    expect([...repos!]).toEqual(["octo/demo", "octo/other"]);
    await expect(configFromEnv({ ...env, NTREVIEW_PUBLISH_REPOS: "octo/demo,demo" })).rejects.toThrow(
      'invalid repository "demo"',
    );
    await expect(configFromEnv({ ...env, NTREVIEW_PUBLISH_REPOS: "octo/demo," })).rejects.toThrow("invalid repository");
  });

  test("publishesTo needs NTREVIEW_PUBLISH=1 and, when set, a listed repository", () => {
    expect(publishesTo({ publish: false }, "octo/demo")).toBe(false);
    expect(publishesTo({ publish: false, publishRepos: new Set(["octo/demo"]) }, "octo/demo")).toBe(false);
    expect(publishesTo({ publish: true }, "octo/demo")).toBe(true);
    expect(publishesTo({ publish: true, publishRepos: new Set(["octo/demo"]) }, "Octo/Demo")).toBe(true);
    expect(publishesTo({ publish: true, publishRepos: new Set(["octo/other"]) }, "octo/demo")).toBe(false);
  });

  test("a delivery for an unlisted repository is queued in dry-run", async () => {
    const seen: boolean[] = [];
    for (const repos of [["octo/other"], ["octo/demo"]]) {
      const done = Promise.withResolvers<void>();
      const server = createWebhookServer(
        { ...config, publish: true, publishRepos: new Set(repos) },
        { handleJob: async (job) => (seen.push(job.publish), done.resolve(), "done") },
      );
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as AddressInfo).port;
      const body = fixture("webhook-opened.json");
      const res = await fetch(`http://127.0.0.1:${port}/webhook`, {
        method: "POST",
        body,
        headers: {
          "x-github-event": "pull_request",
          "x-hub-signature-256": sign(body),
          "x-github-delivery": `allow-${repos[0]!.replace("/", "-")}`,
        },
      });
      expect(res.status).toBe(202);
      await done.promise;
      const drained = new Promise((resolve) => server.once("drained", resolve));
      server.close();
      await drained;
    }
    expect(seen).toEqual([false, true]);
  });
});
