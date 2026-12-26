import type { Octokit } from "@octokit/rest";
import type { ReviewReport } from "../pipeline.ts";
import { REFUSALS, rateLimitHeaders } from "./pr.ts";
import { categorizeError, type QueuedJob, type WebhookQueue } from "./queue.ts";
import { reviewedInFull, riskOf, riskText } from "./review-text.ts";

export interface ReviewSummary {
  report?: ReviewReport;
  reviewId?: number;
}

/** All public text comes from fixed labels, counts and validated GitHub IDs. */
export function commandBody(job: QueuedJob, summary?: ReviewSummary): string {
  const { event, status, result } = job;
  const source = "commentId" in event ? event.commentId : undefined;
  const name = event.action === "deep" ? "NTReview · Deep review" : "NTReview";
  const text = (title: string, detail: string) =>
    `**${name} · ${title}**\n\n${detail}\n\n[Review request](#issuecomment-${source})`;
  switch (status) {
    case "pending": return job.attempts
      ? text("Retry scheduled", "A temporary error interrupted the review. I’ll try again automatically.")
      : text("Queued", "I’ll update this comment when the review starts and when it finishes.");
    case "running": return text("Reviewing", "I’m checking the latest changes on this pull request.");
    case "quota_wait": return text("Paused", "Waiting for the review budget to renew.");
    case "cancelled": return text("Cancelled", "The review was cancelled.");
    case "publishing": return text("Publication unconfirmed", "Check the pull request for a review before retrying.");
    case "dead": return text("Review failed", ["session_timeout", "review_deadline"].includes(job.lastError ?? "")
      ? "The review reached its time limit." : "NTReview could not finish this request. Check the job in the dashboard.");
  }
  if (result === "stale") return text("Outdated", "The pull request changed during the review. This result no longer applies.");
  if (result === "skipped") return text("Skipped", "No new review was needed or the request was no longer eligible.");
  const report = summary?.report;
  if (!report || report.status !== "ok") return text("Completed", "The review finished.");
  const count = report.findings.length;
  const revision = /^[0-9a-f]{40}$/.test(report.head) ? ` on \`${report.head.slice(0, 7)}\`` : "";
  const link = summary?.reviewId ? `\n\n[View review](#pullrequestreview-${summary.reviewId})` : "";
  return text(reviewedInFull(report) ? "Completed" : "Partial review",
    `**${count || "No"} confirmed issue${count === 1 ? "" : "s"}**${revision} · ${riskText(riskOf(report))}${link}`);
}

function retryAt(error: unknown): number {
  const { category } = categorizeError(error);
  if (category !== "http_429" && category !== "rate_limit") return 0;
  const headers = rateLimitHeaders(error);
  const delay = Number(headers["retry-after"]);
  const reset = Number(headers["x-ratelimit-reset"]) * 1000;
  const now = Date.now();
  if (Number.isSafeInteger(delay * 1000) && delay > 0) return now + delay * 1000;
  if (headers["x-ratelimit-remaining"] === "0" && Number.isSafeInteger(reset) && reset > now) return reset;
  return now + 60_000;
}

/** Serialize edits per request, independently of other reviews and webhook delivery. */
export class CommandFeedback {
  private readonly pending = new Map<number, Promise<void>>();
  private readonly delayed = new Map<number, ReturnType<typeof setTimeout>>();
  private closing = false;

  constructor(
    private readonly queue: WebhookQueue,
    private readonly allowed: (repo: string) => boolean,
    private readonly client: (installation: number, repo: string) => Promise<Octokit>,
    private readonly log: (message: string) => void,
  ) {}

  update(job: QueuedJob | null, summary?: ReviewSummary, allowRetry = true): Promise<void> {
    if (!job || !job.publish || !this.allowed(job.event.repoFullName) ||
      !("requester" in job.event) || !job.event.commentId) return Promise.resolve();
    const previous = this.pending.get(job.id) ?? Promise.resolve();
    const next = previous.then(() => this.send(job, summary, allowRetry))
      .catch(() => this.log(`command status unavailable for job ${job.id}`))
      .finally(() => { if (this.pending.get(job.id) === next) this.pending.delete(job.id); });
    this.pending.set(job.id, next);
    return next;
  }

  async drain(): Promise<void> {
    await Promise.all(this.pending.values());
  }

  async close() {
    this.closing = true;
    for (const timer of this.delayed.values()) clearTimeout(timer);
    this.delayed.clear();
    await this.drain();
  }

  private async send(job: QueuedJob, summary: ReviewSummary | undefined, allowRetry: boolean) {
    const { event } = job;
    if (!("requester" in event) || !event.commentId) return;
    const [owner, repo] = event.repoFullName.split("/");
    if (!owner || !repo) return;
    // Keep only the newest update during a rate limit. One delayed attempt
    // per transition, independent of the worker and its retry budget.
    clearTimeout(this.delayed.get(job.id));
    this.delayed.delete(job.id);
    const defer = (until: number) => {
      const ms = until - Date.now();
      if (this.closing || !allowRetry || ms <= 0 || ms > 2_147_483_647) return;
      const timer = setTimeout(() => {
        this.delayed.delete(job.id);
        void this.update(job, summary, false);
      }, ms);
      timer.unref();
      this.delayed.set(job.id, timer);
    };
    const { commentId: id, retryAt: until } = this.queue.feedback(job.id);
    if (until > Date.now()) return defer(until);
    if (id === 0 || (id === null && job.status === "cancelled")) return;
    const api = await this.client(event.installationId, repo);
    const target = () => ({ owner, repo, request: { signal: AbortSignal.timeout(5000) } });
    const body = commandBody(job, summary);
    if (id !== null) {
      await api.issues.updateComment({ ...target(), comment_id: id, body });
      return;
    }
    const { data } = await api.repos.getCollaboratorPermissionLevel({ ...target(), username: event.requester });
    if (data.permission !== "write" && data.permission !== "admin") return;
    const pr = await api.pulls.get({ ...target(), pull_number: event.number });
    if (pr.data.state !== "open" || pr.data.draft) return;
    await api.reactions.createForIssueComment({ ...target(), comment_id: event.commentId, content: "eyes" })
      .catch(() => this.log(`command reaction unavailable for job ${job.id}`));
    if (!this.queue.reserveFeedback(job.id)) return;
    let created;
    try {
      created = await api.issues.createComment({ ...target(), issue_number: event.number, body });
    } catch (error) {
      const { status } = categorizeError(error);
      if (status !== undefined && REFUSALS.has(status)) {
        const until = retryAt(error);
        this.queue.releaseFeedback(job.id, until);
        defer(until);
      }
      throw error;
    }
    this.queue.recordFeedback(job.id, created.data.id);
  }
}
