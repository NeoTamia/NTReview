import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { createDashboardServer } from "../src/dashboard/server.ts";
import { adminConfigFromEnv, digestToken, type DashboardAdminConfig } from "../src/dashboard/admin.ts";
import { WebhookQueue } from "../src/github/queue.ts";
import { QueueAdminChannel } from "../src/github/queue-admin.ts";
import type { PullRequestEvent } from "../src/github/webhook.ts";

const TOKEN = "t".repeat(20) + "0123456789abcdefghij";
const LAN = "http://ntreview-host.local:51234/";
const TAIL = "https://ntreview-host.example.ts.net:8443/";
const LOCALHOST = "https://ntreview.localhost/";

const event: PullRequestEvent = {
  action: "opened", number: 3, repoFullName: "octo/demo", installationId: 1,
  headSha: "c".repeat(40), baseSha: "d".repeat(40), draft: false,
};

let dir: string;
let server: Server;
let base: string;
let queue: WebhookQueue;

async function listen(admin: DashboardAdminConfig, nook = true) {
  server = createDashboardServer({
    dataDir: join(dir, "dashboard"),
    host: "127.0.0.1",
    port: 0,
    scanIntervalMs: 0,
    githubCacheDir: join(dir, "cache"),
    admin,
    ...(nook ? { nookUrl: LOCALHOST, nookLanUrl: LAN, nookTailscaleUrl: TAIL } : {}),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  base = `http://127.0.0.1:${address.port}`;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ntreview-dash-admin-"));
  queue = new WebhookQueue(join(dir, "cache", "queue.db"));
  queue.enqueue("d1", event, false); // id 1 pending
  queue.enqueue("d2", event, true); // id 2 will be publishing
  queue.enqueue("d3", event, false); // id 3 will be done
  queue.claimNext();
  const second = queue.claimNext()!;
  const third = queue.claimNext()!;
  queue.fail(1, new Error("ECONNREFUSED"));
  queue.markPublishing(second.id, "octo/demo#3@c:d");
  queue.complete(third.id, "dry-run");
});

afterEach(async () => {
  queue.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

type Route = "direct" | "localhost" | "lan" | "tailscale";

function routeHeaders(route: Route, xff?: string): Record<string, string> {
  const h: Record<string, string> = {};
  if (route === "localhost") Object.assign(h, { "X-Forwarded-Host": "ntreview.localhost", "X-Forwarded-Proto": "https" });
  if (route === "lan") Object.assign(h, { "X-Forwarded-Host": new URL(LAN).host, "X-Forwarded-Proto": "http" });
  if (route === "tailscale") h.Host = new URL(TAIL).host;
  if (xff) h["X-Forwarded-For"] = xff;
  return h;
}

function originOf(route: Route): string {
  if (route === "localhost") return "https://ntreview.localhost";
  if (route === "lan") return new URL(LAN).origin;
  if (route === "tailscale") return new URL(TAIL).origin;
  return base;
}

async function session(route: Route, xff?: string) {
  const res = await fetch(`${base}/api/csrf`, { headers: routeHeaders(route, xff) });
  const { csrfToken } = (await res.json()) as { csrfToken: string };
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  return { csrfToken, cookie };
}

async function post(path: string, route: Route, opts: { xff?: string; body?: unknown; origin?: string | null; csrf?: boolean } = {}) {
  const s = await session(route, opts.xff);
  return postWith(path, route, s, opts);
}

async function postWith(
  path: string,
  route: Route,
  s: { csrfToken: string; cookie: string },
  opts: { xff?: string; body?: unknown; origin?: string | null; csrf?: boolean } = {},
) {
  const headers: Record<string, string> = { ...routeHeaders(route, opts.xff), Cookie: s.cookie, "Content-Type": "application/json" };
  if (opts.csrf !== false) headers["X-CSRF-Token"] = s.csrfToken;
  if (opts.origin !== null) headers.Origin = opts.origin ?? originOf(route);
  return fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(opts.body ?? {}) });
}

function channelRows() {
  const channel = new QueueAdminChannel(join(dir, "dashboard", "queue-admin.db"), { create: false });
  try {
    return channel.recent(50);
  } finally {
    channel.close();
  }
}

describe("queue view", () => {
  test("lists sanitized jobs with their allowed actions on every route", async () => {
    await listen({ mode: "local" });
    for (const route of ["direct", "lan", "tailscale"] as Route[]) {
      const res = await fetch(`${base}/api/queue`, { headers: routeHeaders(route, route === "lan" ? "192.168.1.20" : undefined) });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { jobs: { id: number; canCancel: boolean; canRetry: boolean; status: string }[]; admin: { actor: string | null } };
      expect(data.jobs.map((j) => [j.id, j.status, j.canCancel])).toEqual([
        [3, "done", false], [2, "publishing", false], [1, "pending", true],
      ]);
      expect(data.admin.actor).toBe(route === "direct" ? "local" : null);
    }
    const res = await fetch(`${base}/api/queue`);
    const data = (await res.json()) as { jobs: { id: number; error: string | null; errorDetail: unknown }[] };
    expect(data.jobs.find((j) => j.id === 1)).toMatchObject({
      error: "network", errorDetail: { name: "Error", message: "ECONNREFUSED" },
    });
    expect(data.jobs.find((j) => j.id === 3)?.errorDetail).toBeNull();
    expect((await fetch(`${base}/api/queue?status=evil`)).status).toBe(400);
  });
});

describe("error detail exposure", () => {
  type Queue = { detailsHidden: boolean; jobs: { id: number; error: string | null; errorDetail: unknown }[] };
  const job1 = (data: Queue) => data.jobs.find((j) => j.id === 1)!;
  const read = async (route: Route, xff?: string, cookie?: string) =>
    (await (await fetch(`${base}/api/queue`, {
      headers: { ...routeHeaders(route, xff), ...(cookie ? { Cookie: cookie } : {}) },
    })).json()) as Queue;
  const DETAIL = { name: "Error", message: "ECONNREFUSED" };

  test("an anonymous reader on the LAN or Tailscale gets the category, never the detail", async () => {
    await listen({ mode: "local", tokenDigest: digestToken(TOKEN) });
    for (const [route, xff] of [["lan", "192.168.1.20"], ["tailscale", undefined], ["localhost", "192.168.1.20"]] as const) {
      const data = await read(route, xff);
      expect(data.detailsHidden).toBe(true);
      expect(job1(data)).toMatchObject({ error: "network", errorDetail: null });
      expect(JSON.stringify(data)).not.toContain("ECONNREFUSED");
    }
  });

  test("the machine itself and an administrator read it", async () => {
    await listen({ mode: "local", tokenDigest: digestToken(TOKEN) });
    for (const [route, xff] of [["direct", undefined], ["localhost", "127.0.0.1"]] as const) {
      const data = await read(route, xff);
      expect(data.detailsHidden).toBe(false);
      expect(job1(data).errorDetail).toEqual(DETAIL);
    }
    const s = await session("tailscale");
    const login = await postWith("/api/admin/login", "tailscale", s, { body: { token: TOKEN } });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const data = await read("tailscale", undefined, cookie);
    expect(data.detailsHidden).toBe(false);
    expect(job1(data).errorDetail).toEqual(DETAIL);
  });

  test("a local request still reads it when administration is off", async () => {
    await listen({ mode: "off" });
    expect(job1(await read("direct")).errorDetail).toEqual(DETAIL);
    expect(job1(await read("lan", "192.168.1.20")).errorDetail).toBeNull();
  });
});

describe("queue mutations", () => {
  test("a local administrator can cancel with CSRF and an exact Origin", async () => {
    await listen({ mode: "local" });
    expect((await post("/api/queue/jobs/1/cancel", "direct", { csrf: false })).status).toBe(403);
    expect((await post("/api/queue/jobs/1/cancel", "direct", { origin: null })).status).toBe(403);
    expect((await post("/api/queue/jobs/1/cancel", "direct", { origin: "http://evil.example" })).status).toBe(403);
    const ok = await post("/api/queue/jobs/1/cancel", "direct");
    expect(ok.status).toBe(202);
    expect(channelRows()).toMatchObject([{ jobId: 1, action: "cancel", requestedBy: "local", status: "requested" }]);
    expect((await post("/api/queue/jobs/1/cancel", "direct")).status).toBe(409); // already pending
    // The queue database itself is never written by the dashboard.
    expect(queue.status(1)).toBe("pending");
  });

  test("the HTTPS localhost route is local only when every forwarded hop is loopback", async () => {
    await listen({ mode: "local" });
    expect((await post("/api/queue/jobs/1/cancel", "localhost")).status).toBe(403);
    expect((await post("/api/queue/jobs/1/cancel", "localhost", { xff: "192.168.1.20" })).status).toBe(403);
    expect((await post("/api/queue/jobs/1/cancel", "localhost", { xff: "127.0.0.1, 10.0.0.2" })).status).toBe(403);
    expect((await post("/api/queue/jobs/1/cancel", "localhost", { xff: "127.0.0.1" })).status).toBe(202);
  });

  test("anonymous LAN and Tailscale requests stay read-only", async () => {
    await listen({ mode: "local" });
    expect((await post("/api/queue/jobs/1/cancel", "lan", { xff: "192.168.1.20" })).status).toBe(403);
    expect((await post("/api/queue/jobs/1/cancel", "lan", { xff: "127.0.0.1" })).status).toBe(403);
    expect((await post("/api/queue/jobs/1/cancel", "tailscale")).status).toBe(403);
    expect((await post("/api/queue/jobs/1/cancel", "direct", { xff: "192.168.1.20" })).status).toBe(403);
  });

  test("refuses actions on publications and finished jobs", async () => {
    await listen({ mode: "local" });
    expect((await post("/api/queue/jobs/2/cancel", "direct")).status).toBe(409);
    expect((await post("/api/queue/jobs/2/retry", "direct")).status).toBe(409);
    expect((await post("/api/queue/jobs/3/cancel", "direct")).status).toBe(409);
    expect((await post("/api/queue/jobs/1/retry", "direct")).status).toBe(409);
    expect((await post("/api/queue/jobs/99/cancel", "direct")).status).toBe(404);
    expect((await post("/api/queue/jobs/abc/cancel", "direct")).status).toBe(404);
  });

  test("mode off disables every mutation", async () => {
    await listen({ mode: "off", tokenDigest: digestToken(TOKEN) });
    expect((await post("/api/queue/jobs/1/cancel", "direct")).status).toBe(403);
    expect((await post("/api/admin/login", "tailscale", { body: { token: TOKEN } })).status).toBe(403);
  });
});

describe("dedicated admin secret", () => {
  test("login over HTTPS elevates a rotated session; the secret is never echoed", async () => {
    await listen({ mode: "local", tokenDigest: digestToken(TOKEN) });
    const state = await (await fetch(`${base}/api/admin`, { headers: routeHeaders("tailscale") })).json() as { tokenLogin: boolean; actor: null };
    expect(state).toMatchObject({ tokenLogin: true, actor: null });
    const s = await session("tailscale");
    expect((await postWith("/api/admin/login", "tailscale", s, { body: { token: "wrong" } })).status).toBe(403);
    const login = await postWith("/api/admin/login", "tailscale", s, { body: { token: TOKEN } });
    expect(login.status).toBe(200);
    const text = await login.text();
    expect(text).not.toContain(TOKEN);
    const { csrfToken } = JSON.parse(text) as { csrfToken: string };
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    expect(cookie).not.toBe(s.cookie);
    expect(login.headers.get("set-cookie")).toContain("Secure");
    // The old session lost its CSRF token.
    expect((await postWith("/api/queue/jobs/1/cancel", "tailscale", s)).status).toBe(403);
    const elevated = { csrfToken, cookie };
    expect((await postWith("/api/queue/jobs/1/cancel", "tailscale", elevated)).status).toBe(202);
    expect(channelRows()[0]).toMatchObject({ requestedBy: "token" });
    expect((await postWith("/api/admin/logout", "tailscale", elevated)).status).toBe(200);
    expect((await postWith("/api/queue/jobs/1/retry", "tailscale", elevated)).status).toBe(403);
    const html = await (await fetch(`${base}/`, { headers: routeHeaders("tailscale") })).text();
    expect(html).not.toContain(TOKEN);
  });

  test("login is refused over plain HTTP on the LAN and rate limited", async () => {
    await listen({ mode: "local", tokenDigest: digestToken(TOKEN) });
    const lan = await post("/api/admin/login", "lan", { xff: "192.168.1.20", body: { token: TOKEN } });
    expect(lan.status).toBe(403);
    expect(await lan.text()).toContain("HTTPS");
    const s = await session("tailscale");
    for (let i = 0; i < 5; i++) {
      expect((await postWith("/api/admin/login", "tailscale", s, { body: { token: "nope" + i } })).status).toBe(403);
    }
    expect((await postWith("/api/admin/login", "tailscale", s, { body: { token: TOKEN } })).status).toBe(429);
  });

  test("concurrent login attempts share one bounded window", async () => {
    await listen({ mode: "local", tokenDigest: digestToken(TOKEN) });
    const s = await session("tailscale");
    const attempts = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      postWith("/api/admin/login", "tailscale", s, { body: { token: `wrong-${i}` } }),
    ));
    expect(attempts.filter((res) => res.status === 403)).toHaveLength(5);
    expect(attempts.filter((res) => res.status === 429)).toHaveLength(5);
  });

  test("token mode requires the secret even locally", async () => {
    await listen({ mode: "token", tokenDigest: digestToken(TOKEN) });
    expect((await post("/api/queue/jobs/1/cancel", "direct")).status).toBe(403);
    const s = await session("direct");
    const login = await postWith("/api/admin/login", "direct", s, { body: { token: TOKEN } });
    expect(login.status).toBe(200);
    const { csrfToken } = (await login.json()) as { csrfToken: string };
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    expect((await postWith("/api/queue/jobs/1/cancel", "direct", { csrfToken, cookie })).status).toBe(202);
  });
});

