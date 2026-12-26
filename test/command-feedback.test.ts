import { expect, test } from "bun:test";
import type { Octokit } from "@octokit/rest";
import { CommandFeedback, commandBody } from "../src/github/command-feedback.ts";
import { WebhookQueue } from "../src/github/queue.ts";

const command = {
  action: "rerun", requester: "alex", number: 7, repoFullName: "octo/demo", installationId: 4, commentId: 81,
} as const;

function setup(options: { permission?: string; enabled?: boolean; failPost?: boolean; failEyes?: boolean } = {}) {
  const queue = new WebhookQueue(":memory:");
  const calls: string[] = [];
  const api = {
    repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission: options.permission ?? "write" } }) },
    pulls: { get: async () => ({ data: { state: "open", draft: false } }) },
    reactions: { createForIssueComment: async (req: { comment_id: number; content: string }) => {
      calls.push(`${req.content} ${req.comment_id}`);
      if (options.failEyes) throw new Error("forbidden");
    } },
    issues: {
      createComment: async (req: { issue_number: number; body: string }) => {
        calls.push(`post ${req.issue_number} ${req.body}`);
        if (options.failPost) throw new Error("connection lost");
        return { data: { id: 82 } };
      },
      updateComment: async (req: { comment_id: number; body: string }) => {
        calls.push(`edit ${req.comment_id} ${req.body}`);
      },
    },
  };
  const make = () => new CommandFeedback(queue, () => options.enabled !== false,
    async () => api as unknown as Octokit, () => {});
  return { queue, calls, make };
}

test("receipt, start and cancellation stay ordered and a retried job edits the original comment", async () => {
  const { queue, calls, make } = setup();
  const feedback = make();
  queue.enqueue("d", command, true);
  void feedback.update(queue.job("d"));
  const job = queue.claimNext()!;
  void feedback.update(job);
  queue.cancel(job.id);
  void feedback.update(queue.job(job.id));
  await feedback.drain();
  expect(calls[0]).toBe("eyes 81");
  expect(calls[1]).toStartWith("post 7 **NTReview · Queued");
  expect(calls[2]).toStartWith("edit 82 **NTReview · Reviewing");
  expect(calls[3]).toStartWith("edit 82 **NTReview · Cancelled");
  queue.retry(job.id);
  await make().update(queue.claimNext());
  expect(calls[4]).toStartWith("edit 82 **NTReview · Reviewing");
  expect(calls).toHaveLength(5);
  queue.close();
});

test("no command feedback outside both publication gates or without write access", async () => {
  for (const options of [{ enabled: false }, { permission: "read" }, { permission: "write" }]) {
    const { queue, calls, make } = setup(options);
    queue.enqueue("d", command, options.permission !== "write");
    await make().update(queue.claimNext());
    expect(calls).toEqual([]);
    queue.close();
  }
});

test("a failed reaction does not block the comment, and a lost POST is never repeated", async () => {
  const { queue, calls, make } = setup({ failEyes: true, failPost: true });
  queue.enqueue("d", command, true);
  await make().update(queue.job("d"));
  await make().update(queue.claimNext());
  expect(calls).toHaveLength(2);
  expect(calls[1]).toStartWith("post 7 ");
  expect(queue.status(1)).toBe("running");
  queue.close();
});

test("public progress reports stale and timeout outcomes without quoting errors", () => {
  const { queue } = setup();
  queue.enqueue("d", command, true);
  const job = queue.claimNext()!;
  expect(commandBody({ ...job, status: "done", result: "stale" })).toContain("Outdated");
  expect(commandBody({ ...job, status: "dead", lastError: "session_timeout" })).toContain("time limit");
  expect(commandBody({ ...job, status: "dead", lastError: "private" })).not.toContain("private");
  expect(commandBody({ ...job, status: "quota_wait" })).toContain("Paused");
  expect(commandBody({ ...job, status: "publishing" })).toContain("unconfirmed");
  queue.close();
});
