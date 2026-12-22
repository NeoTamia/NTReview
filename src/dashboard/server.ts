// HTTP server for the local dashboard. Separate from the GitHub webhook
// server: it serves the review history UI and a small JSON API, binds to
// loopback by default, and never exposes the webhook endpoint.
//
// Security model:
// - Host header must match the configured listen address (prevents DNS
//   rebinding). Origin is checked on every state-changing request.
// - State-changing API calls require a per-session CSRF token issued by
//   GET /api/csrf and sent back in the X-CSRF-Token header.
// - Report files are read only from inside the dashboard data directory;
//   path traversal and symlinks escaping the root are rejected (realpath).
// - Annotations are accepted only when file:line matches a confirmed finding
//   or compatibility risk in the stored report.
// - All JSON output is serialized by JSON.stringify; the frontend escapes all
//   interpolated text before inserting it into the DOM.
// - Request bodies are size-capped.
// - A background scan picks up new GitHub cache reports without manual import.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile, realpath } from "node:fs/promises";
import { join, normalize, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ReviewReport } from "../pipeline.ts";
import { importGithubCache } from "./import.ts";
import { DashboardStore } from "./store.ts";
import { findingKey, resolveTokensByModel, type ReviewDetail } from "./types.ts";
import { UsageMonitor } from "../usage.ts";
import { join as joinPath } from "node:path";

const MAX_BODY_BYTES = 64 * 1024;
// fileURLToPath may or may not keep a trailing slash; strip it for safe joins.
const PUBLIC_DIR = fileURLToPath(new URL("./public", import.meta.url)).replace(/[/\\]$/, "");

export interface DashboardConfig {
  /** Directory holding reviews.json, annotations.json and reports/. */
  dataDir: string;
  host: string;
  port: number;
  /** Exact local route announced by Nook, if launched through Nook. */
  nookUrl?: string;
  nookLanUrl?: string;
  nookTailscaleUrl?: string;
  /** Optional GitHub cache dir to scan periodically for new reports. */
  githubCacheDir?: string;
  /** Scan interval in ms (default 30s). Set to 0 to disable. */
  scanIntervalMs?: number;
  /**
   * Path to the usage SQLite database for /api/quotas (read-only).
   * Falls back to <githubCacheDir>/usage.db when unset.
   */
  usagePath?: string;
}

