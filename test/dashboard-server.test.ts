import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { createDashboardServer } from "../src/dashboard/server.ts";
import { DashboardStore } from "../src/dashboard/store.ts";
import { entryFromReport } from "../src/dashboard/types.ts";
import { UsageMonitor, usageFromAcp } from "../src/usage.ts";
import { runReview, type ReviewReport } from "../src/pipeline.ts";
import type { Annotation, ReviewEntry } from "../src/dashboard/types.ts";
import { commit, FakeProvider, makeRepo } from "./helpers.ts";

let dir: string;
let server: Server;
let baseUrl: string;
let store: DashboardStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ntreview-server-test-"));
  store = new DashboardStore(join(dir, "dashboard"));
  await mkdir(join(dir, "dashboard", "reports"), { recursive: true });

  await listen();
});

async function listen(nookUrl?: string, nookLanUrl?: string, nookTailscaleUrl?: string) {
  server = createDashboardServer({
    nookUrl, nookLanUrl, nookTailscaleUrl,
    dataDir: join(dir, "dashboard"),
    host: "127.0.0.1",
    port: 0,
    scanIntervalMs: 0, // disable background scan in tests
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test server address");
  baseUrl = `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

function makeReport(): ReviewReport {
  return {
    status: "ok",
    repo: "test-repo",
    base: "a".repeat(40),
    head: "b".repeat(40),
    model: "mistral-5-0-flash",
    verifyModel: "zai-glm-5-3",
    diff: { files: ["src/a.ts"], addedLines: 10, truncated: false, chars: 500 },
    snapshot: { files: 5, bytes: 1000, skipped: [] },
    review: {
      routing: { deep: false, changedLines: 10, secondPass: null },
      tests: [],
      passes: [{ model: "mistral-5-0-flash", inspections: 5, submissions: 1 }],
      candidates: [{ file: "src/a.ts", line: 3, problem: "p", example: "e", suggestion: "s" }],
      invalid: [],
      inspections: [],
      droppedByCap: 0,
    },
    compatibilityRisks: [],
    verification: { verdicts: [], attempted: 1, confirmed: 1, rejected: 0, errors: [] },
    findings: [{ file: "src/a.ts", line: 3, problem: "p", example: "e", suggestion: "s", verification: "v" }],
  };
}

async function seedReview(): Promise<string> {
  const report = makeReport();
  const entry = entryFromReport(report, {
    source: "import",
    repo: "test-repo",
    prNumber: 1,
    reviewedAt: "2026-01-01T00:00:00Z",
    reportPath: "reports/test.json",
  });
  await writeFile(join(dir, "dashboard", "reports", "test.json"), JSON.stringify(report));
  await store.upsertReview(entry);
  return entry.id;
}

async function getCsrf(): Promise<{ token: string; cookie: string }> {
  const res = await fetch(`${baseUrl}/api/csrf`);
  const data = (await res.json()) as { csrfToken: string };
  const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
  return { token: data.csrfToken, cookie };
}

interface StatsResponse {
  totalReviews: number;
  totalConfirmed: number;
  totalRisks: number;
  totalRejected: number;
  totalErrors: number;
  totalFalsePositives: number;
  totalTokens: number | null;
  totalDurationSeconds: number | null;
  tokensByModel: Record<string, number> | null;
  tokensUnattributed: number | null;
  reviewsWithTokensResolved: number;
}

interface ReviewsResponse {
  reviews: (ReviewEntry & { falsePositives: number })[];
}

interface DetailResponse {
  entry: ReviewEntry;
  report: ReviewReport | null;
  annotations: Annotation[];
}

describe("dashboard server", () => {
  test("GET / serves the HTML dashboard", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const text = await res.text();
    expect(text).toContain("NTReview");
  });

  test("a case rejected at one head and confirmed at the next is counted once", async () => {
    const { dir: repo, base, head: first } = await makeRepo({}, { "a.ts": "a\n" });
    const runAt = async (head: string, verdict: string, previousReport?: ReviewReport) => {
      const provider = new FakeProvider({
        review: () => (previousReport ? [] : [{ ...makeReport().review.candidates[0]!, file: "a.ts", line: 1 }]),
        verify: () => [{ file: "a.ts", line: 1, verdict, evidence: "direct", reason: "checked" }],
      });
      const report = await runReview({ repo, base, head, skill: "S", previousReport, providerFactory: () => provider });
      await store.upsertReview(entryFromReport(report, {
        source: "import", repo: "test-repo", prNumber: 1, reviewedAt: "2026-01-01T00:00:00Z",
      }));
      const stats = (await (await fetch(`${baseUrl}/api/stats`)).json()) as StatsResponse;
      return { report, confirmed: stats.totalConfirmed };
    };
    const rejected = await runAt(first, "reject");
    expect(rejected.confirmed).toBe(0);
    const second = await commit(repo, { "b.ts": "b\n" });
    const confirmed = await runAt(second, "confirm", rejected.report);
    expect(confirmed.report.findings).toHaveLength(1);
    expect(confirmed.report.findings[0]!.carriedFrom).toBeUndefined();
    expect(confirmed.confirmed).toBe(1);
    // From now on it is a known finding.
    const kept = await runAt(await commit(repo, { "c.ts": "c\n" }), "confirm", confirmed.report);
    expect(kept.report.findings[0]!.carriedFrom).toBe(second);
    expect(kept.confirmed).toBe(1);
  });

  test("a finding kept across pushes is counted once", async () => {
    await seedReview();
    const report = makeReport();
    report.head = "c".repeat(40);
    report.findings[0]!.carriedFrom = "b".repeat(40);
    report.findings.push({ ...makeReport().findings[0]!, line: 9 });
    report.compatibilityRisks.push({ ...report.findings[0]!, line: 12 });
    const entry = entryFromReport(report, {
      source: "import", repo: "test-repo", prNumber: 1, reviewedAt: "2026-01-02T00:00:00Z",
    });
    await store.upsertReview(entry);
    expect(entry.summary).toMatchObject({ confirmed: 2, risks: 1, carried: { confirmed: 1, risks: 1 } });
    const stats = (await (await fetch(`${baseUrl}/api/stats`)).json()) as StatsResponse;
    expect(stats).toMatchObject({ totalReviews: 2, totalConfirmed: 2, totalRisks: 0 });
  });

  test("GET /logo.svg serves the logo", async () => {
    const res = await fetch(`${baseUrl}/logo.svg`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/svg+xml");
    expect(await res.text()).toContain("<svg");
  });

  test("GET /api/stats returns aggregate metrics", async () => {
    await seedReview();
    const res = await fetch(`${baseUrl}/api/stats`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as StatsResponse;
    expect(data.totalReviews).toBe(1);
    expect(data.totalConfirmed).toBe(1);
  });

  test("GET /api/reviews lists reviews", async () => {
    await seedReview();
    const res = await fetch(`${baseUrl}/api/reviews`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as ReviewsResponse;
    expect(data.reviews.length).toBe(1);
  });

  test("GET /api/reviews/:id returns detail with report", async () => {
    const id = await seedReview();
    const res = await fetch(`${baseUrl}/api/reviews/${encodeURIComponent(id)}`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as DetailResponse;
    expect(data.entry.id).toBe(id);
    expect(data.report).not.toBeNull();
    expect(data.report!.findings.length).toBe(1);
  });

  test("GET /api/reviews/:id returns 404 for unknown id", async () => {
    const res = await fetch(`${baseUrl}/api/reviews/nonexistent`);
    expect(res.status).toBe(404);
  });

  test("Nook accepts annotations only from its own HTTPS origin", async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const origin = "https://ntreview.localhost";
    await listen(origin);
    const reviewId = await seedReview();
    const proxy = { "X-Forwarded-Host": "ntreview.localhost", "X-Forwarded-Proto": "https" };
    const session = await fetch(`${baseUrl}/api/csrf`, { headers: proxy });
    const cookie = session.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("; Secure");
    const { csrfToken } = await session.json() as { csrfToken: string };
    const headers = { ...proxy, Origin: origin, "X-CSRF-Token": csrfToken, Cookie: cookie.split(";")[0]! };
    const mark = (override: Record<string, string>) => fetch(`${baseUrl}/api/annotations`, {
      method: "POST",
      headers: { ...headers, ...override },
      body: JSON.stringify({ reviewId, file: "src/a.ts", line: 3, kind: "false-positive", note: "" }),
    });
    expect((await mark({ Origin: "https://other.localhost" })).status).toBe(403);
    expect((await mark({ "X-Forwarded-Host": "other.localhost" })).status).toBe(403);
    expect((await mark({ "X-Forwarded-Proto": "http" })).status).toBe(403);
    expect((await mark({ "X-CSRF-Token": "" })).status).toBe(403);
    const res = await mark({});
    expect(res.status).toBe(200);
    const { id } = await res.json() as Annotation;
    const url = `${baseUrl}/api/annotations/${encodeURIComponent(id)}`;
    expect((await fetch(url, { method: "DELETE", headers })).status).toBe(200);
  });

  test("Nook scopes LAN and Serve requests to their advertised origins and ports", async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const lan = "http://ntreview.local";
    const tail = "https://device.example.ts.net:8445";
    await listen("https://ntreview.localhost", lan, tail);
    const reviewId = await seedReview();
    for (const origin of [lan, tail]) {
      const url = new URL(origin);
      const proxy: Record<string, string> = origin === lan
        ? { "X-Forwarded-Host": url.host, "X-Forwarded-Proto": "http" }
        : { Host: url.host };
      const session = await fetch(`${baseUrl}/api/csrf`, { headers: proxy });
      expect(session.status).toBe(200);
      const cookie = session.headers.get("set-cookie") ?? "";
      expect(cookie.includes("; Secure")).toBe(origin === tail);
      const { csrfToken } = await session.json() as { csrfToken: string };
      const mark = (from: string) => fetch(`${baseUrl}/api/annotations`, {
        method: "POST",
        headers: { ...proxy, Origin: from, Cookie: cookie.split(";")[0]!, "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ reviewId, file: "src/a.ts", line: 3, kind: "false-positive", note: "" }),
      });
      expect((await mark(origin === lan ? tail : lan)).status).toBe(403);
      expect((await mark(origin)).status).toBe(200);
    }
    for (const host of ["other.local", "device.example.ts.net:8446", "other.example.ts.net:8445"]) {
      const res = await fetch(`${baseUrl}/api/stats`, { headers: { Host: host } });
      expect(res.status).toBe(403);
    }
  });

  test("ignores forwarded origins outside Nook", async () => {
    const { token, cookie } = await getCsrf();
    const res = await fetch(`${baseUrl}/api/annotations`, {
      method: "POST",
      headers: {
        "X-Forwarded-Host": "ntreview.localhost", "X-Forwarded-Proto": "https",
        Origin: "https://ntreview.localhost", "X-CSRF-Token": token, Cookie: cookie,
      },
      body: "{}",
    });
    expect(res.status).toBe(403);
  });

  test("rejects invalid Host header", async () => {
    const res = await fetch(`${baseUrl}/api/stats`, {
      headers: { Host: "evil.example.com" },
    });
    expect(res.status).toBe(403);
  });

  test("POST /api/annotations requires CSRF token", async () => {
    const id = await seedReview();
    const res = await fetch(`${baseUrl}/api/annotations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        reviewId: id,
        file: "src/a.ts",
        line: 3,
        kind: "false-positive",
        note: "test",
      }),
    });
    expect(res.status).toBe(403);
  });

  test("rejects a different loopback origin even with valid CSRF credentials", async () => {
    const id = await seedReview();
    const { token, cookie } = await getCsrf();
    const res = await fetch(`${baseUrl}/api/annotations`, {
      method: "POST",
      headers: { Origin: "http://127.0.0.1:42", "X-CSRF-Token": token, Cookie: cookie },
      body: JSON.stringify({ reviewId: id, file: "src/a.ts", line: 3, kind: "false-positive" }),
    });
    expect(res.status).toBe(403);
  });

  test("serves the dashboard with a matching script nonce", async () => {
    const res = await fetch(baseUrl);
    const html = await res.text();
    const nonce = html.match(/<script nonce="([^"]+)">/)?.[1];
    expect(nonce).toBeTruthy();
    expect(res.headers.get("content-security-policy")).toContain(`script-src 'nonce-${nonce}'`);
  });

  test("POST /api/annotations works with CSRF token", async () => {
    const id = await seedReview();
    const { token, cookie } = await getCsrf();
    const res = await fetch(`${baseUrl}/api/annotations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": token,
        Cookie: cookie,
      },
      body: JSON.stringify({
        reviewId: id,
        file: "src/a.ts",
        line: 3,
        kind: "false-positive",
        note: "not a real bug",
      }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as Annotation;
    expect(data.kind).toBe("false-positive");
    expect(data.note).toBe("not a real bug");
  });

  test("POST /api/annotations rejects file:line not in confirmed findings", async () => {
    const id = await seedReview();
    const { token, cookie } = await getCsrf();
    const res = await fetch(`${baseUrl}/api/annotations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": token,
        Cookie: cookie,
      },
      body: JSON.stringify({
        reviewId: id,
        file: "src/other.ts",
        line: 99,
        kind: "false-positive",
        note: "test",
      }),
    });
    expect(res.status).toBe(400);
    const data = (await res.json()) as { error: string };
    expect(data.error).toContain("not a confirmed finding");
  });

  test("POST /api/annotations rejects path traversal in file", async () => {
    const id = await seedReview();
    const { token, cookie } = await getCsrf();
    const res = await fetch(`${baseUrl}/api/annotations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": token,
        Cookie: cookie,
      },
      body: JSON.stringify({
        reviewId: id,
        file: "../../../etc/passwd",
        line: 1,
        kind: "false-positive",
        note: "test",
      }),
    });
    expect(res.status).toBe(400);
  });

  test("DELETE /api/annotations/:id cancels annotation", async () => {
    const id = await seedReview();
    const { token, cookie } = await getCsrf();

    // Create annotation
    const createRes = await fetch(`${baseUrl}/api/annotations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": token,
        Cookie: cookie,
      },
      body: JSON.stringify({
        reviewId: id,
        file: "src/a.ts",
        line: 3,
        kind: "false-positive",
        note: "test",
      }),
    });
    const annotation = (await createRes.json()) as Annotation;

    // Cancel it
    const deleteRes = await fetch(
      `${baseUrl}/api/annotations/${encodeURIComponent(annotation.id)}`,
      {
        method: "DELETE",
        headers: { "X-CSRF-Token": token, Cookie: cookie },
      },
    );
    expect(deleteRes.status).toBe(200);
    const data = (await deleteRes.json()) as Annotation;
    expect(data.cancelledAt).not.toBeNull();
  });

  test("static file serving does not expose files outside public dir", async () => {
    // The URL parser normalizes plain ../ away before the request reaches the
    // server. Verify that traversal attempts never return file contents.
    const res = await fetch(`${baseUrl}/../etc/passwd`);
    expect(res.status).not.toBe(200);
    const text = await res.text();
    expect(text).not.toContain("root:");
  });

  test("non-GET non-API returns 405", async () => {
    const res = await fetch(`${baseUrl}/`, { method: "POST" });
    expect(res.status).toBe(405);
  });

  test("security headers are present on static files", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toBeTruthy();
  });

  test("stats counts failed sessions as errors", async () => {
    const report = makeReport();
    report.status = "error";
    report.error = "Review session failed";
    report.findings = [];
    report.verification = { verdicts: [], attempted: 0, confirmed: 0, rejected: 0, errors: [] };
    const entry = entryFromReport(report, {
      source: "import",
      repo: "test-repo",
      reviewedAt: "2026-01-01T00:00:00Z",
    });
    await store.upsertReview(entry);

    const res = await fetch(`${baseUrl}/api/stats`);
    const data = (await res.json()) as StatsResponse;
    expect(data.totalErrors).toBe(1);
  });

  test("stats aggregates tokensByModel via resolveTokensByModel", async () => {
    // Entry with family aggregates only (no byModel) - resolution crosses
    // families with declared model IDs.
    const report = makeReport();
    const entry = entryFromReport(report, {
      source: "import",
      repo: "test-repo",
      reviewedAt: "2026-01-01T00:00:00Z",
      tokens: { total: 1000, cached: 0, mistral: 700, deepseek: 0, glm: 300 },
    });
    await store.upsertReview(entry);

    const res = await fetch(`${baseUrl}/api/stats`);
    const data = (await res.json()) as StatsResponse;
    expect(data.tokensByModel).not.toBeNull();
    expect(data.tokensByModel!["mistral-5-0-flash"]).toBe(700);
    expect(data.tokensByModel!["zai-glm-5-3"]).toBe(300);
    expect(data.tokensUnattributed).toBe(0);
    expect(data.reviewsWithTokensResolved).toBe(1);
  });

  test("stats separate measured zero, missing and incomplete breakdowns", async () => {
    const report = makeReport();
    await store.upsertReviews([null, 0, 100].map((total, index) => entryFromReport(report, {
      source: "import", repo: "test-repo", prNumber: index + 1,
      reviewedAt: "2026-01-01T00:00:00Z",
      tokens: total === null ? null : {
        total, cached: 0, mistral: 0, deepseek: 0, glm: 0,
        byModel: { "future-model": total / 2, "cached-model": 0 },
      },
    })));
    const data = await (await fetch(`${baseUrl}/api/stats`)).json();
    expect(data).toMatchObject({
      totalReviews: 3, totalTokens: 100, reviewsWithTokens: 2, reviewsWithTokensResolved: 1,
      tokensByModel: { "future-model": 50, "cached-model": 0 }, tokensUnattributed: 50,
    });
  });

  test("stats reports null tokensByModel when no token data", async () => {
    const res = await fetch(`${baseUrl}/api/stats`);
    const data = (await res.json()) as StatsResponse;
    expect(data.tokensByModel).toBeNull();
    expect(data.tokensUnattributed).toBeNull();
  });

  test("GET /api/quotas returns empty state when no usage DB exists", async () => {
    const res = await fetch(`${baseUrl}/api/quotas`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      enabled: boolean;
      quotas: unknown[];
      usageByModel: unknown[];
      budget: unknown;
    };
    expect(data.enabled).toBe(false);
    expect(data.quotas).toEqual([]);
    expect(data.usageByModel).toEqual([]);
    expect(data.budget).toBeNull();
  });

  test("GET /api/quotas reads quota state, budget and usage from SQLite (readonly)", async () => {
    // Seed a usage DB in write mode (simulates what the CLI/pipeline does).
    const usageDbPath = join(dir, "usage.db");
    const monitor = new UsageMonitor(usageDbPath, { dailyTokens: 10000, prTokens: 5000 });
    monitor.recordSession("s1", "test-repo#1", "mistral-5-0-flash", "review",
      usageFromAcp({ totalTokens: 3000, cachedReadTokens: 1000 })!);
    monitor.recordSession("s2", "test-repo#1", "zai-glm-5-3", "verify",
      usageFromAcp({ totalTokens: 500, cachedReadTokens: 100 })!);
    monitor.recordBudget({
      usagePercentage: 42.5,
      resetAt: "2026-02-01T00:00:00Z",
      paygEnabled: false,
      snapshotsAt: "2026-01-15T10:00:00Z",
    });
    monitor.close();

    // Restart server with usagePath pointing at the seeded DB.
    await new Promise<void>((resolve) => server.close(() => resolve()));
    server = createDashboardServer({
      dataDir: join(dir, "dashboard"),
      host: "127.0.0.1",
      port: 0,
      scanIntervalMs: 0,
      usagePath: usageDbPath,
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing address");
    baseUrl = `http://127.0.0.1:${address.port}`;

    // Global quotas (no review filter).
    const res = await fetch(`${baseUrl}/api/quotas`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      enabled: boolean;
      quotas: { kind: string; key: string; limitTokens: number; usedTokens: number; remainingTokens: number }[];
      usageByModel: { model: string; outsideCacheTokens: number; sessions: number }[];
      budget: { usagePercentage: number; resetAt: string | null; paygEnabled: boolean; snapshotsAt: string } | null;
    };
    expect(data.enabled).toBe(true);
    expect(data.quotas).toHaveLength(1); // only day quota without reviewKey
    expect(data.quotas[0]!.kind).toBe("day");
    expect(data.quotas[0]!.limitTokens).toBe(10000);
    expect(data.quotas[0]!.usedTokens).toBe(2400); // 2000 + 400 outside cache
    expect(data.budget).not.toBeNull();
    expect(data.budget!.usagePercentage).toBe(42.5);
    expect((data as unknown as { plan: { enabled: boolean; policy: unknown; decisions: unknown[] } }).plan)
      .toEqual({ enabled: false, policy: null, decisions: [] });
    expect(data.budget!.resetAt).toBe("2026-02-01T00:00:00Z");
    expect(data.budget!.paygEnabled).toBe(false);
    expect(data.usageByModel).toHaveLength(2);

    // Per-PR quotas (with review filter).
    const prRes = await fetch(`${baseUrl}/api/quotas?review=${encodeURIComponent("test-repo#1")}`);
    const prData = (await prRes.json()) as typeof data;
    expect(prData.quotas).toHaveLength(2); // day + pr
    const prQuota = prData.quotas.find((q) => q.kind === "pr");
    expect(prQuota).toBeDefined();
    expect(prQuota!.limitTokens).toBe(5000);
    expect(prQuota!.usedTokens).toBe(2400);
  });

  test("GET /api/quotas does not create the usage DB file", async () => {
    const usageDbPath = join(dir, "should-not-exist.db");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    server = createDashboardServer({
      dataDir: join(dir, "dashboard"),
      host: "127.0.0.1",
      port: 0,
      scanIntervalMs: 0,
      usagePath: usageDbPath,
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing address");
    baseUrl = `http://127.0.0.1:${address.port}`;

    const res = await fetch(`${baseUrl}/api/quotas`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as { enabled: boolean };
    expect(data.enabled).toBe(false);

    // The file must NOT have been created by the readonly open.
    const { existsSync } = await import("node:fs");
    expect(existsSync(usageDbPath)).toBe(false);
  });
});
