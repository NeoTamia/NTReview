// The real webhook job handler, end to end and offline: GitHub is a fetch stub,
// the clone URL is redirected to a temporary repository and "vibe-acp" is a
// local script placed first in PATH.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebhookQueue } from "../src/github/queue.ts";
import { readQueueView } from "../src/github/queue-view.ts";
import { createWebhookServer } from "../src/github/server.ts";
import { ReviewStore } from "../src/github/store.ts";
import type { ReviewReport } from "../src/pipeline.ts";
import { commit, git, makeRepo } from "./helpers.ts";

/**
 * Fake vibe-acp. Without the finding file, every review finds nothing. With
 * it, a review submits that finding and a verification confirms the one shown.
 */
const agent = (hang: string, finding = "/nonexistent") => `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const model = process.env.VIBE_ACTIVE_MODEL;
for await (const line of console) {
  const {id, method, params} = JSON.parse(line);
  if (id == null) continue;
  let result = {};
  if (method === "initialize") result = {protocolVersion:1, agentCapabilities:{}};
  if (method === "session/new") result = {sessionId:crypto.randomUUID(), configOptions:[{id:"model", name:"Model",
    type:"select", currentValue:model, options:[{value:model,name:model}]}]};
  if (method === "session/prompt") {
    if (existsSync(${JSON.stringify(hang)})) continue;
    const shown = params.prompt[0].text.match(/file: (".*?"), line: (\\d+), verdict/);
    const submission = shown
      ? {file: JSON.parse(shown[1]), line: Number(shown[2]), verdict: "confirm", reason: "seen", evidence: "direct"}
      : existsSync(${JSON.stringify(finding)}) ? JSON.parse(readFileSync(${JSON.stringify(finding)}, "utf8")) : null;
    writeFileSync("submissions.jsonl", JSON.stringify(submission) + "\\n");
    result = {stopReason:"end_turn", usage:{totalTokens:10}};
  }
  console.log(JSON.stringify({jsonrpc:"2.0", id, result}));
}`;

const { fetch: realFetch } = globalThis;
const { PATH } = process.env;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ntreview-worker-test-"));
});
afterEach(() => {
  globalThis.fetch = realFetch;
  process.env.PATH = PATH;
  rmSync(dir, { recursive: true, force: true });
});

/** Pending reply of the stubbed POST .../reviews, by call: status and body. */
type Reply = [number, Record<string, unknown>];

