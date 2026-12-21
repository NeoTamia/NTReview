// GitHub webhook signature verification and pull_request event parsing.
// Only opened / synchronize / ready_for_review are handled; everything else is
// ignored. The payload is untrusted data: it is parsed, never executed.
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

export interface PullRequestEvent {
  action: "opened" | "synchronize" | "ready_for_review";
  number: number;
  headSha: string;
  baseSha: string;
  repoFullName: string;
  installationId: number;
  draft: boolean;
}

const HANDLED_ACTIONS = new Set(["opened", "synchronize", "ready_for_review"]);
const SHA = /^[0-9a-f]{40}$/;

export function parsePullRequestEvent(payload: unknown): PullRequestEvent | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Record<string, unknown>;
  const action = record.action;
  if (typeof action !== "string" || !HANDLED_ACTIONS.has(action)) return null;
  const pr = record.pull_request as Record<string, unknown> | undefined;
  const repo = record.repository as Record<string, unknown> | undefined;
  const installation = record.installation as Record<string, unknown> | undefined;
  if (!pr || !repo || !installation) return null;
  const head = pr.head as Record<string, unknown> | undefined;
  const base = pr.base as Record<string, unknown> | undefined;
  const number = pr.number;
  const headSha = head?.sha;
  const baseSha = base?.sha;
  const fullName = repo.full_name;
  const installationId = installation.id;
  if (
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    typeof headSha !== "string" ||
    !SHA.test(headSha) ||
    typeof baseSha !== "string" ||
    !SHA.test(baseSha) ||
    typeof fullName !== "string" ||
    !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(fullName) ||
    fullName.endsWith("/..") ||
    fullName.endsWith("/.") ||
    typeof installationId !== "number" ||
    !Number.isSafeInteger(installationId) ||
    installationId < 1
  ) {
    return null;
  }
  return {
    action: action as PullRequestEvent["action"],
    number,
    headSha,
    baseSha,
    repoFullName: fullName,
    installationId,
    draft: pr.draft === true,
  };
}