interface Session {
  csrfToken: string;
  createdAt: number;
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message });
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error("body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Resolve a relative path inside the data dir, rejecting traversal and
 * symlinks that escape the root (checked via realpath).
 */
async function resolveInsideDataDir(dataDir: string, relPath: string): Promise<string | null> {
  const normalized = normalize(relPath).replace(/^(\.\.[/\\])+/, "");
  const candidate = resolve(join(dataDir, normalized));
  const root = resolve(dataDir);
  if (candidate !== root && !candidate.startsWith(root + sep)) return null;
  // Follow symlinks and re-check.
  try {
    const [realRoot, realCandidate] = await Promise.all([
      realpath(root),
      realpath(candidate),
    ]);
    if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + sep)) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

/** Collect the set of file:line anchors that can be annotated for a report. */
function annotatableKeys(report: ReviewReport | null): Set<string> {
  const keys = new Set<string>();
  if (!report) return keys;
  for (const f of report.findings ?? []) keys.add(findingKey(f.file, f.line));
  for (const r of report.compatibilityRisks ?? []) keys.add(findingKey(r.file, r.line));
  return keys;
}

export function createDashboardServer(config: DashboardConfig): Server {
  const store = new DashboardStore(config.dataDir);
  const routes = new Map<string, URL>();
  function addRoute(value: string | undefined, protocol: string, suffix: string) {
    if (!value) return;
    const url = new URL(value);
    if (url.protocol !== protocol || !url.hostname.endsWith(suffix)
        || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new Error(`Expected a ${protocol}//*${suffix} origin from Nook`);
    }
    routes.set(url.host, url);
  }
  if (config.nookUrl) {
    addRoute(config.nookUrl, "https:", ".localhost");
    addRoute(config.nookLanUrl, "http:", ".local");
    addRoute(config.nookTailscaleUrl, "https:", ".ts.net");
  }
  const sessions = new Map<string, Session>();
  const scanIntervalMs = config.scanIntervalMs ?? 30_000;
  let scanTimer: ReturnType<typeof setInterval> | null = null;
  let scanning = false;

  // Periodically pick up new GitHub cache reports so they appear without a
  // manual re-import. Skip if already scanning or no cache dir configured.
  if (config.githubCacheDir && scanIntervalMs > 0) {
    const scan = async () => {
      if (scanning) return;
      scanning = true;
      try {
        await importGithubCache({ cacheDir: config.githubCacheDir!, store });
      } catch {
        // Best-effort: a failed scan must not crash the server.
      } finally {
        scanning = false;
      }
    };
    scanTimer = setInterval(scan, scanIntervalMs);
    scanTimer.unref?.();
    // Run once at startup.
    void scan();
  }

  function sessionId(req: IncomingMessage): string | null {
    const cookie = req.headers.cookie ?? "";
    const match = cookie.match(/(?:^|;\s*)ntreview_session=([a-f0-9]+)/);
    return match?.[1] ?? null;
  }

  // Caddy normally rewrites Host to the loopback upstream. Forwarding
  // headers may select the configured Nook origin, never supply a new one.
  function requestOrigin(req: IncomingMessage): string | null {
    const host = req.headers.host ?? "";
    const loopback = /^(127\.0\.0\.1|localhost|\[::1\])(:[0-9]{1,5})?$/i.test(host);
    const forwarded = req.headers["x-forwarded-host"];
    if (routes.size && (forwarded !== undefined || !loopback)) {
      if (Array.isArray(forwarded)) return null;
      const route = routes.get(forwarded ?? host);
      if (!route || (!loopback && host !== route.host)) return null;
      const proto = req.headers["x-forwarded-proto"];
      // Serve passes the original Host directly, Caddy forwards it separately.
      if (proto !== route.protocol.slice(0, -1) &&
          !(proto === undefined && host === route.host && route.hostname.endsWith(".ts.net"))) return null;
      return route.origin;
    }
    return loopback ? `http://${host}` : null;
  }

  function checkCsrf(req: IncomingMessage): boolean {
    const sid = sessionId(req);
    if (!sid) return false;
    const session = sessions.get(sid);
    if (!session) return false;
    if (Date.now() - session.createdAt > SESSION_TTL_MS) {
      sessions.delete(sid);
      return false;
    }
    const token = req.headers["x-csrf-token"];
    return typeof token === "string" && token === session.csrfToken;
  }

  /** Load the full report for a review entry, or null if unavailable. */
  async function loadReport(entry: { reportPath: string | null }): Promise<ReviewReport | null> {
    if (!entry.reportPath) return null;
    const full = await resolveInsideDataDir(config.dataDir, entry.reportPath);
    if (!full) return null;
    try {
      return JSON.parse(await readFile(full, "utf8")) as ReviewReport;
    } catch {
      return null;
    }
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const path = url.pathname;

    // --- GET /api/csrf — issue a session + CSRF token ---------------------
    if (req.method === "GET" && path === "/api/csrf") {
      const sid = sessionId(req);
      let session: Session;
      let isNew = false;
      if (sid && sessions.has(sid)) {
        session = sessions.get(sid)!;
        if (Date.now() - session.createdAt > SESSION_TTL_MS) {
          sessions.delete(sid);
          isNew = true;
        }
      } else {
        isNew = true;
      }
      if (isNew) {
        const newId = randomBytes(16).toString("hex");
        session = { csrfToken: randomBytes(24).toString("hex"), createdAt: Date.now() };
        sessions.set(newId, session);
        res.setHeader(
          "Set-Cookie",
          `ntreview_session=${newId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${url.protocol === "https:" ? "; Secure" : ""}`,
        );
      }
      sendJson(res, 200, { csrfToken: session!.csrfToken });
      return;
    }

    // --- GET /api/reviews — list all review entries -----------------------
    if (req.method === "GET" && path === "/api/reviews") {
      const reviews = await store.listReviews();
      const annotations = await store.listAnnotations();
      const fpCounts = new Map<string, number>();
      for (const a of annotations) {
        if (a.cancelledAt || a.kind !== "false-positive") continue;
        fpCounts.set(a.reviewId, (fpCounts.get(a.reviewId) ?? 0) + 1);
      }
      sendJson(res, 200, {
        reviews: reviews.map((r) => ({ ...r, falsePositives: fpCounts.get(r.id) ?? 0 })),
      });
      return;
    }

    // --- GET /api/reviews/:id — full detail (includes report) -------------
    const detailMatch = path.match(/^\/api\/reviews\/(.+)$/);
    if (req.method === "GET" && detailMatch) {
      const id = decodeURIComponent(detailMatch[1]!);
      const entry = await store.getReview(id);
      if (!entry) {
        sendError(res, 404, "review not found");
        return;
      }
      const annotations = await store.listAnnotations(id);
      const report = await loadReport(entry);
      const detail: ReviewDetail = { entry, report, annotations };
      sendJson(res, 200, detail);
      return;
    }

    // --- POST /api/annotations — create or update an annotation -----------
    if (req.method === "POST" && path === "/api/annotations") {
      if (!checkCsrf(req)) {
        sendError(res, 403, "invalid CSRF token");
        return;
      }
      let body: { reviewId?: string; file?: string; line?: number; kind?: string; note?: string };
      try {
        const raw = await readBody(req);
        body = JSON.parse(raw.toString("utf8"));
      } catch {
        sendError(res, 400, "invalid JSON body");
        return;
      }
      const { reviewId, file, line, kind, note } = body;
      if (
        typeof reviewId !== "string" ||
        typeof file !== "string" ||
        typeof line !== "number" ||
        !Number.isInteger(line) ||
        line < 1 ||
        (kind !== "false-positive" && kind !== "confirmed") ||
        typeof note !== "string"
      ) {
        sendError(res, 400, "invalid annotation payload");
        return;
      }
      if (file.length > 300 || file.includes("\0") || file.startsWith("/") || file.includes("..")) {
        sendError(res, 400, "invalid file path");
        return;
      }
      const entry = await store.getReview(reviewId);
      if (!entry) {
        sendError(res, 404, "review not found");
        return;
      }
      // Only allow annotating anchors that exist as confirmed findings or
      // compatibility risks in the stored report.
      const report = await loadReport(entry);
      const allowed = annotatableKeys(report);
      if (!allowed.has(findingKey(file, line))) {
        sendError(res, 400, "file:line is not a confirmed finding or risk in this report");
        return;
      }
      const annotation = await store.annotate(reviewId, file, line, kind, note);
      sendJson(res, 200, annotation);
      return;
    }

    // --- DELETE /api/annotations/:id — cancel an annotation ---------------
    const cancelMatch = path.match(/^\/api\/annotations\/(.+)$/);
    if (req.method === "DELETE" && cancelMatch) {
      if (!checkCsrf(req)) {
        sendError(res, 403, "invalid CSRF token");
        return;
      }
      const id = decodeURIComponent(cancelMatch[1]!);
      const updated = await store.cancelAnnotation(id);
      if (!updated) {
        sendError(res, 404, "annotation not found");
        return;
      }
      sendJson(res, 200, updated);
      return;
    }

    // --- GET /api/stats — aggregate metrics -------------------------------
    if (req.method === "GET" && path === "/api/stats") {
      const reviews = await store.listReviews();
      const annotations = await store.listAnnotations();
      const activeFp = annotations.filter((a) => !a.cancelledAt && a.kind === "false-positive");

      const totalTokens = reviews.reduce((sum, r) => sum + (r.tokens?.total ?? 0), 0);
      const totalDuration = reviews.reduce((sum, r) => sum + (r.durationSeconds ?? 0), 0);
      const withTokens = reviews.filter((r) => r.tokens !== null).length;
      const withDuration = reviews.filter((r) => r.durationSeconds !== null).length;

      // Aggregate tokens by exact model ID using the shared resolution
      // function. Works on historical entries without byModel by crossing
      // provider-family aggregates with declared model IDs. Tracks partial
      // attribution so the UI can show the unattributed remainder.
      const tokensByModel = new Map<string, number>();
      let totalUnattributed = 0;
      let reviewsWithTokensResolved = 0;
      for (const r of reviews) {
        if (!r.tokens) continue;
        const resolved = resolveTokensByModel(r);
        if (resolved.complete) reviewsWithTokensResolved++;
        for (const [id, count] of resolved.byModel) {
          tokensByModel.set(id, (tokensByModel.get(id) ?? 0) + count);
        }
        totalUnattributed += resolved.unattributed;
      }

      const byRepo = new Map<string, number>();
      const byModel = new Map<string, number>();
      let totalConfirmed = 0;
      let totalRisks = 0;
      let totalRejected = 0;
      let totalErrors = 0;

      for (const r of reviews) {
        byRepo.set(r.repo, (byRepo.get(r.repo) ?? 0) + 1);
        for (const p of r.passes) {
          byModel.set(p.model, (byModel.get(p.model) ?? 0) + 1);
        }
        totalConfirmed += r.summary.confirmed;
        totalRisks += r.summary.risks;
        totalRejected += r.summary.rejected;
        // Count verification errors plus reviews that failed before verification
        // (status="error" with no verification errors recorded).
        totalErrors += r.summary.errors;
        if (r.status === "error" && r.summary.errors === 0) totalErrors += 1;
      }

      sendJson(res, 200, {
        totalReviews: reviews.length,
        totalConfirmed,
        totalRisks,
        totalRejected,
        totalErrors,
        totalFalsePositives: activeFp.length,
        totalTokens: withTokens > 0 ? totalTokens : null,
        totalDurationSeconds: withDuration > 0 ? totalDuration : null,
        reviewsWithTokens: withTokens,
        reviewsWithDuration: withDuration,
        tokensByModel:
          withTokens > 0 ? Object.fromEntries(tokensByModel) : null,
        tokensUnattributed: withTokens > 0 ? totalUnattributed : null,
        reviewsWithTokensResolved,
        byRepo: Object.fromEntries(byRepo),
        byModel: Object.fromEntries(byModel),
      });
      return;
    }

    // --- GET /api/quotas — quota state, budget, usage (READ-ONLY) ---------
    if (req.method === "GET" && path === "/api/quotas") {
      // Read-only: never creates files, never writes. The dashboard service
      // may not load .env; the persisted quota config is read from the DB.
      // Path: config.usagePath, else <githubCacheDir>/usage.db.
      const usagePath =
        config.usagePath ??
        (config.githubCacheDir ? joinPath(config.githubCacheDir, "usage.db") : null);
      if (!usagePath) {
        sendJson(res, 200, { enabled: false, quotas: [], usageByModel: [], budget: null });
        return;
      }
      try {
        const monitor = new UsageMonitor(usagePath, {}, { readonly: true });
        try {
          const reviewKey = url.searchParams.get("review") ?? undefined;
          sendJson(res, 200, {
            enabled: monitor.enabled,
            quotas: monitor.quotaState(reviewKey),
            usageByModel: monitor.usageByModel(reviewKey),
            budget: monitor.latestBudget(),
          });
        } finally {
          monitor.close();
        }
      } catch {
        sendJson(res, 503, { error: "Usage database unavailable" });
      }
      return;
    }

    sendError(res, 404, "not found");
  }

  async function serveStatic(res: ServerResponse, url: URL): Promise<void> {
    if (url.pathname !== "/" && url.pathname !== "/index.html") {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const nonce = randomBytes(18).toString("base64");
    const html = await readFile(join(PUBLIC_DIR, "index.html"), "utf8");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'`,
      "X-Frame-Options": "DENY",
      "Cache-Control": "no-store",
    });
    res.end(html.replace("<script>", `<script nonce="${nonce}">`));
  }

  const server = createServer(async (req, res) => {
    try {
      const origin = requestOrigin(req);
      if (!origin) {
        sendError(res, 403, "host not allowed");
        return;
      }
      if (req.method !== "GET" && req.headers.origin !== undefined && req.headers.origin !== origin) {
        sendError(res, 403, "origin not allowed");
        return;
      }
      const url = new URL(req.url ?? "/", origin);
      if (url.pathname.startsWith("/api/")) {
        await handleApi(req, res, url);
      } else if (req.method === "GET") {
        await serveStatic(res, url);
      } else {
        sendError(res, 405, "method not allowed");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!res.headersSent) sendError(res, 500, message);
      else res.end();
    }
  });

  // Stop the scan timer when the server closes.
  server.on("close", () => {
    if (scanTimer) clearInterval(scanTimer);
  });

  return server;
}