async function setup(publish: boolean, finding?: Record<string, unknown>) {
  const { dir: repo, base, head } = await makeRepo({}, { "a.ts": "a\n" });
  git(repo, "update-ref", "refs/heads/target", base);
  const cacheDir = join(dir, "cache");
  const mirror = join(cacheDir, "octo", "demo.git");
  mkdirSync(mirror, { recursive: true });
  git(repo, "init", "-q", "--bare", mirror);
  git(mirror, "config", `url.${repo}.insteadOf`, "https://github.com/octo/demo.git");
  const hang = join(dir, "hang");
  const findingPath = join(dir, "finding.json");
  if (finding) writeFileSync(findingPath, JSON.stringify(finding));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "vibe-acp"), agent(hang, findingPath), { mode: 0o700 });
  process.env.PATH = `${join(dir, "bin")}:${PATH}`;

  let current = head;
  const requests: string[] = [];
  const reviews: Record<string, unknown>[] = [];
  const feedback: string[] = [];
  const replies: Reply[] = [];
  /** Installation token of each GitHub call, by call. */
  const tokens: string[] = [];
  let minted = 0;
  /** Body of each installation token request. */
  const mints: Record<string, unknown>[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    requests.push(`${init?.method ?? "GET"} ${pathname}`);
    if (pathname === "/app/installations/7/access_tokens") {
      mints.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return Response.json({ token: `t${++minted}` }, { status: 201 });
    }
    // The app's identity, asked with its JWT: unknown here, so nothing is dismissed.
    if (pathname === "/app") return Response.json({ message: "unexpected" }, { status: 404 });
    tokens.push(`${init?.method ?? "GET"} ${new Headers(init?.headers).get("authorization")}`);
    if (pathname === "/repos/octo/demo/collaborators/alex/permission") return Response.json({ permission: "write" });
    if (pathname === "/repos/octo/demo/issues/comments/321/reactions") {
      return Response.json({ id: 17 }, { status: 201 });
    }
    if (pathname === "/repos/octo/demo/issues/1/comments" || pathname === "/repos/octo/demo/issues/comments/456") {
      feedback.push(JSON.parse(String(init?.body)).body);
      return Response.json({ id: 456 });
    }
    if (pathname === "/repos/octo/demo/pulls/1") {
      return Response.json({ state: "open", draft: false, head: { sha: current }, base: { sha: base, ref: "target" } });
    }
    if (pathname === "/repos/octo/demo/pulls/1/reviews" && init?.method === "POST") {
      reviews.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      const [status, body] = replies.shift() ?? [200, { id: reviews.length }];
      return Response.json(body, { status });
    }
    return Response.json({ message: "unexpected" }, { status: 404 });
  }) as typeof fetch;

  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const push = async (
    delivery: string,
    headSha: string,
    jobTimeoutMs?: number,
    publishRepos?: string[],
    command?: "rerun" | "deep",
  ) => {
    current = headSha;
    git(repo, "update-ref", "refs/pull/1/head", headSha);
    const queue = new WebhookQueue(join(cacheDir, "queue.db"));
    const target = { number: 1, repoFullName: "octo/demo", installationId: 7 };
    queue.enqueue(delivery, command
      ? { ...target, action: command, requester: "alex", commentId: 321, requestedAt: Date.now() }
      : { ...target, action: "synchronize", headSha, baseSha: base, draft: false }, publish);
    const finished = Promise.withResolvers<string>();
    const server = createWebhookServer({
      secret: "s", appId: "1", privateKeyPem: privateKey.export({ type: "pkcs1", format: "pem" }) as string,
      cacheDir, statePath: join(dir, "state.json"), publish, port: 0, host: "127.0.0.1", jobTimeoutMs,
      publishRepos: publishRepos && new Set(publishRepos),
    }, { queue, log: (text) => text.startsWith("job ") && finished.resolve(text) });
    server.listen(0, "127.0.0.1");
    const log = await finished.promise;
    const drained = new Promise((resolve) => server.once("drained", resolve));
    server.close();
    await drained;
    queue.close();
    const path = join(cacheDir, "reports", "octo", "demo", `1-${headSha}.json`);
    const job = readQueueView(join(cacheDir, "queue.db")).jobs[0]!;
    return { log, job, report: existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as ReviewReport) : null };
  };
  return { repo, head, hang, requests, reviews, replies, tokens, mints, push, cacheDir, feedback };
}

test("a dry-run job reuses the saved report, and the job deadline stops a stuck one", async () => {
  const { repo, head, hang, requests, push } = await setup(false);
  // Left by a process killed during a write: removed when the worker starts.
  const stale = join(dir, "state.json.77.0f8fad5b-d9cb-469f-a165-70867728950e.tmp");
  writeFileSync(stale, "{");

  const first = await push("d1", head);
  expect(existsSync(stale)).toBe(false);
  expect(first.log).toEndWith("dry-run");
  expect(first.report?.incremental).toBeUndefined();

  const second = await push("d2", await commit(repo, { "b.ts": "b\n" }));
  expect(second.log).toEndWith("dry-run");
  expect(second.report?.incremental).toMatchObject({ previousHead: head, mode: "incremental", reusedFiles: ["a.ts"] });

  writeFileSync(hang, "");
  const stuck = await push("d3", await commit(repo, { "c.ts": "c\n" }), 1_500);
  expect(stuck.log).toContain("dead (review_deadline)");
  expect(stuck.report).toMatchObject({ status: "error", errorCode: "review_deadline" });

  // A rerun that fails keeps the saved report of the head it repeats.
  const kept = await push("d4", second.report!.head, 1_500, undefined, "rerun");
  expect(kept.log).toContain("dead (review_deadline)");
  expect(kept.report).toMatchObject({ status: "ok", head: second.report!.head });
  rmSync(hang);

  // Dry-run: the only write is the installation token exchange.
  expect(new Set(requests)).toEqual(new Set([
    "POST /app/installations/7/access_tokens", "GET /repos/octo/demo/pulls/1", "GET /repos/octo/demo/collaborators/alex/permission",
  ]));
});

