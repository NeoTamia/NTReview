// Parse signed pull request events and the review commands of PR comments.
// Check the requester’s repository permissions separately before running a review.
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifySignature(
  secret: string,
  rawBody: string | Buffer,
  header: string | null | undefined,
): boolean {
  if (!header || !/^sha256=[a-f0-9]{64}$/.test(header)) return false;
  const given = Buffer.from(header.slice("sha256=".length), "hex");
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

interface EventTarget {
  number: number;
  repoFullName: string;
  installationId: number;
}

export type PullRequestEvent = EventTarget &
  (
    | {
        action: "opened" | "synchronize" | "ready_for_review";
        headSha: string;
        baseSha: string;
        draft: boolean;
      }
    | { action: "feedback"; headSha: string; baseSha: string; thread: string; reply: string }
    // A command from a PR comment: "deep" asks for both models, "rerun" for a
    // new full review of the current head, "sast" for a security-focused pass.
    // requestedAt: when the comment was written, in ms, missing from jobs
    // queued before the field.
    | { action: "deep" | "rerun" | "sast"; requester: string; requestedAt?: number; commentId?: number }
  );

const SHA = /^[0-9a-f]{40}$/;

function target(record: Record<string, unknown>, number: unknown): EventTarget | null {
  const fullName = (record.repository as { full_name?: unknown })?.full_name;
  const installationId = (record.installation as { id?: unknown })?.id;
  if (
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    typeof fullName !== "string" ||
    !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(fullName) ||
    fullName.endsWith("/..") ||
    fullName.endsWith("/.") ||
    typeof installationId !== "number" ||
    !Number.isSafeInteger(installationId) ||
    installationId < 1
  )
    return null;
  return { number, repoFullName: fullName, installationId };
}

export function parsePullRequestEvent(payload: unknown): PullRequestEvent | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Record<string, unknown>;
  const action = record.action;
  if (action !== "opened" && action !== "synchronize" && action !== "ready_for_review") return null;
  const pr = record.pull_request as Record<string, unknown> | undefined;
  const ref = target(record, pr?.number);
  const headSha = (pr?.head as { sha?: unknown })?.sha;
  const baseSha = (pr?.base as { sha?: unknown })?.sha;
  if (
    !ref ||
    typeof headSha !== "string" ||
    !SHA.test(headSha) ||
    typeof baseSha !== "string" ||
    !SHA.test(baseSha)
  )
    return null;
  return { ...ref, action, headSha, baseSha, draft: pr?.draft === true };
}

/** App name a comment mentions to run a command, without the at sign. */
export const DEFAULT_APP_SLUG = "ntreview";

/**
 * The command a whole comment holds, case and spacing aside: "/review deep",
 * "@ntreview deep" or "@ntreview review deep" for a deep review, "/review",
 * "@ntreview" or "@ntreview review" for a new review. The organization that
 * owns the repository works too, as "@neotamia review" or "@neotamia deep":
 * GitHub links an existing account, never a bare app name. It needs the verb,
 * so that a comment mentioning only the organization runs nothing. Null otherwise.
 */
export function commandOf(body: string, slug = DEFAULT_APP_SLUG, owner?: string): "deep" | "rerun" | "sast" | null {
  let text = body.trim().replace(/\s+/g, " ").toLowerCase();
  const mention = `@${slug.toLowerCase()}`;
  text = text.replace(new RegExp(`^${mention}\\[bot\\]`), mention);
  const org = owner ? `@${owner.toLowerCase()}` : undefined;
  if (org && org !== mention) {
    if (text === `${org} deep` || text === `${org} review deep`) return "deep";
    if (text === `${org} sast` || text === `${org} review sast`) return "sast";
    if (text === `${org} review`) return "rerun";
  }
  if (text === "/review deep" || text === `${mention} deep` || text === `${mention} review deep`) return "deep";
  if (text === "/review sast" || text === `${mention} sast` || text === `${mention} review sast`) return "sast";
  if (text === "/review" || text === mention || text === `${mention} review`) return "rerun";
  return null;
}

export function parseCommentCommand(payload: unknown, slug = DEFAULT_APP_SLUG): PullRequestEvent | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Record<string, unknown>;
  const issue = record.issue as { number?: unknown; pull_request?: unknown };
  const comment = record.comment as {
    id?: unknown;
    body?: unknown;
    created_at?: unknown;
    user?: { login?: unknown; type?: unknown };
  };
  const requester = comment?.user?.login;
  const repository = record.repository as { full_name?: unknown; owner?: { type?: unknown } } | undefined;
  // An organization only: "@alwyn974 review" may ask a person for a review.
  const owner = typeof repository?.full_name === "string" && repository.owner?.type === "Organization"
    ? repository.full_name.split("/")[0]
    : undefined;
  if (
    record.action !== "created" ||
    !issue?.pull_request ||
    typeof comment?.body !== "string" ||
    !commandOf(comment.body, slug, owner) ||
    comment.user?.type !== "User" ||
    typeof requester !== "string" ||
    !requester
  )
    return null;
  const ref = target(record, issue.number);
  const written = typeof comment.created_at === "string" ? Date.parse(comment.created_at) : NaN;
  if (!ref) return null;
  return {
    ...ref, action: commandOf(comment.body, slug, owner)!, requester,
    ...(Number.isFinite(written) ? { requestedAt: written } : {}),
    ...(typeof comment.id === "number" && Number.isSafeInteger(comment.id) && comment.id > 0
      ? { commentId: comment.id } : {}),
  };
}
