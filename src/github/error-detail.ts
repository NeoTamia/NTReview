// Bounded, secret-free description of a failed job attempt, kept next to the
// error category so a dead job still says why after the logs are gone. Only
// the error name, a redacted message of at most 500 characters, the error code,
// the HTTP status and a short cause are kept, never a stack trace. Redaction
// is best effort and runs again whenever a stored detail is read: GitHub
// tokens, authorization headers, credentials in URLs, private keys, key=value
// secrets and long opaque strings are replaced, home directories become "~".
import { homedir } from "node:os";

export interface ErrorDetail {
  /** Error class name, such as ReviewFailedError or RequestError. */
  name: string;
  /** Redacted message, on one line, at most MAX_DETAIL_MESSAGE characters. */
  message: string;
  /** errorCode, errno or exit code, when the error carries one. */
  code?: string;
  /** HTTP status, when the error carries one. */
  status?: number;
  /** Name, code and message of the underlying cause, redacted and shortened. */
  cause?: string;
}

export const MAX_DETAIL_MESSAGE = 500;
const MAX_CAUSE = 200;
/** Longest input looked at: the output is far shorter anyway. */
const MAX_INPUT = 8_000;
/** Longest stored JSON accepted on read. */
const MAX_STORED = 4_000;

const NAME = /^[A-Za-z_$][A-Za-z0-9_$.]{0,63}$/;
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const REDACTED = "[redacted]";

/** Opaque run that is kept: a Git object id or a UUID, both useful and public. */
function harmless(run: string): boolean {
  return /^[0-9a-f]{40}$/.test(run) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(run);
}

/** Long run of token characters that looks like a key rather than a word or a path. */
function opaque(run: string): boolean {
  if (harmless(run) || !/[0-9]/.test(run) || !/[A-Za-z]/.test(run)) return false;
  // A readable name: lower-case words joined by - or _ (feature-flag-rollout-v2-migration),
  // most of them letters only, unlike grouped hex (0a1b2c3d-4e5f6a7b-...).
  if (/^[a-z0-9]+(?:[-_][a-z0-9]+){2,}$/.test(run)) {
    const words = run.split(/[-_]/);
    if (words.every((w) => w.length <= 16) && words.filter((w) => /^[a-z]+$/.test(w)).length * 2 > words.length) {
      return false;
    }
  }
  if (!run.includes("/")) return true;
  // Paths have short segments and rarely mix cases with digits; base64 does both.
  const segments = run.split("/").filter(Boolean);
  const average = segments.reduce((n, s) => n + s.length, 0) / Math.max(1, segments.length);
  return /[a-z]/.test(run) && /[A-Z]/.test(run) && average >= 12;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Body length of a GitHub token after its prefix (ghs_ and the like, github_pat_). */
const GITHUB_TOKEN_BODY: Record<string, number> = { github_pat_: 82 };

/**
 * Kept as they are: a counter (max_tokens: 4096, totalTokens=123), and a parser
 * message ("Unexpected token: foo"): after "unexpected" or the like, a bare
 * key, an unquoted ": " and a value that does not look like a key. Everything
 * else is redacted, "token: hunter2" included.
 */
function keyValue(match: string, key: string, sep: string, value: string, offset: number, text: string): string {
  if (/tokens$|tokens?_?(?:count|limit|usage|used)$/i.test(key) && /^\d+$/.test(value)) return match;
  const parser = /\b(unexpected|invalid|unknown|expected|unterminated)\s+$/i.test(text.slice(Math.max(0, offset - 20), offset));
  if (parser && /^token$/i.test(key) && /^:\s+$/.test(sep) && !(value.length >= 8 && /\d/.test(value))) return match;
  return `${key}${sep}${REDACTED}`;
}

/**
 * Characters that print nothing (every default ignorable code point, such as
 * U+200B, U+034F, U+FE0F, U+3164 and tag characters) and line separators:
 * removed before matching, so they cannot split a token.
 */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\u2028\u2029\ufff9-\ufffb]/gu;
/** Start of an absolute path: start of text, a space, a quote, a bracket, = or :. */
const PATH_START = "(^|[\\s'\"`(=:])";

/**
 * Replace anything that may be a secret, strip home directories and control
 * characters, and return a single line. Does not shorten the text. Running it
 * again on its own output changes nothing.
 */
