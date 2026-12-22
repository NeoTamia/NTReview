// Authorization for dashboard mutations of the webhook queue. Reading stays
// open to whoever can reach the dashboard; cancel and retry require one of:
//   - local administration: a direct loopback connection, or the HTTPS
//     `.localhost` Nook route when every X-Forwarded-For hop is loopback
//     (Caddy replaces that header with the real client address). LAN and
//     Tailscale routes are never "local";
//   - a dedicated admin secret, read once from a 0600 file
//     (NTREVIEW_DASHBOARD_ADMIN_TOKEN_FILE), entered in the dashboard and
//     exchanged for a short server-side elevation of the session. Login is
//     refused over plain HTTP from the network (LAN route) so the secret never
//     crosses the network in clear. The secret is never put in a URL, an HTML
//     page, a response or a log; only its SHA-256 digest is kept in memory.
// CSRF tokens and a strict Origin check are enforced on top of either mode.
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage } from "node:http";

export type AdminMode = "off" | "local" | "token";
export type RouteKind = "loopback" | "localhost" | "lan" | "tailscale";

export interface DashboardAdminConfig {
  mode: AdminMode;
  /** SHA-256 digest of the dedicated secret, when configured. */
  tokenDigest?: Buffer;
}

export const ADMIN_SESSION_TTL_MS = 30 * 60 * 1000;
const MIN_TOKEN_CHARS = 32;
const MAX_TOKEN_CHARS = 512;

export function digestToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

/** Load the admin settings. Misconfiguration throws: the dashboard does not start. */
export async function adminConfigFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<DashboardAdminConfig> {
  const raw = env.NTREVIEW_DASHBOARD_ADMIN ?? "";
  const mode: AdminMode = raw === "" ? "local" : (raw as AdminMode);
  if (mode !== "off" && mode !== "local" && mode !== "token") {
    throw new Error('NTREVIEW_DASHBOARD_ADMIN must be "local", "token" or "off"');
  }
  const file = env.NTREVIEW_DASHBOARD_ADMIN_TOKEN_FILE;
  if (!file) {
    if (mode === "token") throw new Error("NTREVIEW_DASHBOARD_ADMIN=token requires NTREVIEW_DASHBOARD_ADMIN_TOKEN_FILE");
    return { mode };
  }
  const info = await stat(file).catch(() => null);
  if (!info || !info.isFile()) throw new Error("Admin token file is missing or not a regular file");
  if ((info.mode & 0o077) !== 0) throw new Error("Admin token file must not be readable by group or others (chmod 600)");
  if (info.size > MAX_TOKEN_CHARS + 2) throw new Error("Admin token file is too large");
  const token = (await readFile(file, "utf8")).trim();
  if (token.length < MIN_TOKEN_CHARS || token.length > MAX_TOKEN_CHARS || /\s/.test(token)) {
    throw new Error(`Admin token must be a single word of ${MIN_TOKEN_CHARS} to ${MAX_TOKEN_CHARS} characters`);
  }
  return { mode, tokenDigest: digestToken(token) };
}

export function tokenMatches(config: DashboardAdminConfig, candidate: unknown): boolean {
  if (!config.tokenDigest || typeof candidate !== "string" || candidate.length > MAX_TOKEN_CHARS) return false;
  return timingSafeEqual(digestToken(candidate), config.tokenDigest);
}

function loopbackAddress(value: string | undefined): boolean {
  if (!value) return false;
  const v = value.trim().replace(/^\[|\]$/g, "").replace(/^::ffff:/i, "");
  return /^127(\.\d{1,3}){3}$/.test(v) || v === "::1";
}

/**
 * True when the request comes from this machine. A Forwarded header (unknown
 * proxy semantics) or any non-loopback X-Forwarded-For hop disqualifies it.
 */
export function isLocalRequest(req: IncomingMessage, kind: RouteKind): boolean {
  if (!loopbackAddress(req.socket.remoteAddress)) return false;
  if (req.headers.forwarded !== undefined) return false;
  const xff = req.headers["x-forwarded-for"];
  if (Array.isArray(xff)) return false;
  const hops = xff === undefined ? null : xff.split(",");
  const allLoopback = hops !== null && hops.length > 0 && hops.every((h) => loopbackAddress(h));
  if (kind === "loopback") return hops === null || allLoopback;
  if (kind === "localhost") return allLoopback;
  return false;
}

/** The secret may be typed only over HTTPS or a direct loopback connection. */
export function tokenLoginTransportOk(req: IncomingMessage, origin: string, kind: RouteKind): boolean {
  return origin.startsWith("https://") || isLocalRequest(req, kind);
}

/** Fixed-window limiter for failed logins (process-wide). */
export class LoginLimiter {
  private failures: number[] = [];

  constructor(private readonly max = 5, private readonly windowMs = 10 * 60 * 1000) {}

  blocked(now = Date.now()): boolean {
    this.failures = this.failures.filter((t) => now - t < this.windowMs);
    return this.failures.length >= this.max;
  }

  fail(now = Date.now()): void {
    this.failures.push(now);
  }

  reset(): void {
    this.failures = [];
  }
}