test("a publication refused by GitHub ends the job, an unknown outcome never does", async () => {
  const finding = {
    file: "a.ts", line: 1, problem: "Wrong letter", example: "a() returns a", suggestion: "Return b",
  };
  const { repo, head, reviews, replies, tokens, mints, push, requests } = await setup(true, finding);
  const state = new ReviewStore(join(dir, "state.json"));
  const unprocessable: Reply = [422, { message: "Unprocessable Entity", errors: ["Line could not be resolved"] }];

  // Inline comments refused, then the findings in the body refused too: nothing was posted.
  replies.push(unprocessable, unprocessable);
  const refused = await push("d1", head);
  expect(refused.log).toContain("dead (publication refused by GitHub, http_4xx)");
  // A publishing job asks GitHub who the app is, to dismiss only its own requests.
  expect(requests).toContain("GET /app");
  expect(refused.job).toMatchObject({ status: "dead", error: "publication_refused:http_4xx:422", canRetry: true });
  expect(reviews.map((r) => "comments" in r)).toEqual([true, false]);
  // A token lasts one hour: the calls after the review use a second one.
  expect(tokens).toEqual(["GET token t1", "GET token t2", "POST token t2", "POST token t2"]);
  // A publishing job must never receive the thread resolver's Contents:write.
  const publishing = { repositories: ["demo"], permissions: { contents: "read", metadata: "read", pull_requests: "write", checks: "write", issues: "write" } };
  expect(mints).toEqual([publishing, publishing]);
  expect(await state.pendingPublication("octo/demo", 1)).toBeUndefined();

  // The revision stays free: a new delivery publishes it, findings in the body.
  replies.push(unprocessable);
  const fallback = await push("d2", head);
  expect(fallback.log).toEndWith(": published:body");
  expect(fallback.job).toMatchObject({ status: "done", result: "published:body" });
  expect(reviews).toHaveLength(4);
  expect(reviews[3]!.body).toMatch(/#### \[`a\.ts:1`\]\(https:\/\/github\.com\/octo\/demo\/blob\/[0-9a-f]{40}\/a\.ts#L1\)\n\n\*\*Wrong letter\*\*/);
  expect((await state.get("octo/demo", 1))?.publishedLines).toEqual(["a.ts:1"]);

  // A 502 may come after the comments were posted: the job waits for a person.
  writeFileSync(join(dir, "finding.json"), JSON.stringify({ ...finding, file: "b.ts" }));
  replies.push([502, { message: "Bad Gateway" }]);
  const next = await commit(repo, { "b.ts": "b\n" });
  const uncertain = await push("d3", next);
  expect(uncertain.log).toContain("check publication manually (http_5xx)");
  expect(uncertain.job).toMatchObject({
    status: "publishing", error: "publishing_uncertain:http_5xx:502", publicationUncertain: true, canRetry: false,
  });
  expect(reviews).toHaveLength(5); // never sent twice
  expect(await state.pendingPublication("octo/demo", 1)).toEqual({ headSha: next, lines: ["a.ts:1", "b.ts:1"] });
});

test("a repository outside NTREVIEW_PUBLISH_REPOS is reviewed in dry-run", async () => {
  const finding = { file: "a.ts", line: 1, problem: "Wrong letter", example: "a() returns a", suggestion: "Return b" };
  const { head, push, reviews, mints } = await setup(true, finding);
  const dry = await push("d1", head, undefined, ["octo/other"]);
  // GitHub itself would refuse a write: both tokens are read-only and limited to the repository.
  const readOnly = { repositories: ["demo"], permissions: { contents: "read", metadata: "read", pull_requests: "read" } };
  expect(mints).toEqual([readOnly, readOnly]);
  expect(dry.job).toMatchObject({ status: "done", result: "dry-run" });
  expect(dry.report).toMatchObject({ status: "ok" });
  expect(dry.report!.findings).toHaveLength(1);
  expect(reviews).toHaveLength(0);
});

test("a session whose only finding has no added line completes with nothing found", async () => {
  // Job 109: the only finding of the session lies outside the added lines.
  const finding = { file: "a.ts", line: 5, problem: "Wrong letter", example: "a() returns a", suggestion: "Return b" };
  const { head, push, reviews } = await setup(true, finding);
  const done = await push("d1", head);
  expect(done.job).toMatchObject({ status: "done" });
  expect(done.report).toMatchObject({ status: "ok", findings: [] });
  expect(done.report!.review.invalid).toEqual([{
    error: "Not an added line of the diff: a.ts:5",
    finding: { file: "a.ts", line: 5, problem: "Wrong letter", suggestion: "Return b" },
  }]);
  // The first review says nothing was confirmed, with no inline comment.
  expect(reviews).toHaveLength(1);
  expect(reviews[0]!.comments).toBeUndefined();
  expect(String(reviews[0]!.body)).toStartWith("**No confirmed issue**");
});

test("a dead job keeps its category, a redacted detail and logs the same line", async () => {
  // A malformed finding: the session did not follow the protocol.
  const { head, push } = await setup(false, { file: "a.ts", line: 1 });
  const dead = await push("d1", head);
  expect(dead.log).toBe(
    "job 1: dead (invalid_submission) - ReviewFailedError [code=invalid_submission]: No valid finding submitted",
  );
  expect(dead.job).toMatchObject({
    status: "dead",
    error: "invalid_submission",
    errorDetail: { name: "ReviewFailedError", message: "No valid finding submitted", code: "invalid_submission" },
    canRetry: true,
  });
  expect(dead.report).toMatchObject({ status: "error", errorCode: "invalid_submission" });
});

test("a recovered command reacts, posts once and edits with the actual review link", async () => {
  const { head, push, requests, feedback } = await setup(true);
  const done = await push("cmd", head, undefined, undefined, "rerun");
  expect(done.job.status).toBe("done");
  expect(requests).toContain("POST /repos/octo/demo/issues/comments/321/reactions");
  expect(requests.filter(r => r === "POST /repos/octo/demo/issues/1/comments")).toHaveLength(1);
  expect(requests).toContain("PATCH /repos/octo/demo/issues/comments/456");
  expect(feedback).toHaveLength(2);
  expect(feedback[0]).toContain("Reviewing");
  expect(feedback[1]).toContain("No confirmed issues");
  expect(feedback[1]).toContain("Risk: 1/5");
  expect(feedback[1]).toContain("#pullrequestreview-1");
  expect(feedback[1]).toContain(head.slice(0, 7));
});

test("only the resolver requests Contents:write, scoped to one repository and revoked even if stale", async () => {
  const { resolveThread } = await import("../src/github/auth.ts");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const initial = globalThis.fetch;
  const calls: string[] = [];
  let grant = "read";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    calls.push(pathname);
    if (pathname === "/app/installations/7") {
      return Response.json({ permissions: { contents: grant, pull_requests:"write" } });
    }
    if (pathname === "/app/installations/7/access_tokens") {
      expect(JSON.parse(String(init?.body))).toEqual({
        repositories: ["demo"], permissions: { contents:"write",pull_requests:"write" }
      });
      return Response.json({token:"resolver-token"},{status:201});
    }
    expect(new Headers(init?.headers).get("authorization")).toBe("token resolver-token");
    if (pathname === "/installation/token" && init?.method==="DELETE") return new Response(null,{status:204});
    if (pathname === "/graphql") {
      expect(JSON.parse(String(init?.body)).variables).toEqual({thread:"T1"});
      return Response.json({data:{resolveReviewThread:{thread:{isResolved:true}}}});
    }
    throw new Error("unexpected request");
  }) as typeof fetch;
  try {
    const resolve = (current:boolean) => resolveThread("1",key,7,"demo","T1",async()=>current);
    expect(await resolve(true)).toBe(false);
    expect(calls).toEqual(["/app/installations/7"]);
    grant="write";
    expect(await resolve(false)).toBe(false);
    expect(calls.at(-1)).toBe("/installation/token");
    expect(calls).not.toContain("/graphql");
    expect(await resolve(true)).toBe(true);
    expect(calls.slice(-2)).toEqual(["/graphql","/installation/token"]);
  } finally {
    globalThis.fetch=initial;
  }
});