export function redactSecrets(input: string): string {
  // Bounded first: an invisible flood still leaves the text behind it in reach.
  let text = input.slice(0, 4 * MAX_INPUT).replace(INVISIBLE, "");
  if (text.length > MAX_INPUT) {
    // A token cut in two is no longer recognizable: drop the whole word the cut
    // falls in. A scan, since /\S+$/ is quadratic on a long word.
    let end = MAX_INPUT;
    if (!/\s/.test(text[MAX_INPUT]!)) while (end > 0 && !/\s/.test(text[end - 1]!)) end--;
    text = text.slice(0, end);
    if (!text.trim()) text = "[truncated]";
  }
  text = text
    // Private keys and certificates, even without their END line.
    .replace(/-----BEGIN [A-Z0-9 ]{1,40}-----[\s\S]*?(?:-----END [A-Z0-9 ]{1,40}-----|$)/g, "[redacted key]")
    // Credentials in URLs: https://x-access-token:TOKEN@github.com/..., a password may hold a /.
    // A port with a path (host:8080/a/b@c) is not a password.
    .replace(/\b([a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/@:]{1,256}:(?!\d{1,5}(?:[/?#]|$))[^\s@]{0,256}@/gi, `$1${REDACTED}@`)
    .replace(/\b([a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/@]+@/gi, `$1${REDACTED}@`)
    // Authorization headers, whatever the scheme.
    .replace(
      /\b((?:proxy-)?authorization)(["']?\s*[:=]\s*["']?)(?:(basic|bearer|token|digest)\s+)?[^\s"',;]+/gi,
      (_m, key: string, sep: string, scheme?: string) => `${key}${sep}${scheme ? scheme + " " : ""}${REDACTED}`,
    )
    // GitHub tokens: installation, personal, OAuth, user, refresh, fine-grained.
    // A token cut by a line break keeps its next line while it is shorter than a whole one.
    .replace(/\b(gh[pousr]_|github_pat_)([A-Za-z0-9_]+)(\r?\n[A-Za-z0-9_]+)?/g, (_m, prefix: string, body: string, next?: string) =>
      `${prefix}${REDACTED}${next && body.length < (GITHUB_TOKEN_BODY[prefix] ?? 36) ? "" : next ?? ""}`)
    .replace(/\b(bearer)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
    .replace(/\b(token)\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`)
    // Other well-known key formats.
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, `$1-${REDACTED}`)
    .replace(/\bxox[abprs]-[A-Za-z0-9-]+/g, `xox-${REDACTED}`)
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED)
    .replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?/g, REDACTED)
    // key=value and "key": "value" forms (MISTRAL_API_KEY=..., password: ...).
    .replace(
      // Any key holding the word (GITHUB_TOKEN_FILE, api_key_v2, secrets): keyValue keeps counters.
      /\b([A-Za-z0-9_-]{0,40}(?:api[_-]?key|apikey|secret|token|passw(?:or)?d|pwd|credentials?|private[_-]?key)[A-Za-z0-9_-]{0,40})(["']?\s*[:=]\s*["']?)(?!\[redacted)([^\s"',;&]+)/gi,
      keyValue,
    )
    // Long opaque strings: hex or base64 keys of an unknown format.
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, (run) => (opaque(run) ? REDACTED : run));
  // Home directories, so that a message never names the account or its layout.
  const home = homedir();
  // The exact home directory anywhere (file:///home/bob/x); other home-like
  // directories only at the start of a path: app/home/page.tsx stays as it is.
  if (home && home.length > 1) text = text.replace(new RegExp(escapeRegExp(home) + "(?=/|\\b|$)", "g"), "~");
  text = text
    .replace(new RegExp(PATH_START + "(?:/home|/Users)/[^\\s/'\"`:)]+", "g"), "$1~")
    .replace(new RegExp(PATH_START + "/root(?=/|\\s|$)", "g"), "$1~");
  // One line, without control or invisible formatting characters.
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function shorten(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 3).trimEnd() + "...";
}

function codeOf(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" && CODE.test(value) ? value : undefined;
}

function nameOf(value: unknown, fallback: string): string {
  return typeof value === "string" && NAME.test(value) ? value : fallback;
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return "[unserializable value]";
  }
}

function describeCause(cause: unknown): string | undefined {
  if (cause === undefined || cause === null) return undefined;
  if (typeof cause !== "object") return shorten(redactSecrets(String(cause)), MAX_CAUSE) || undefined;
  const { name, code, message } = cause as { name?: unknown; code?: unknown; message?: unknown };
  const parts = [nameOf(name, cause instanceof Error ? "Error" : "Object")];
  const c = codeOf(code);
  if (c) parts[0] += ` (${c})`;
  if (typeof message === "string" && message) parts.push(redactSecrets(message));
  return shorten(parts.join(": "), MAX_CAUSE);
}

/** Bounded, redacted description of any thrown value. */
export function describeError(error: unknown): ErrorDetail {
  if (!(error instanceof Error)) {
    const message = shorten(redactSecrets(stringify(error)), MAX_DETAIL_MESSAGE);
    return { name: "NonError", message: message || "(empty)" };
  }
  const fields = error as Error & { code?: unknown; status?: unknown; signal?: unknown };
  const detail: ErrorDetail = {
    name: nameOf(error.name, "Error"),
    message: shorten(redactSecrets(String(error.message ?? "")), MAX_DETAIL_MESSAGE) || "(empty)",
  };
  const code = codeOf(fields.code) ?? codeOf(fields.signal);
  if (code) detail.code = code;
  if (typeof fields.status === "number" && Number.isInteger(fields.status) && fields.status >= 100 && fields.status < 600) {
    detail.status = fields.status;
  }
  const cause = describeCause(error.cause);
  if (cause) detail.cause = cause;
  return detail;
}

/** One line for the logs: "Name [code=x, status=y]: message (cause: ...)". */
export function formatErrorDetail(detail: ErrorDetail): string {
  const extras = [
    detail.code !== undefined ? `code=${detail.code}` : "",
    detail.status !== undefined ? `status=${detail.status}` : "",
  ].filter(Boolean);
  return `${detail.name}${extras.length ? ` [${extras.join(", ")}]` : ""}: ${detail.message}` +
    (detail.cause ? ` (cause: ${detail.cause})` : "");
}

/** Serialized form stored in the queue. */
export function serializeErrorDetail(detail: ErrorDetail): string {
  return JSON.stringify(detail);
}

/**
 * Read a stored detail. The file may be old, damaged or edited by hand: every
 * field is validated, redacted and bounded again. Null when unusable.
 */
export function parseErrorDetail(raw: unknown): ErrorDetail | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_STORED) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { name, message, code, status, cause } = value as Record<string, unknown>;
  if (typeof message !== "string") return null;
  const detail: ErrorDetail = {
    name: nameOf(name, "Error"),
    message: shorten(redactSecrets(message), MAX_DETAIL_MESSAGE) || "(empty)",
  };
  const c = codeOf(code);
  if (c) detail.code = c;
  if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status < 600) detail.status = status;
  if (typeof cause === "string" && cause) detail.cause = shorten(redactSecrets(cause), MAX_CAUSE);
  return detail;
}
