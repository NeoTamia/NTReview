// The App installation is the viewer. Only threads opened by that viewer
// qualify. Counts are snapshots, never increments from individual deliveries.
import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Octokit } from "@octokit/rest";
import type { Finding, Verdict } from "../findings.ts";
import type { ReviewReport } from "../pipeline.ts";
import { formatComment } from "./review-text.ts";
import type { WebhookQueue } from "./queue.ts";
import type { PullRequestEvent } from "./webhook.ts";

export type FeedbackEvent = Extract<PullRequestEvent, { action: "feedback" }>;
type Target = Pick<FeedbackEvent, "repoFullName" | "number" | "installationId">;
type Kind = "fixed" | "disputed" | "context";
export function replyKind(text: string): Kind {
  if (/^(?:false[- ]positive|faux[- ]positif|not a bug|ce n['’]est pas un bug)\b/i.test(text.trim()))
    return "disputed";
  if (/^(?:fixed|resolved|addressed|corrig[ée]|r[ée]solu)(?=$|[\s.,:!])/i.test(text.trim())) return "fixed";
  return "context";
}

type Comment = {
  id: string;
  body: string;
  author: { login: string; __typename: string } | null;
  viewerDidAuthor: boolean;
  lastEditedAt: string | null;
  editor: { login: string } | null;
};
type Root = {
  body: string;
  lastEditedAt: string | null;
  viewerDidAuthor: boolean;
  originalCommit: { oid: string } | null;
  up: { totalCount: number };
  down: { totalCount: number };
};
type Thread = {
  id: string;
  path: string;
  originalLine: number | null;
  isResolved: boolean;
  root: { nodes: Root[] };
  recent: { nodes: Comment[] };
};
type Page = {
  repository: {
    id: string;
    pullRequest: {
      headRefOid: string;
      baseRefOid: string;
      state: string;
      isDraft: boolean;
      reviewThreads: { nodes: Thread[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
    };
  };
};

const query = `query($owner:String!, $repo:String!, $number:Int!, $after:String) {
  repository(owner:$owner, name:$repo) { id pullRequest(number:$number) {
    headRefOid baseRefOid state isDraft
    reviewThreads(first:25, after:$after) {
      pageInfo { hasNextPage endCursor }
      nodes { id path originalLine isResolved
        root: comments(first:1) { nodes { viewerDidAuthor body lastEditedAt originalCommit { oid }
          up: reactions(content:THUMBS_UP) { totalCount }
          down: reactions(content:THUMBS_DOWN) { totalCount }
        } }
        recent: comments(last:10) { nodes {
          id viewerDidAuthor body author { login __typename } lastEditedAt editor { login }
        } }
      }
    }
  } }
}`;

function variables(target: Target) {
  const [owner, repo] = target.repoFullName.split("/");
  return { owner, repo, number: target.number };
}

export async function readDiscussions(api: Octokit, target: Target) {
  const threads: Thread[] = [];
  let after: string | null = null;
  const signal = AbortSignal.timeout(30_000);
  let revision: string | undefined;
  for (;;) {
    const data: Page = await api.graphql<Page>(query, { ...variables(target), after, request: { signal } });
    const repository: Page["repository"] = data.repository;
    const pr: Page["repository"]["pullRequest"] = repository.pullRequest;
    if (revision && revision !== pr.headRefOid) throw new Error("PR changed while reading review threads");
    revision = pr.headRefOid;
    threads.push(...pr.reviewThreads.nodes.filter((t) => t.root.nodes[0]?.viewerDidAuthor));
    const page = pr.reviewThreads.pageInfo;
    if (!page.hasNextPage)
      return {
        repository: repository.id,
        headSha: pr.headRefOid,
        baseSha: pr.baseRefOid,
        open: pr.state === "OPEN" && !pr.isDraft,
        closed: pr.state !== "OPEN",
        threads,
      };
    if (!page.endCursor || signal.aborted) throw new Error("Incomplete review thread list");
    after = page.endCursor;
  }
}

type Snapshot = Awaited<ReturnType<typeof readDiscussions>>;

function replyOf(thread: Thread) {
  if (thread.root.nodes[0]?.lastEditedAt) return;
  // A later objection by another participant supersedes a "fixed" claim.
  const reply = thread.recent.nodes.findLast((c) => !c.viewerDidAuthor && c.author?.__typename === "User");
  if (!reply?.author || !reply.body.trim() || (reply.lastEditedAt && reply.editor?.login !== reply.author.login))
    return;
  const key = createHash("sha256")
    .update(JSON.stringify([reply.id, reply.lastEditedAt, reply.body]))
    .digest("hex");
  return { key, login: reply.author.login, kind: replyKind(reply.body), text: reply.body.slice(0, 1500) };
}

export class DiscussionStore {
  constructor(private readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS discussions (
      thread TEXT PRIMARY KEY, repository TEXT NOT NULL, pr INTEGER NOT NULL, path TEXT NOT NULL,
      up INTEGER NOT NULL, down INTEGER NOT NULL, reply TEXT, checked_head TEXT, verdict TEXT,
      lesson TEXT, checked_at INTEGER, resolved INTEGER NOT NULL
    )`);
    if (!db.query("SELECT 1 FROM pragma_table_info('discussions') WHERE name='pending_base'").get()) {
      db.exec("ALTER TABLE discussions ADD COLUMN pending_base TEXT");
    }
  }

  sync(snapshot: Snapshot, number: number) {
    const update = this.db.query(`INSERT INTO discussions(thread,repository,pr,path,up,down,reply,resolved)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(thread) DO UPDATE SET up=excluded.up, down=excluded.down,
      resolved=excluded.resolved, reply=excluded.reply,
      pending_base=CASE WHEN reply IS excluded.reply AND excluded.resolved=0 THEN pending_base END,
      lesson=CASE WHEN reply IS excluded.reply THEN lesson END,
      checked_head=CASE WHEN reply IS excluded.reply THEN checked_head END,
      verdict=CASE WHEN reply IS excluded.reply THEN verdict END`);
    this.db.transaction(() => {
      const current = new Set(snapshot.threads.map((t) => t.id));
      for (const { thread } of this.db
        .query<{ thread: string }, [string, number]>("SELECT thread FROM discussions WHERE repository=? AND pr=?")
        .all(snapshot.repository, number)) {
        if (!current.has(thread)) this.db.run("DELETE FROM discussions WHERE thread=?", [thread]);
      }
      for (const t of snapshot.threads) {
        const root = t.root.nodes[0]!;
        update.run(
          t.id,
          snapshot.repository,
          number,
          t.path,
          root.up.totalCount,
          root.down.totalCount,
          replyOf(t)?.key ?? null,
          +t.isResolved,
        );
      }
    })();
  }

  remember(event: FeedbackEvent, finding: Finding, kind: Kind, verdict: Verdict, resolve: boolean) {
    // Share only the verifier's evidence, never the raw reply or a suppression rule.
    const lesson =
      verdict.evidence === "direct" && (verdict.verdict === "reject" || verdict.verdict === "confirm")
        ? JSON.stringify({
            kind,
            issue: finding.problem.slice(0, 300),
            verdict: verdict.verdict,
            evidence: verdict.reason.slice(0, 500),
          })
        : null;
    this.db.run(
      `UPDATE discussions SET lesson=?, checked_head=?, checked_at=?, verdict=?, pending_base=?
      WHERE thread=? AND reply=?`,
      [
        lesson,
        event.headSha,
        Date.now(),
        verdict.verdict,
        resolve ? event.baseSha : null,
        event.thread,
        event.reply,
      ],
    );
  }

  clearPending(thread: string, reply: string) {
    this.db.run("UPDATE discussions SET pending_base=NULL WHERE thread=? AND reply=?", [thread, reply]);
  }

  checked(thread: string) {
    return this.db
      .query<{ checked_head: string | null; verdict: string | null; pending_base: string | null }, [string]>(
        "SELECT checked_head, verdict, pending_base FROM discussions WHERE thread=?",
      )
      .get(thread);
  }

  memory(repository: string) {
    return this.db
      .query<{ file: string; lesson: string }, [string]>(
        `SELECT path AS file, lesson FROM discussions
      WHERE repository=? AND lesson IS NOT NULL ORDER BY checked_at DESC LIMIT 100`,
      )
      .all(repository);
  }
}

type Resolver = (thread: string, stillCurrent: () => Promise<boolean>) => Promise<boolean>;

export async function scanDiscussions(api: Octokit, target: Target, queue: WebhookQueue, resolve?: Resolver) {
  const snapshot = await readDiscussions(api, target);
  queue.discussions.sync(snapshot, target.number);
  if (!snapshot.open) return snapshot.closed;

  const writers = new Map<string, boolean>();
  for (const t of snapshot.threads) {
    const reply = replyOf(t);
    if (!reply || t.isResolved || !t.originalLine || !t.root.nodes[0]?.originalCommit) continue;
    const { repoFullName, number, installationId } = target;
    const { headSha, baseSha } = snapshot;
    const event: FeedbackEvent = {
      repoFullName,
      number,
      installationId,
      headSha,
      baseSha,
      action: "feedback",
      thread: t.id,
      reply: reply.key,
    };
    const previous = queue.discussions.checked(t.id);
    // Keep an eligible resolution durable while waiting for an installation
    // grant. Never spend another model session just to retry that mutation.
    if (previous?.pending_base === baseSha && previous.checked_head === headSha) {
      if (resolve && (await resolve(t.id, async () => !!(await eligibleReply(api, event))))) {
        queue.discussions.clearPending(t.id, reply.key);
      }
      continue;
    }
    // A reply is checked once. A promised fix may precede the actual push.
    if (
      previous?.checked_head &&
      !previous.pending_base &&
      (previous.checked_head === headSha || previous.verdict === "reject" || reply.kind !== "fixed")
    )
      continue;
    if (!writers.has(reply.login)) writers.set(reply.login, await canWrite(api, target, reply.login));
    if (!writers.get(reply.login)) continue;
    const key = createHash("sha256").update([t.id, reply.key, headSha, baseSha].join(":")).digest("hex");
    queue.enqueue(`discussion-${key}`, event, true);
  }
  return false;
}

async function canWrite(api: Octokit, target: Target, username: string) {
  const { owner, repo } = variables(target);
  const { data } = await api.repos.getCollaboratorPermissionLevel({
    owner,
    repo,
    username,
    request: { signal: AbortSignal.timeout(8000) },
  });
  return data.permission === "admin" || data.permission === "write";
}

async function eligibleReply(api: Octokit, event: FeedbackEvent) {
  const current = await readDiscussions(api, event);
  const thread = current.threads.find((t) => t.id === event.thread);
  if (
    !current.open ||
    current.headSha !== event.headSha ||
    current.baseSha !== event.baseSha ||
    !thread?.originalLine ||
    thread.isResolved
  )
    return;
  const root = thread.root.nodes[0]?.originalCommit?.oid;
  const reply = replyOf(thread);
  if (!root || !reply || reply.key !== event.reply) return;
  if (!(await canWrite(api, event, reply.login))) return;
  return { root, reply, body: thread.root.nodes[0]!.body, path: thread.path, line: thread.originalLine, repository: current.repository };
}

export async function prepareCheck(
  api: Octokit,
  event: FeedbackEvent,
  load: (sha: string) => Promise<ReviewReport | null>,
) {
  const thread = await eligibleReply(api, event);
  if (!thread) return;
  const report = await load(thread.root);
  const finding = report?.findings.find((f) => f.file === thread.path && f.line === thread.line);
  // A rerun may have replaced the saved report with a different finding at
  // the same location. Only verify the one actually posted on this thread.
  if (!finding || formatComment(finding).trim() !== thread.body.trim()) return;
  return { ...thread, finding };
}

export async function finishCheck(
  api: Octokit,
  event: FeedbackEvent,
  store: DiscussionStore,
  check: NonNullable<Awaited<ReturnType<typeof prepareCheck>>>,
  verdict: Verdict,
  assertActive: () => void,
) {
  // Re-read both the thread and the head after the model returns. A deleted,
  // edited, superseded or manually resolved reply must not cause a write.
  const latest = await eligibleReply(api, event);
  if (!latest || latest.root !== check.root || latest.body !== check.body || latest.repository !== check.repository) return "stale";
  assertActive();
  if (verdict.file !== check.path || verdict.line !== check.line) return "stale";
  const resolve =
    verdict.verdict === "reject" &&
    verdict.evidence === "direct" &&
    (check.reply.kind === "disputed" || (check.reply.kind === "fixed" && check.root !== event.headSha));
  store.remember(event, check.finding, check.reply.kind, verdict, resolve);
  return resolve ? "resolution_pending" : "checked";
}
