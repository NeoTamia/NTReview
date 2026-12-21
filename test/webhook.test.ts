import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { createWebhookServer, type WebhookConfig } from "../src/github/server.ts";
import {
  parseDeepComment,
  parsePullRequestEvent,
  verifySignature,
  type PullRequestEvent,
} from "../src/github/webhook.ts";

const SECRET = "test-webhook-secret";
const fixture = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)), "utf8");
const sign = (body: string, secret = SECRET) =>
  "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

const config: WebhookConfig = {
  secret: SECRET,
  appId: "1",
  privateKeyPem: "unused-in-tests",
  cacheDir: "/tmp/ntreview-test-cache",
  statePath: "/tmp/ntreview-test-state.json",
  publish: false,
  port: 0,
  host: "127.0.0.1",
};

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
  test("verifies signatures, filters events and dispatches handled ones", async () => {
    const received: PullRequestEvent[] = [];
    const handled = Promise.withResolvers<void>();
    const server = createWebhookServer(config, {
      handleEvent: async (event) => {
        received.push(event);
        handled.resolve();
      },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const post = (body: string, headers: Record<string, string>) =>
      fetch(`http://127.0.0.1:${port}/webhook`, { method: "POST", headers, body });
    try {
      const opened = fixture("webhook-opened.json");
      // Valid signature, handled event.
      let res = await post(opened, {
        "x-github-event": "pull_request",
        "x-hub-signature-256": sign(opened),
        "content-type": "application/json",
      });
      expect(res.status).toBe(202);
      expect(await res.text()).toBe("accepted");
      await handled.promise;
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ action: "opened", number: 42 });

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
      expect(received).toHaveLength(1);

      // Invalid JSON with a valid signature.
      res = await post("{not json", {
        "x-github-event": "pull_request",
        "x-hub-signature-256": sign("{not json"),
      });
      expect(res.status).toBe(400);

      // Health endpoint and 404.
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${port}/nope`)).status).toBe(404);
      expect(received).toHaveLength(1);
    } finally {
      server.close();
    }
  });
});

test("two signed deliveries cannot race on the same review state", async () => {
  const release = Promise.withResolvers<void>();
  const both = Promise.withResolvers<void>();
  let started = 0;
  const server = createWebhookServer(config, {
    handleEvent: async () => {
      if (++started === 1) await release.promise;
      else both.resolve();
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const body = fixture("webhook-opened.json");
    const { port } = server.address() as AddressInfo;
    const post = () =>
      fetch(`http://127.0.0.1:${port}/webhook`, {
        method: "POST",
        body,
        headers: { "x-github-event": "pull_request", "x-hub-signature-256": sign(body) },
      });
    const results = await Promise.all([post(), post()]);
    expect(results.map((r) => r.status)).toEqual([202, 202]);
    expect(started).toBe(1);
    release.resolve();
    await both.promise;
    expect(started).toBe(2);
  } finally {
    release.resolve();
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
    expect(parseDeepComment({ ...deepPayload, ...override })).toBeNull();
});

test("dispatches a signed issue_comment command and ignores other headers", async () => {
  const handled = Promise.withResolvers<PullRequestEvent>();
  const server = createWebhookServer(config, {
    handleEvent: async (event) => handled.resolve(event),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const body = JSON.stringify(deepPayload);
  const send = (kind: string, signature = sign(body)) =>
    fetch(`http://127.0.0.1:${port}/webhook`, {
      method: "POST",
      body,
      headers: { "x-github-event": kind, "x-hub-signature-256": signature },
    });
  try {
    expect((await send("issue_comment", sign("bad"))).status).toBe(401);
    expect(await (await send("pull_request")).text()).toBe("ignored");
    expect(await (await send("issue_comment")).text()).toBe("accepted");
    expect(await handled.promise).toEqual({
      action: "deep",
      number: 42,
      repoFullName: "octo/demo",
      installationId: 1234,
      requester: "alex",
    });
  } finally {
    server.close();
  }
});