describe("adminConfigFromEnv", () => {
  test("defaults to local administration and validates the secret file", async () => {
    await listen({ mode: "local" }, false);
    expect(await adminConfigFromEnv({})).toEqual({ mode: "local" });
    await expect(adminConfigFromEnv({ NTREVIEW_DASHBOARD_ADMIN: "lan" })).rejects.toThrow();
    await expect(adminConfigFromEnv({ NTREVIEW_DASHBOARD_ADMIN: "token" })).rejects.toThrow();
    const file = join(dir, "admin.token");
    await writeFile(file, TOKEN + "\n", { mode: 0o644 });
    await chmod(file, 0o644);
    await expect(adminConfigFromEnv({ NTREVIEW_DASHBOARD_ADMIN_TOKEN_FILE: file })).rejects.toThrow("chmod 600");
    await chmod(file, 0o600);
    const config = await adminConfigFromEnv({ NTREVIEW_DASHBOARD_ADMIN_TOKEN_FILE: file });
    expect(config.mode).toBe("local");
    expect(config.tokenDigest?.equals(digestToken(TOKEN))).toBe(true);
    await writeFile(file, "short", { mode: 0o600 });
    await expect(adminConfigFromEnv({ NTREVIEW_DASHBOARD_ADMIN_TOKEN_FILE: file })).rejects.toThrow();
  });
});
