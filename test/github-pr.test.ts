import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Octokit } from "@octokit/rest";
import MarkdownIt from "markdown-it";
import { reviewPullRequest, type GitHubReviewDeps } from "../src/github/pr.ts";
import { MAX_BODY_LENGTH, reviewBody } from "../src/github/review-text.ts";
import { commit, FakeProvider, git, makeRepo, LIMITS_BASE, LIMITS_HEAD, VALID_FINDING } from "./helpers.ts";
import { PublicationRefusedError, WebhookQueue } from "../src/github/queue.ts";
import { loadSavedReport, reviewFailure } from "../src/github/server.ts";
import { ReviewStore } from "../src/github/store.ts";
import { runReview, type ReviewReport, type RunReviewOptions } from "../src/pipeline.ts";

const HEAD = "1111111111111111111111111111111111111111";
const BASE = "2222222222222222222222222222222222222222";
const OTHER = "3333333333333333333333333333333333333333";
const REF = { owner: "octo", repo: "demo", number: 42, headSha: HEAD, baseSha: BASE };

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

function cannedReport(overrides: Partial<ReviewReport> = {}): ReviewReport {
  return {
    status: "ok",
    repo: "/mirror",
    base: BASE,
    head: HEAD,
    model: "m",
    verifyModel: "v",
    diff: { files: ["src/limits.ts"], addedLines: 1, truncated: false, chars: 100 },
    snapshot: { files: 2, bytes: 100, skipped: [] },
    compatibilityRisks: [],
    review: {
      routing: { deep: false, changedLines: 2, secondPass: null },
      passes: [{ model: "m", inspections: 1, submissions: 0 }],
      tests: [],
      candidates: [],
      invalid: [],
      inspections: [],
      droppedByCap: 0,
    },
    verification: { verdicts: [], attempted: 1, confirmed: 1, rejected: 0, errors: [] },
    findings: [
      {
        file: "src/limits.ts",
        line: 2,
        problem: "Rejects the last seat",
        example: "canInvite(4, 5)",
        suggestion: "restore <=",
        verification: "reproduced",
      },
    ],
    ...overrides,
  };
}

interface Harness {
  dismissed: Record<string, unknown>[];
  deps: GitHubReviewDeps;
  comments: Record<string, unknown>[];
  reviewCalls: RunReviewOptions[];
  store: ReviewStore;
}

async function harness(
  overrides: {
    publish?: boolean;
    prData?: Record<string, unknown>;
    report?: ReviewReport;
    hasObject?: (sha: string) => boolean;
    commentError?: Error;
    permission?: string;
    /** Reviews already on the pull request, for the dismissal of change requests. */
    reviews?: { id: number; state: string; user: { login: string } }[];
  } = {},
): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "ntreview-gh-"));
  dirs.push(dir);
  const store = new ReviewStore(join(dir, "state.json"));
  const comments: Record<string, unknown>[] = [];
  const reviewCalls: RunReviewOptions[] = [];
  const prData = overrides.prData ?? {
    head: { sha: HEAD },
    base: { sha: BASE, ref: "main", repo: { clone_url: "https://example.com/octo/demo.git" } },
    draft: false,
  };
  const dismissed: Record<string, unknown>[] = [];
  // Reviews on the pull request: seeded, then kept as GitHub would.
  const onGitHub = [...(overrides.reviews ?? [])];
  const octokit = {
    paginate: async (method: (params: unknown) => Promise<{ data: unknown[] }>, params: unknown) =>
      (await method(params)).data,
    repos: {
      getCollaboratorPermissionLevel: async (target: unknown) => {
        expect(target).toEqual({ owner: "octo", repo: "demo", username: "alex" });
        return { data: { permission: overrides.permission ?? "none" } };
      },
    },
    pulls: {
      get: async () => ({ data: prData }),
      listReviews: async () => ({ data: onGitHub.map((r) => ({ ...r })) }),
      dismissReview: async (params: Record<string, unknown>) => {
        dismissed.push(params);
        const review = onGitHub.find((r) => r.id === params.review_id);
        if (review) review.state = "DISMISSED";
        return { data: {} };
      },
      createReview: async (params: Record<string, unknown>) => {
        if (overrides.commentError) throw overrides.commentError;
        comments.push(params);
        const state = params.event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : params.event === "APPROVE" ? "APPROVED" : "COMMENTED";
        onGitHub.push({ id: 100 + onGitHub.length, state, user: { login: "ntreview[bot]" } });
        return { data: {} };
      },
    },
  } as unknown as Octokit;
  const deps: GitHubReviewDeps = {
    octokit,
    store,
    cacheDir: dir,
    publish: overrides.publish ?? false,
    runReview: async (options) => {
      reviewCalls.push(options);
      return overrides.report ?? cannedReport();
    },
    ensureMirror: async () => "/mirror",
    fetchRefs: async () => {},
    mergeBase: async () => BASE,
    hasObject: async (_mirror, sha) => (overrides.hasObject ? overrides.hasObject(sha) : true),
  };
  return { deps, comments, reviewCalls, store, dismissed };
}

describe("reviewPullRequest", () => {
  test("dry-run reviews, records the SHA and publishes nothing", async () => {
    const { deps, comments, reviewCalls, store } = await harness({ publish: false });
    const result = await reviewPullRequest(deps, REF);
    expect(result.status).toBe("dry-run");
    expect(comments).toHaveLength(0);
    expect(reviewCalls).toHaveLength(1);
    expect(reviewCalls[0]).toMatchObject({ repo: "/mirror", base: BASE, head: HEAD });
    expect((await store.get("octo/demo", 42))?.headSha).toBe(HEAD);
  });

  test("publish posts one inline comment per confirmed finding on the right side", async () => {
    const { deps, comments } = await harness({ publish: true });
    const result = await reviewPullRequest(deps, REF);
    expect(result.status).toBe("published");
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({
      owner: "octo",
      repo: "demo",
      pull_number: 42,
      event: "REQUEST_CHANGES",
      comments: [
        {
          path: "src/limits.ts",
          line: 2,
          side: "RIGHT",
          body: expect.stringContaining("Rejects the last seat"),
        },
      ],
      commit_id: HEAD,
    });
    expect(result.comments).toEqual(["src/limits.ts:2"]);
  });

  test("the calls after the review use a client with a fresh token", async () => {
    const { deps, comments } = await harness({ publish: true });
    const calls: string[] = [];
    const stale = deps.octokit;
    deps.octokit = {
      ...stale,
      pulls: {
        get: async (target: unknown) => {
          calls.push("old get");
          return stale.pulls.get(target as never);
        },
        createReview: async () => {
          throw new Error("old token used");
        },
      },
    } as unknown as Octokit;
    deps.runReview = async () => {
      calls.push("review");
      return cannedReport();
    };
    deps.refreshOctokit = async () => {
      calls.push("refresh");
      return {
        pulls: {
          get: async (target: unknown) => {
            calls.push("new get");
            return stale.pulls.get(target as never);
          },
          createReview: async (params: Record<string, unknown>) => {
            calls.push("new createReview");
            return stale.pulls.createReview(params as never);
          },
        },
      } as unknown as Octokit;
    };
    expect((await reviewPullRequest(deps, REF)).status).toBe("published");
    expect(calls).toEqual(["old get", "review", "refresh", "new get", "new createReview"]);
    expect(comments).toHaveLength(1);
  });

  test("a failed publication remains retryable", async () => {
    const { deps, comments } = await harness({
      publish: true,
      commentError: new Error("validation failed"),
    });
    const result = await reviewPullRequest(deps, REF);
    expect(result.status).toBe("error");
    expect(comments).toHaveLength(0);
    expect(result.reason).toContain("validation failed");
    expect(await deps.store.get("octo/demo", 42)).toBeUndefined();
  });

  test("dedup skips a head SHA that was already reviewed", async () => {
    const { deps, reviewCalls, store } = await harness();
    await store.set("octo/demo", 42, HEAD, BASE, false);
    const result = await reviewPullRequest(deps, REF);
    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("already reviewed");
    expect(reviewCalls).toHaveLength(0);
  });

  test("a stale head SHA aborts before any review", async () => {
    const { deps, reviewCalls } = await harness({
      prData: {
        head: { sha: OTHER },
        base: { sha: BASE, ref: "main", repo: { clone_url: "https://example.com/x.git" } },
        draft: false,
      },
    });
    const result = await reviewPullRequest(deps, REF);
    expect(result.status).toBe("stale");
    expect(reviewCalls).toHaveLength(0);
  });

  test("draft pull requests are skipped", async () => {
    const { deps, reviewCalls } = await harness({
      prData: {
        head: { sha: HEAD },
        base: { sha: BASE, ref: "main", repo: { clone_url: "https://example.com/x.git" } },
        draft: true,
      },
    });
    const result = await reviewPullRequest(deps, REF);
    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("draft");
    expect(reviewCalls).toHaveLength(0);
  });

  test("a review error does not mark the SHA as reviewed", async () => {
    const { deps, store } = await harness({
      report: cannedReport({ status: "error", error: "boom", findings: [] }),
    });
    const result = await reviewPullRequest(deps, REF);
    expect(result.status).toBe("error");
    expect(result.reason).toBe("boom");
    expect(await store.get("octo/demo", 42)).toBeUndefined();
  });

  test("a missing head object in the mirror is an error", async () => {
    const { deps, reviewCalls } = await harness({ hasObject: (sha) => sha !== HEAD });
    const result = await reviewPullRequest(deps, REF);
    expect(result.status).toBe("error");
    expect(result.reason).toContain("head object");
    expect(reviewCalls).toHaveLength(0);
  });

  test("the first review with no confirmed finding says so, a later push without one says nothing", async () => {
    const empty = cannedReport({
      findings: [],
      verification: { verdicts: [], attempted: 1, confirmed: 0, rejected: 1, errors: [] },
    });
    const { deps, comments, store } = await harness({ publish: true, report: empty });
    const result = await reviewPullRequest(deps, REF);
    expect(result).toMatchObject({ status: "published", reason: "no new confirmed finding", comments: [] });
    expect(comments).toHaveLength(1);
    expect(comments[0]!.comments).toBeUndefined();
    expect(String(comments[0]!.body)).toStartWith("**No confirmed issue**");
    // The SHA is recorded: the review happened.
    expect((await store.get("octo/demo", 42))?.headSha).toBe(HEAD);

    // A later push with no new finding: silence, every push would repeat it.
    await store.set("octo/demo", 42, "c".repeat(40), BASE, true, false, []);
    expect((await reviewPullRequest(deps, REF)).status).toBe("ok");
    expect(comments).toHaveLength(1);
  });

  test("the published review names the files no model read", async () => {
    const { deps, comments } = await harness({
      publish: true,
      report: cannedReport({
        diff: {
          files: ["src/limits.ts", "bun.lock", "src/other.ts"],
          addedLines: 3, truncated: false, chars: 100, omitted: ["bun.lock"], deferred: ["src/other.ts"],
        },
      }),
    });
    expect((await reviewPullRequest(deps, REF)).status).toBe("published");
    expect(comments).toHaveLength(1);
    const body = comments[0]!.body as string;
    expect(body).toStartWith("**1 confirmed issue** · Risk: 4/5 High (1 without severity, partial review)\n\n- [`src/limits.ts:2`](");
    expect(body).toContain("Rejects the last seat\n\n**Not reviewed.**");
    expect(body).toContain("- 1 lock file(s) left out of an oversized diff: `bun.lock`");
    expect(body).toContain("- 1 file(s) deferred, every verification slot was already taken: `src/other.ts`");
  });

  test("deferred files are reported even without a new finding", async () => {
    const { deps, comments, store } = await harness({
      publish: true,
      report: cannedReport({
        findings: [],
        diff: { files: ["src/limits.ts", "src/other.ts"], addedLines: 2, truncated: false, chars: 100, deferred: ["src/other.ts"] },
      }),
    });
    const marked: string[] = [];
    deps.beforePublish = (head) => marked.push(head);
    const result = await reviewPullRequest(deps, REF);
    expect(result).toMatchObject({ status: "published", comments: [] });
    expect(marked).toEqual([HEAD]); // the same crash protection as any publication
    expect(comments).toHaveLength(1);
    expect(comments[0]).not.toHaveProperty("comments");
    expect(comments[0]!.body).toStartWith("**No confirmed issue** · Risk: Unknown (partial review)\n\n**Not reviewed.**");
    expect((await store.get("octo/demo", 42))?.publishedLines).toEqual([]);
  });

  describe("refused publications", () => {
    const refusal = (status: number, headers: Record<string, string> = {}) =>
      Object.assign(new Error(`HTTP ${status}`), { status, response: { headers: { ...headers, "x-secret": "no" } } });
    /** createReview that throws the given errors in turn, then succeeds. */
    function failing(deps: GitHubReviewDeps, errors: Error[]) {
      const calls: Record<string, unknown>[] = [];
      deps.octokit.pulls.createReview = (async (params: Record<string, unknown>) => {
        calls.push(params);
        const error = errors.shift();
        if (error) throw error;
        return { data: {} };
      }) as never;
      return calls;
    }

    test("a 422 on the inline comments sends the findings once more in the body", async () => {
      const { deps, store } = await harness({ publish: true });
      const calls = failing(deps, [refusal(422)]);
      const result = await reviewPullRequest(deps, REF);
      expect(result).toMatchObject({ status: "published", inline: false, comments: ["src/limits.ts:2"] });
      expect(calls).toHaveLength(2);
      expect(calls[0]).toHaveProperty("comments");
      expect(calls[1]).not.toHaveProperty("comments");
      expect(calls[1]).toMatchObject({ commit_id: HEAD, event: "REQUEST_CHANGES" });
      const body = calls[1]!.body as string;
      expect(body).toContain("GitHub refused the inline comments (HTTP 422)");
      expect(body).toContain(`#### [\`src/limits.ts:2\`](https://github.com/octo/demo/blob/${HEAD}/src/limits.ts#L2)\n\n` +
        "**Rejects the last seat**");
      // The lines count as posted: a later push does not comment them inline.
      expect((await store.get("octo/demo", 42))?.publishedLines).toEqual(["src/limits.ts:2"]);
      expect(await store.pendingPublication("octo/demo", 42)).toBeUndefined();
    });

    test("a second refusal ends the publication, with the lines freed", async () => {
      const { deps, store } = await harness({ publish: true });
      const calls = failing(deps, [refusal(422), refusal(422)]);
      const result = await reviewPullRequest(deps, REF);
      expect(result).toMatchObject({ status: "error", publication: { refused: true, status: 422, headers: {} } });
      expect(calls).toHaveLength(2); // never a third call
      expect(await store.pendingPublication("octo/demo", 42)).toBeUndefined();
      expect(await store.get("octo/demo", 42)).toBeUndefined();
    });

    test("other refusals and unknown outcomes are not sent again", async () => {
      for (const [error, refused] of [
        [refusal(403, { "retry-after": "60" }), true],
        [refusal(404), true],
        [refusal(400), true],
        [refusal(429, { "retry-after": "60" }), true],
        // A proxy timeout or a conflict does not prove that nothing was posted.
        [refusal(408), false],
        [refusal(409), false],
        [refusal(410), false],
        [refusal(502), false],
        [new Error("socket hang up"), false],
      ] as const) {
        const { deps, store } = await harness({ publish: true });
        const calls = failing(deps, [error]);
        const result = await reviewPullRequest(deps, REF);
        expect(calls).toHaveLength(1);
        expect(result.status).toBe("error");
        expect(result.publication?.refused).toBe(refused);
        const limited = "status" in error && (error.status === 403 || error.status === 429);
        expect(result.publication?.headers).toEqual(limited ? { "retry-after": "60" } : {});
        expect(await store.pendingPublication("octo/demo", 42)).toEqual(
          refused ? undefined : { headSha: HEAD, lines: ["src/limits.ts:2"] },
        );
      }
    });

    test("an unknown outcome of the resend after a 422 keeps the job in publishing", async () => {
      for (const second of [refusal(502), new Error("socket hang up")]) {
        const { deps, store } = await harness({ publish: true });
        const calls = failing(deps, [refusal(422), second]);
        const result = await reviewPullRequest(deps, REF);
        expect(calls).toHaveLength(2);
        expect(result).toMatchObject({ status: "error", publication: { refused: false } });
        expect(await store.pendingPublication("octo/demo", 42)).toEqual({ headSha: HEAD, lines: ["src/limits.ts:2"] });
        const queue = new WebhookQueue(":memory:");
        queue.enqueue("d", { action: "opened", number: 42, repoFullName: "octo/demo", installationId: 1,
          headSha: HEAD, baseSha: BASE, draft: false }, true);
        const job = queue.claimNext()!;
        queue.markPublishing(job.id, "key");
        expect(queue.fail(job.id, reviewFailure(result))).toMatchObject({ retry: false, dead: false });
        expect(queue.status(job.id)).toBe("publishing");
        queue.close();
      }
    });

    test("a rate-limited refusal reaches the queue as retryable, with GitHub's delay", async () => {
      const { deps } = await harness({ publish: true });
      failing(deps, [refusal(429, { "retry-after": "30" })]);
      const result = await reviewPullRequest(deps, REF);
      const error = reviewFailure(result);
      expect(error).toBeInstanceOf(PublicationRefusedError);
      const queue = new WebhookQueue(":memory:");
      queue.enqueue("d", { action: "opened", number: 42, repoFullName: "octo/demo", installationId: 1,
        headSha: HEAD, baseSha: BASE, draft: false }, true);
      const job = queue.claimNext()!;
      queue.markPublishing(job.id, "key");
      const before = Date.now();
      expect(queue.fail(job.id, error)).toEqual({ retry: true, dead: false, category: "http_429", refused: true, detail: expect.any(Object) });
      expect(queue.status(job.id)).toBe("pending");
      expect(queue.claimNext()).toBeNull(); // not before the delay
      const row = (queue as unknown as { db: { query: (q: string) => { get: () => unknown } } }).db
        .query("SELECT next_attempt_at, last_error, publication_key FROM jobs").get() as Record<string, unknown>;
      expect(row.next_attempt_at as number).toBeGreaterThanOrEqual(before + 30_000);
      expect(row).toMatchObject({ last_error: "publication_refused:http_429:429", publication_key: null });
      queue.close();
    });

    test("a refused notice without inline comment is not sent again", async () => {
      const { deps } = await harness({
        publish: true,
        report: cannedReport({
          findings: [],
          diff: { files: ["src/other.ts"], addedLines: 1, truncated: false, chars: 10, deferred: ["src/other.ts"] },
        }),
      });
      const calls = failing(deps, [refusal(422)]);
      expect((await reviewPullRequest(deps, REF)).publication).toMatchObject({ refused: true, status: 422 });
      expect(calls).toHaveLength(1);
    });

    /** `count` findings at their hard bound of 1,500 characters a field, on lines 2, 3... */
    function many(count: number, problem = (line: number) => `${line} ` + "x".repeat(1_490)) {
      return Array.from({ length: count }, (_, i) => ({
        file: "src/limits.ts", line: i + 2, problem: problem(i + 2),
        example: "e".repeat(1_500), suggestion: "s".repeat(1_500), fix_code: "c".repeat(1_500),
        verification: "v".repeat(1_500),
      }));
    }

    test("the findings written in the body fit GitHub's limit and keep the unreviewed files", () => {
      const report = cannedReport({ diff: { ...cannedReport().diff, omitted: ["bun.lock"] } });
      const body = reviewBody(report, many(40), { inline: false });
      expect(body.length).toBeLessThanOrEqual(MAX_BODY_LENGTH);
      expect(body).toContain("They are cut to fit GitHub's limit");
      expect(body).toContain("- 1 lock file(s) left out of an oversized diff: `bun.lock`");
      expect(body).toContain("- and 30 more\n");
    });

    test("model text in the body cannot hide the unreviewed files", () => {
      const hostile = {
        ...cannedReport().findings[0]!, problem: "<!-- start", example: "```ts\nunclosed", suggestion: "<details>",
      };
      const report = cannedReport({ diff: { ...cannedReport().diff, omitted: ["bun.lock"] } });
      const body = reviewBody(report, [hostile], { inline: false, repository: { owner: "octo", repo: "demo" } });
      // The titles listed before it are inert: the list item renders as text.
      const list = "1 lock file(s) left out of an oversized diff: ";
      const rendered = new MarkdownIt({ html: true }).render(body);
      expect(rendered).toContain(`<li>${list}<code>bun.lock</code></li>`);
      expect(rendered).not.toContain("<!--");
      // The model text of the findings themselves still comes after it.
      for (const marker of ["```ts", "\\<details>", "GitHub refused the inline comments"]) {
        expect(body.indexOf(marker)).toBeGreaterThan(body.indexOf(list));
      }
    });

    test("a cut never splits a character, so GitHub never gets invalid UTF-8", () => {
      const emoji = "\u{1f600}";
      const report = cannedReport();
      // One of the two shifts puts the cut in the middle of an emoji.
      for (const shift of [0, 1]) {
        const findings = many(40, () => "x".repeat(shift) + emoji.repeat(700));
        const body = reviewBody(report, findings.map((f) => ({ ...f, verification: f.problem })), { inline: false });
        expect(body.length).toBeLessThanOrEqual(MAX_BODY_LENGTH);
        expect(body.isWellFormed()).toBe(true);
        expect(body).toContain("They are cut to fit GitHub's limit");
      }
      // Lone surrogates written by a model are replaced too.
      expect(reviewBody(report, [{ ...cannedReport().findings[0]!, problem: "a\ud800b" }], { inline: false }))
        .toContain("a\ufffdb");
    });
  });

  test("omitted lock files are listed by the first review, and alone do not post a later one", async () => {
    const { deps, comments, store } = await harness({
      publish: true,
      report: cannedReport({
        findings: [],
        diff: { files: ["bun.lock"], addedLines: 1, truncated: false, chars: 100, omitted: ["bun.lock"] },
      }),
    });
    expect((await reviewPullRequest(deps, REF)).status).toBe("published");
    expect(String(comments[0]!.body)).toContain("`bun.lock`");
    await store.set("octo/demo", 42, "c".repeat(40), BASE, true, false, []);
    expect((await reviewPullRequest(deps, REF)).status).toBe("ok");
    expect(comments).toHaveLength(1);
  });
});

describe("requested changes", () => {
  const mine = (id: number, state: string) => ({ id, state, user: { login: "ntreview[bot]" } });

  test("changes are requested while confirmed findings remain, a review without one comments", async () => {
    const { deps, comments } = await harness({ publish: true });
    deps.appLogin = "ntreview[bot]";
    expect((await reviewPullRequest(deps, REF)).status).toBe("published");
    expect(comments[0]).toMatchObject({ event: "REQUEST_CHANGES" });
    // Only comments when the operator turned it off.
    const off = await harness({ publish: true });
    off.deps.requestChanges = false;
    await reviewPullRequest(off.deps, REF);
    expect(off.comments[0]).toMatchObject({ event: "COMMENT" });
    // No confirmed finding at a head reviewed in full: an approval, unless turned off.
    const clean = await harness({ publish: true, report: cannedReport({ findings: [] }) });
    await reviewPullRequest(clean.deps, REF);
    expect(clean.comments[0]).toMatchObject({ event: "APPROVE" });
    const noApproval = await harness({ publish: true, report: cannedReport({ findings: [] }) });
    noApproval.deps.approve = false;
    await reviewPullRequest(noApproval.deps, REF);
    expect(noApproval.comments[0]).toMatchObject({ event: "COMMENT" });
    // A partial review never approves.
    const partial = await harness({
      publish: true,
      report: cannedReport({ findings: [], diff: { ...cannedReport().diff, deferred: ["src/other.ts"] } }),
    });
    await reviewPullRequest(partial.deps, REF);
    expect(partial.comments[0]).toMatchObject({ event: "COMMENT" });
  });

  test("once no confirmed finding remains, every change request of the app is dismissed", async () => {
    const reviews = [
      mine(1, "CHANGES_REQUESTED"), mine(2, "COMMENTED"), mine(3, "CHANGES_REQUESTED"), mine(4, "DISMISSED"),
      { id: 5, state: "CHANGES_REQUESTED", user: { login: "alex" } },
    ];
    const { deps, dismissed } = await harness({ publish: true, report: cannedReport({ findings: [] }), reviews });
    deps.appLogin = "ntreview[bot]";
    expect((await reviewPullRequest(deps, REF)).status).toBe("published");
    expect(dismissed).toEqual([1, 3].map((review_id) => ({
      owner: "octo", repo: "demo", pull_number: 42, review_id, message: `No confirmed issue remains at ${HEAD}.`,
    })));
  });

  test("nothing is dismissed while a finding remains, in dry-run, or when listing fails", async () => {
    const reviews = [mine(1, "CHANGES_REQUESTED")];
    const remains = await harness({ publish: true, reviews });
    remains.deps.appLogin = "ntreview[bot]";
    await reviewPullRequest(remains.deps, REF);
    expect(remains.dismissed).toEqual([]);

    const dry = await harness({ report: cannedReport({ findings: [] }), reviews });
    dry.deps.appLogin = "ntreview[bot]";
    expect((await reviewPullRequest(dry.deps, REF)).status).toBe("dry-run");
    expect(dry.dismissed).toEqual([]);

    const failing = await harness({ publish: true, report: cannedReport({ findings: [] }), reviews });
    failing.deps.appLogin = "ntreview[bot]";
    (failing.deps.octokit.pulls as unknown as Record<string, unknown>).listReviews = async () => {
      throw new Error("bad gateway");
    };
    expect((await reviewPullRequest(failing.deps, REF)).status).toBe("published");
    expect(failing.dismissed).toEqual([]);
  });
});

describe("requested changes over successive heads", () => {
  /** A review of `head`, as a push to it would start. */
  async function at(h: Harness, prData: { head: { sha: string } }, head: string) {
    prData.head.sha = head;
    return reviewPullRequest(h.deps, { ...REF, headSha: head });
  }
  const prData = () => ({
    head: { sha: HEAD },
    base: { sha: BASE, ref: "main", repo: { clone_url: "https://example.com/octo/demo.git" } },
    draft: false,
  });
  const full = (report: ReviewReport) => {
    report.review.passes = [{ model: "m", inspections: 1, submissions: 1 }];
    return report;
  };

  test("a finding confirmed again after a dismissal asks for changes again", async () => {
    // Reported by review: head B left the finding unverified, head C confirmed it on its posted line.
    const report = full(cannedReport());
    const finding = report.findings[0]!;
    const data = prData();
    const h = await harness({ publish: true, report, prData: data });
    h.deps.appLogin = "ntreview[bot]";
    expect((await at(h, data, HEAD)).status).toBe("published");
    expect(h.comments[0]).toMatchObject({ event: "REQUEST_CHANGES" });

    // Head B, read in full, confirms nothing: a short review approves, the request is dismissed.
    report.findings = [];
    expect((await at(h, data, "b".repeat(40))).status).toBe("published");
    expect(h.comments[1]).toMatchObject({ event: "APPROVE" });
    expect(h.comments[1]).not.toHaveProperty("comments");
    expect(h.dismissed).toHaveLength(1);
    // While that approval holds, another clean head posts nothing.
    expect((await at(h, data, "e".repeat(40))).status).toBe("ok");
    expect(h.comments).toHaveLength(2);

    // Head C confirms the finding again on its posted line: no inline comment, changes asked again.
    report.findings = [finding];
    expect(await at(h, data, "c".repeat(40))).toMatchObject({ status: "published", comments: [] });
    expect(h.comments[2]).toMatchObject({ event: "REQUEST_CHANGES" });
    expect(h.comments[2]).not.toHaveProperty("comments");
    // While that request holds, a head with the same finding posts nothing.
    expect((await at(h, data, "d".repeat(40))).status).toBe("ok");
    expect(h.comments).toHaveLength(3);
  });

  test("a head not read or settled in full dismisses nothing and says the risk is unknown", async () => {
    const report = full(cannedReport());
    const data = prData();
    const h = await harness({ publish: true, report, prData: data });
    h.deps.appLogin = "ntreview[bot]";
    await at(h, data, HEAD);
    for (const [index, partial] of [
      (r: ReviewReport) => { r.diff.deferred = ["src/other.ts"]; },
      (r: ReviewReport) => { r.review.droppedByCap = 2; },
      (r: ReviewReport) => { r.review.routing.secondPassSkipped = "plan:deep_cutoff"; },
      (r: ReviewReport) => { r.verification.verdicts = [{ file: "a", line: 1, verdict: "unverified", reason: "r" }]; },
      (r: ReviewReport) => { r.review.passes = []; },
      // Reported by review: a submission set aside as invalid was never verified.
      (r: ReviewReport) => { r.review.invalid = [{ error: "Not an added line of the diff: a.ts:9" }]; },
    ].entries()) {
      const next = full(cannedReport({ findings: [] }));
      partial(next);
      h.deps.runReview = async () => next;
      // Reported by review: each case reviews a head of its own.
      expect((await at(h, data, String(index).repeat(40))).status).not.toBe("skipped");
      expect(h.dismissed).toEqual([]);
    }
  });

  test("the app's own pull request gets comments, never a request for changes", async () => {
    // Reported by review: the refused request made every later push post a comment again.
    const data = { ...prData(), user: { login: "ntreview[bot]" } };
    const h = await harness({ publish: true, prData: data });
    h.deps.appLogin = "ntreview[bot]";
    expect((await at(h, data, HEAD)).status).toBe("published");
    expect(h.comments[0]).toMatchObject({ event: "COMMENT" });
    expect((await at(h, data, "b".repeat(40))).status).toBe("ok");
    expect(h.comments).toHaveLength(1);
  });

  test("with new requests turned off, a full review still dismisses the earlier ones", async () => {
    const reviews = [{ id: 1, state: "CHANGES_REQUESTED", user: { login: "ntreview[bot]" } }];
    const h = await harness({ publish: true, report: full(cannedReport({ findings: [] })), reviews });
    h.deps.appLogin = "ntreview[bot]";
    h.deps.requestChanges = false;
    await reviewPullRequest(h.deps, REF);
    expect(h.dismissed.map((d) => d.review_id)).toEqual([1]);
  });

  test("on the app's own pull request, the refused request for changes is sent as a comment", async () => {
    const own = Object.assign(new Error("Unprocessable Entity: Review Can not request changes on your own pull request"), {
      status: 422,
    });
    const { deps } = await harness({ publish: true });
    const calls: Record<string, unknown>[] = [];
    deps.octokit.pulls.createReview = (async (params: Record<string, unknown>) => {
      calls.push(params);
      if (params.event === "REQUEST_CHANGES") throw own;
      return { data: {} };
    }) as never;
    expect((await reviewPullRequest(deps, REF)).status).toBe("published");
    expect(calls.map((c) => [c.event, "comments" in c])).toEqual([["REQUEST_CHANGES", true], ["COMMENT", true]]);
  });

  test("an approval is withdrawn by a later head with a finding, a partial review or a compatibility risk", async () => {
    // Reported by review: with requests turned off, a critical finding left the approval in force.
    const approved = [{ id: 1, state: "APPROVED", user: { login: "ntreview[bot]" } }, { id: 2, state: "APPROVED", user: { login: "alex" } }];
    const withdrawn = async (report: ReviewReport, setup: (h: Awaited<ReturnType<typeof harness>>) => void = () => {}) => {
      const h = await harness({ publish: true, report, reviews: approved.map((r) => ({ ...r })) });
      h.deps.appLogin = "ntreview[bot]";
      setup(h);
      await reviewPullRequest(h.deps, REF);
      return h;
    };
    const finding = await withdrawn(full(cannedReport()), (h) => { h.deps.requestChanges = false; });
    expect(finding.comments[0]).toMatchObject({ event: "COMMENT" });
    expect(finding.dismissed).toEqual([{
      owner: "octo", repo: "demo", pull_number: 42, review_id: 1, message: `Approval withdrawn at ${HEAD}: 1 confirmed issue.`,
    }]);
    const partial = await withdrawn(full(cannedReport({ findings: [], diff: { ...cannedReport().diff, deferred: ["src/other.ts"] } })));
    expect(partial.dismissed.map((d) => [d.review_id, d.message])).toEqual([[1, `Approval withdrawn at ${HEAD}: not reviewed in full.`]]);
    const risky = await withdrawn(full(cannedReport({ findings: [], compatibilityRisks: [cannedReport().findings[0]!] as never })));
    expect(risky.comments[0]).toMatchObject({ event: "COMMENT" });
    expect(risky.dismissed.map((d) => d.review_id)).toEqual([1]);
    // A clean head reviewed in full keeps it, and a head no model read says nothing.
    expect((await withdrawn(full(cannedReport({ findings: [] })))).dismissed).toEqual([]);
    const unread = cannedReport({ findings: [] });
    unread.review.passes = [];
    expect((await withdrawn(unread)).dismissed).toEqual([]);
  });

  test("on the app's own pull request, a clean review comments, and a refused approval is sent as a comment", async () => {
    const data = { ...prData(), user: { login: "ntreview[bot]" } };
    const mine = await harness({ publish: true, prData: data, report: full(cannedReport({ findings: [] })) });
    mine.deps.appLogin = "ntreview[bot]";
    await at(mine, data, HEAD);
    expect(mine.comments[0]).toMatchObject({ event: "COMMENT" });
    // Without the app's identity, GitHub's refusal is the only sign.
    const own = Object.assign(new Error("Unprocessable Entity: Review Can not approve your own pull request"), { status: 422 });
    const { deps } = await harness({ publish: true, report: full(cannedReport({ findings: [] })) });
    const calls: Record<string, unknown>[] = [];
    deps.octokit.pulls.createReview = (async (params: Record<string, unknown>) => {
      calls.push(params);
      if (params.event === "APPROVE") throw own;
      return { data: {} };
    }) as never;
    expect((await reviewPullRequest(deps, REF)).status).toBe("published");
    expect(calls.map((c) => c.event)).toEqual(["APPROVE", "COMMENT"]);
  });
});

describe("sandboxed execution", () => {
  const execution = { access: { socket: "/r.sock", token: "t".repeat(40), key: "k" } };

  test("code from a fork never runs, code from the repository may", async () => {
    for (const [repo, allowed] of [["octo/demo", true], ["Octo/Demo", true], ["mallory/demo", false], [null, false]] as const) {
      const prData = {
        head: { sha: HEAD, repo: repo ? { full_name: repo } : null },
        base: { sha: BASE, ref: "main", repo: { clone_url: "https://example.com/octo/demo.git" } },
        draft: false,
      };
      const { deps, reviewCalls } = await harness({ prData });
      deps.reviewOptions = { execution };
      await reviewPullRequest(deps, REF);
      expect(reviewCalls[0]!.execution).toEqual(allowed ? execution : undefined);
    }
  });
});

describe("ReviewStore", () => {
  test("persists entries across instances", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ntreview-store-"));
    dirs.push(dir);
    const path = join(dir, "nested", "state.json");
    const first = new ReviewStore(path);
    expect(await first.get("o/r", 1)).toBeUndefined();
    await first.set("o/r", 1, HEAD, BASE, false);
    const second = new ReviewStore(path);
    expect((await second.get("o/r", 1))?.headSha).toBe(HEAD);
    expect(await second.get("o/r", 2)).toBeUndefined();
  });
});

test("switching from dry-run to publication reviews the same SHA once", async () => {
  const { deps, comments } = await harness();
  expect((await reviewPullRequest(deps, REF)).status).toBe("dry-run");
  deps.publish = true;
  expect((await reviewPullRequest(deps, REF)).status).toBe("published");
  expect((await reviewPullRequest(deps, REF)).status).toBe("skipped");
  expect(comments).toHaveLength(1);
});

test("do not publish or mark reviewed when a PR moves during verification", async () => {
  const data = { head: { sha: HEAD }, base: { sha: BASE, ref: "main" }, draft: false };
  const { deps, comments, store } = await harness({ publish: true, prData: data });
  deps.runReview = async () => {
    data.head.sha = OTHER;
    return cannedReport();
  };
  expect((await reviewPullRequest(deps, REF)).status).toBe("stale");
  expect(await store.get("octo/demo", 42)).toBeUndefined();
  expect(comments).toHaveLength(0);
});

test("bare fetch reviews the merge base of diverged branches without storing a credential", async () => {
  const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
  git(dir, "update-ref", "refs/pull/42/head", head);
  git(dir, "switch", "-q", "-C", "main", base);
  git(dir, "commit", "-q", "--allow-empty", "-m", "unrelated main change");
  const baseSha = git(dir, "rev-parse", "HEAD").trim();
  const { deps, reviewCalls } = await harness({
    prData: { head: { sha: head }, base: { sha: baseSha, ref: "main" }, state: "open" },
  });
  const mirror = join(deps.cacheDir, "octo", "demo.git");
  git(dir, "init", "-q", "--bare", mirror);
  git(mirror, "config", "url." + dir + ".insteadOf", "https://github.com/octo/demo.git");
  delete deps.ensureMirror;
  delete deps.fetchRefs;
  delete deps.mergeBase;
  delete deps.hasObject;
  deps.gitToken = "fixture-token";
  const result = await reviewPullRequest(deps, { ...REF, headSha: head, baseSha });
  expect(result.status).toBe("dry-run");
  expect(reviewCalls[0]).toMatchObject({ repo: mirror, base, head });
  expect(await readFile(join(mirror, "config"), "utf8")).not.toContain("fixture-token");
});

test("repository config resolves the fetched base tip in a bare mirror", async () => {
  const oldConfig = "version: 1\nrules: [\"OLD_BASE\"]\n";
  const currentConfig = "version: 1\nrules: [\"BASE_CURRENT\"]\n";
  const headConfig = "version: 1\nrules: [\"HEAD_EVIL\"]\nignore: [\"src\"]\n";
  const { dir, base: oldBase, head: prHead } = await makeRepo(
    { ...LIMITS_BASE, ".ntreview.yml": oldConfig },
    { ...LIMITS_HEAD, ".ntreview.yml": headConfig },
  );
  git(dir, "switch", "-q", "-C", "main", oldBase);
  await writeFile(join(dir, ".ntreview.yml"), currentConfig);
  git(dir, "add", ".ntreview.yml");
  git(dir, "commit", "-q", "-m", "current base config");
  const currentBase = git(dir, "rev-parse", "HEAD").trim();
  git(dir, "update-ref", "refs/pull/42/head", prHead);

  const { deps } = await harness({
    prData: { head: { sha: prHead }, base: { sha: oldBase, ref: "main" }, state: "open", draft: false },
  });
  const mirror = join(deps.cacheDir, "octo", "demo.git");
  git(dir, "init", "-q", "--bare", mirror);
  git(mirror, "config", "url." + dir + ".insteadOf", "https://github.com/octo/demo.git");
  delete deps.ensureMirror;
  delete deps.fetchRefs;
  delete deps.mergeBase;
  delete deps.hasObject;
  const provider = new FakeProvider();
  deps.runReview = (options) => runReview(options);
  deps.reviewOptions = { providerFactory: () => provider };

  const result = await reviewPullRequest(deps, { ...REF, headSha: prHead, baseSha: oldBase });
  expect(result.status).toBe("dry-run");
  expect(result.report?.repoConfig).toMatchObject({ status: "loaded", revision: currentBase, rules: 1 });
  expect(result.report?.diff.files).toContain("src/limits.ts");
  expect(provider.requests).toHaveLength(1);
});

test("publication keeps an audit report without posting compatibility risks or rejected cases", async () => {
  const report = cannedReport();
  report.compatibilityRisks.push({ ...report.findings[0]!, line: 7, problem: "advisory only" });
  report.verification.verdicts.push({
    file: "ignored.ts",
    line: 42,
    verdict: "reject",
    reason: "rejected locally",
  });
  const { deps, comments } = await harness({ publish: true, report });
  const saved: ReviewReport[] = [];
  deps.saveReport = async (r) => {
    saved.push(r);
  };
  expect((await reviewPullRequest(deps, REF)).status).toBe("published");
  expect(saved).toEqual([report]);
  expect(comments[0]?.comments).toHaveLength(1);
  expect(JSON.stringify(comments)).not.toContain("advisory only");
  expect(JSON.stringify(comments)).not.toContain("rejected locally");
});

const command = { owner: "octo", repo: "demo", number: 42, requester: "alex" };
test("deep review requires repository write access before spending any quota", async () => {
  for (const permission of ["none", "read", "write", "admin"]) {
    const { deps, reviewCalls, comments } = await harness({ permission });
    const result = await reviewPullRequest(deps, command);
    const allowed = permission === "write" || permission === "admin";
    expect(result.status).toBe(allowed ? "dry-run" : "skipped");
    expect(reviewCalls).toHaveLength(allowed ? 1 : 0);
    if (allowed) expect(reviewCalls[0]).toMatchObject({ deep: true, head: HEAD, base: BASE });
    expect(comments).toHaveLength(0);
  }
});

test("a rerun command reviews a head already reviewed again, in full, and says what it found", async () => {
  const report = cannedReport();
  const { deps, reviewCalls, comments } = await harness({ permission: "write", publish: true, report });
  expect((await reviewPullRequest(deps, REF)).status).toBe("published");
  expect((await reviewPullRequest(deps, REF)).status).toBe("skipped");
  const rerun = { ...command, deep: false };
  // The same finding: no inline comment again, a short review says so.
  const result = await reviewPullRequest(deps, rerun);
  expect(result).toMatchObject({ status: "published", comments: [] });
  expect(String(comments[1]!.body)).toStartWith("**No new confirmed issue** (1 reported earlier)");
  expect(comments[1]!.comments).toBeUndefined();
  expect((await reviewPullRequest(deps, rerun)).status).toBe("published");
  expect(reviewCalls.map((r) => [r.deep, r.previousReport])).toEqual([[false, undefined], [false, undefined], [false, undefined]]);

  const { deps: reader, reviewCalls: none } = await harness({ permission: "read", publish: true, report });
  expect((await reviewPullRequest(reader, rerun)).status).toBe("skipped");
  expect(none).toHaveLength(0);
});

test("a rerun written before the last review of its head, or during an unresolved publication, is skipped", async () => {
  const { deps, reviewCalls, comments, store } = await harness({ permission: "write", publish: true });
  expect((await reviewPullRequest(deps, REF)).status).toBe("published");
  const reviewed = Date.parse((await store.get("octo/demo", 42))!.reviewedAt);
  // Written while the review ran, or a second identical comment.
  expect(await reviewPullRequest(deps, { ...command, deep: false, requestedAt: reviewed - 1_000 }))
    .toMatchObject({ status: "skipped", reason: `head ${HEAD} reviewed after the command` });
  expect(reviewCalls).toHaveLength(1);
  // Written after it: a new review.
  expect((await reviewPullRequest(deps, { ...command, deep: false, requestedAt: reviewed + 1 })).status).toBe("published");
  expect(reviewCalls).toHaveLength(2);
  // A publication of unknown outcome: no model runs, nothing is posted.
  await store.setPendingPublication("octo/demo", 42, { headSha: HEAD, lines: [] });
  expect(await reviewPullRequest(deps, { ...command, deep: false, requestedAt: Date.now() + 1_000 }))
    .toMatchObject({ status: "skipped", reason: "an earlier publication is unresolved" });
  expect(reviewCalls).toHaveLength(2);
  expect(comments).toHaveLength(2);
  // A deep command too waits for the outcome.
  expect((await reviewPullRequest(deps, command)).status).toBe("skipped");
  expect(reviewCalls).toHaveLength(2);
});

test("a rerun written in the second its head's review ended runs", async () => {
  // Reported by review: created_at counts whole seconds, reviewedAt milliseconds.
  const { deps, reviewCalls, store } = await harness({ permission: "write", publish: true });
  expect((await reviewPullRequest(deps, REF)).status).toBe("published");
  const entry = (await store.get("octo/demo", 42))!;
  await store.set("octo/demo", 42, HEAD, BASE, true, false, entry.publishedLines);
  const second = Math.floor(Date.parse((await store.get("octo/demo", 42))!.reviewedAt) / 1000) * 1000;
  expect((await reviewPullRequest(deps, { ...command, deep: false, requestedAt: second })).status).toBe("published");
  expect(reviewCalls).toHaveLength(2);
});

test("a first review no model ran keeps the notice due for the next push", async () => {
  // Reported by review: a deletion-only first push recorded the PR as published.
  const nothing = cannedReport({ findings: [], diff: { files: [], addedLines: 0, truncated: false, chars: 10 } });
  nothing.review.passes = [];
  const { deps, comments, store } = await harness({ publish: true, report: nothing });
  expect((await reviewPullRequest(deps, REF)).status).toBe("ok");
  expect((await store.get("octo/demo", 42))?.publish).toBe(false);
  nothing.review.passes = [{ model: "m", inspections: 1, submissions: 0 }];
  nothing.diff.files = ["a.ts"];
  expect((await reviewPullRequest(deps, REF)).status).toBe("published");
  expect(String(comments[0]!.body)).toStartWith("**No confirmed issue**");
});

test("a dry-run review does not answer a rerun once the repository publishes", async () => {
  const { deps, reviewCalls, store } = await harness({ permission: "write" });
  expect((await reviewPullRequest(deps, REF)).status).toBe("dry-run");
  const reviewed = Date.parse((await store.get("octo/demo", 42))!.reviewedAt);
  deps.publish = true;
  expect((await reviewPullRequest(deps, { ...command, deep: false, requestedAt: reviewed - 1 })).status).toBe("published");
  expect(reviewCalls).toHaveLength(2);
});

test("no notice when no model read anything, nor after a publication of unknown outcome", async () => {
  // Deleted or ignored files only: no session ran.
  const nothing = cannedReport({ findings: [], diff: { files: [], addedLines: 0, truncated: false, chars: 10 } });
  nothing.review.passes = [];
  const empty = await harness({ publish: true, report: nothing });
  expect((await reviewPullRequest(empty.deps, REF)).status).toBe("ok");
  expect(empty.comments).toHaveLength(0);

  const unknown = await harness({ publish: true, report: cannedReport({ findings: [] }) });
  await unknown.store.setPendingPublication("octo/demo", 42, { headSha: HEAD, lines: [] });
  expect((await reviewPullRequest(unknown.deps, REF)).status).toBe("ok");
  expect(unknown.comments).toHaveLength(0);
});

test("a rerun of a head reviewed deep keeps it deep", async () => {
  const report = cannedReport();
  report.review.passes = ["mistral", "deepseek"].map((model) => ({ model, inspections: 1, submissions: 0 }));
  const { deps, reviewCalls, store } = await harness({ permission: "write", report });
  expect((await reviewPullRequest(deps, command)).status).toBe("dry-run");
  report.review.passes = [{ model: "mistral", inspections: 1, submissions: 0 }];
  expect((await reviewPullRequest(deps, { ...command, deep: false })).status).toBe("dry-run");
  expect((await store.get("octo/demo", 42))?.deep).toBe(true);
  expect((await reviewPullRequest(deps, command)).status).toBe("skipped");
  expect(reviewCalls.map((r) => r.deep)).toEqual([true, false]);
});

test("one deep upgrade per revision, without repeating inline comments", async () => {
  const report = cannedReport();
  const { deps, reviewCalls, comments } = await harness({
    permission: "write",
    publish: true,
    report,
  });
  expect((await reviewPullRequest(deps, REF)).status).toBe("published");
  report.findings.push({ ...report.findings[0]!, line: 8 });
  const result = await reviewPullRequest(deps, command);
  expect(result.comments).toEqual(["src/limits.ts:8"]);
  expect((await reviewPullRequest(deps, command)).status).toBe("skipped");
  expect((await reviewPullRequest(deps, REF)).status).toBe("skipped");
  expect(reviewCalls.map((r) => r.deep)).toEqual([false, true]);
  expect(comments).toHaveLength(2);
  expect(comments[1]!.comments).toHaveLength(1);
});

test("a degraded deep review can be retried after the plan renews", async () => {
  const report = cannedReport();
  report.review.routing.secondPassSkipped = "plan:deep_cutoff";
  report.review.passes = [{ model: "mistral", inspections: 1, submissions: 1 }];
  const { deps, reviewCalls, store } = await harness({ permission: "write", report });
  expect((await reviewPullRequest(deps, command)).status).toBe("dry-run");
  expect((await store.get("octo/demo", 42))?.deep).toBe(false);

  delete report.review.routing.secondPassSkipped;
  report.review.passes.push({ model: "deepseek", inspections: 1, submissions: 0 });
  expect((await reviewPullRequest(deps, command)).status).toBe("dry-run");
  expect((await reviewPullRequest(deps, command)).status).toBe("skipped");
  expect(reviewCalls).toHaveLength(2);
  expect((await store.get("octo/demo", 42))?.deep).toBe(true);
});

test("automatic two-pass reviews already cover the deep request", async () => {
  const report = cannedReport();
  report.review.passes = ["mistral", "deepseek"].map((model) => ({
    model,
    inspections: 1,
    submissions: 0,
  }));
  const { deps, reviewCalls } = await harness({ permission: "write", report });
  expect((await reviewPullRequest(deps, REF)).status).toBe("dry-run");
  expect((await reviewPullRequest(deps, command)).status).toBe("skipped");
  expect(reviewCalls).toHaveLength(1);
});

describe("administrative cancellation and repository configuration", () => {
  test("a cancelled job neither publishes nor records the revision", async () => {
    const { deps, comments, store } = await harness({ publish: true });
    let published = false;
    deps.beforePublish = () => {
      published = true;
    };
    deps.assertActive = () => {
      throw new Error("job cancelled by an administrator");
    };
    await expect(reviewPullRequest(deps, REF)).rejects.toThrow("cancelled");
    expect(published).toBe(false);
    expect(comments).toHaveLength(0);
    expect(await store.get("octo/demo", 42)).toBeUndefined();
  });

  test("a cancelled job does not save an abort report", async () => {
    const { deps, store } = await harness({
      report: cannedReport({ status: "error", error: "job cancelled", findings: [] }),
    });
    const saved: ReviewReport[] = [];
    deps.saveReport = async (report) => {
      saved.push(report);
    };
    deps.assertActive = () => {
      throw new Error("job cancelled by an administrator");
    };
    await expect(reviewPullRequest(deps, REF)).rejects.toThrow("cancelled");
    expect(saved).toHaveLength(0);
    expect(await store.get("octo/demo", 42)).toBeUndefined();
  });

  test(".ntreview.yml is read from the PR base tip, never from the head", async () => {
    const { deps, reviewCalls } = await harness();
    deps.mergeBase = async () => OTHER;
    deps.reviewOptions = { repoConfig: { allowedModels: ["mistral-5-0-flash", "zai-glm-5-3"] } };
    await reviewPullRequest(deps, REF);
    expect(reviewCalls[0]).toMatchObject({
      base: OTHER,
      head: HEAD,
      repoConfig: { revision: "refs/ntreview/pr-42-base", allowedModels: ["mistral-5-0-flash", "zai-glm-5-3"] },
    });
    deps.reviewOptions = { repoConfig: false };
    await deps.store.set("octo/demo", 42, "0".repeat(40), BASE, false);
    await reviewPullRequest(deps, REF);
    expect(reviewCalls[1]!.repoConfig).toBe(false);
  });
});

describe("successive pushes", () => {
  const file = (name: string) => [1, 2, 3, 4].map((n) => `${name}${n}\n`).join("");
  const at = (path: string, line: number) => ({
    file: path, line, problem: "p", example: "e", suggestion: "s", verification: "v",
  });

  async function pushes(publish: boolean) {
    const { dir, base, head } = await makeRepo({}, { "a.ts": file("a"), "b.ts": file("b") });
    const data = { head: { sha: head }, base: { sha: base, ref: "main" }, state: "open", draft: false };
    const h = await harness({ publish, prData: data });
    h.deps.ensureMirror = async () => dir;
    h.deps.mergeBase = async () => base;
    const review = async (sha: string, findings: ReviewReport["findings"]) => {
      data.head.sha = sha;
      h.deps.runReview = async (options) => {
        h.reviewCalls.push(options);
        return cannedReport({ base, head: sha, findings });
      };
      return reviewPullRequest(h.deps, { ...REF, headSha: sha, baseSha: base });
    };
    return { ...h, dir, base, head, data, review };
  }

  test("a comment is never repeated on a line that did not change", async () => {
    const { dir, head, review, comments, store } = await pushes(true);
    expect((await review(head, [at("a.ts", 2), at("b.ts", 3)])).comments).toEqual(["a.ts:2", "b.ts:3"]);
    // b.ts:3 moves to line 4, and a new finding appears.
    const second = await commit(dir, { "b.ts": "b0\n" + file("b") });
    expect((await review(second, [at("a.ts", 2), at("b.ts", 4), at("b.ts", 1)])).comments).toEqual(["b.ts:1"]);
    expect((await store.get("octo/demo", 42))?.publishedLines).toEqual(["a.ts:2", "b.ts:4", "b.ts:1"]);
    // The commented line itself is rewritten: a finding on it is new.
    const third = await commit(dir, { "a.ts": file("a").replace("a2", "other") });
    expect((await review(third, [at("a.ts", 2), at("b.ts", 4)])).comments).toEqual(["a.ts:2"]);
    expect(comments).toHaveLength(3);
  });

  test("an unknown earlier head keeps the recorded lines rather than repeating them", async () => {
    const { head, review, comments, store } = await pushes(true);
    await store.set("octo/demo", 42, OTHER, BASE, true, false, ["a.ts:2"]);
    expect((await review(head, [at("a.ts", 2)])).status).toBe("ok");
    expect(comments).toHaveLength(0);
  });

  test("a crash right after the comments were posted never repeats them on a later push", async () => {
    const { dir, head, review, deps, comments, store } = await pushes(true);
    const marked: string[] = [];
    deps.beforePublish = () => {
      // The queue state is written first: a refused publication leaves no trace.
      marked.push("queue");
    };
    const set = store.set.bind(store);
    store.set = async () => {
      throw new Error("process killed");
    };
    await expect(review(head, [at("a.ts", 2), at("b.ts", 3)])).rejects.toThrow("process killed");
    expect(comments).toHaveLength(1);
    expect(marked).toEqual(["queue"]);
    expect(await store.get("octo/demo", 42)).toBeUndefined(); // not reviewed as far as we know
    store.set = set;

    const second = await commit(dir, { "b.ts": "b0\n" + file("b") });
    const result = await review(second, [at("a.ts", 2), at("b.ts", 4), at("b.ts", 1)]);
    expect(result.comments).toEqual(["b.ts:1"]);
    expect((await store.get("octo/demo", 42))?.publishedLines).toEqual(["a.ts:2", "b.ts:4", "b.ts:1"]);
    expect(await store.pendingPublication("octo/demo", 42)).toBeUndefined();
  });

  test("only a refusal by GitHub frees the lines of a failed publication", async () => {
    for (const [error, repeated] of [
      [Object.assign(new Error("unprocessable"), { status: 422 }), true],
      [Object.assign(new Error("bad gateway"), { status: 502 }), false],
      [new Error("socket hang up"), false],
    ] as const) {
      const { head, review, deps, comments, store } = await pushes(true);
      await store.setPendingPublication("octo/demo", 42, { headSha: head, lines: ["b.ts:1"] });
      const { createReview } = deps.octokit.pulls;
      deps.octokit.pulls.createReview = (async () => {
        throw error;
      }) as never;
      expect((await review(head, [at("a.ts", 2)])).status).toBe("error");
      // The earlier uncertain publication is kept in every case.
      expect((await store.pendingPublication("octo/demo", 42))?.lines).toEqual(repeated ? ["b.ts:1"] : ["b.ts:1", "a.ts:2"]);
      deps.octokit.pulls.createReview = createReview;
      // Lines of an uncertain publication count as posted, and no review
      // says "reported earlier" about findings nobody may see.
      expect((await review(head, [at("a.ts", 2), at("b.ts", 1)])).status).toBe(repeated ? "published" : "ok");
      expect(comments).toHaveLength(repeated ? 1 : 0);
    }
  });

  test("the saved report of the last reviewed head is offered, except to a deep review", async () => {
    const { dir, head, review, deps, reviewCalls, comments } = await pushes(false);
    const asked: string[] = [];
    const saved = cannedReport();
    deps.loadReport = async (sha) => {
      asked.push(sha);
      return saved;
    };
    await review(head, []);
    expect(asked).toEqual([]);
    expect((await review(await commit(dir, { "a.ts": "x\n" }), [])).status).toBe("dry-run");
    expect(asked).toEqual([head]);
    expect(reviewCalls[1]!.previousReport).toBe(saved);

    await commit(dir, { "a.ts": "y\n" });
    deps.octokit.repos.getCollaboratorPermissionLevel =
      (async () => ({ data: { permission: "write" } })) as never;
    await reviewPullRequest(deps, command);
    expect(asked).toHaveLength(1);
    expect(reviewCalls[2]!.previousReport).toBeUndefined();
    expect(comments).toHaveLength(0);
  });

  test("two dry-run pushes with the real pipeline and saved reports", async () => {
    const { dir, base, head, data, deps, comments } = await pushes(false);
    const provider = new FakeProvider({
      // Only the session that is shown a.ts reports it.
      review: (req) => (req.prompt.includes("+a1") ? [{ ...VALID_FINDING, file: "a.ts" }] : []),
      verify: ({ finding }) => [
        { file: finding!.file, line: finding!.line, verdict: "confirm", evidence: "direct", reason: "ok" },
      ],
    });
    deps.runReview = runReview;
    deps.reviewOptions = { providerFactory: () => provider, repoConfig: false };
    deps.saveReport = (report) =>
      writeFile(join(deps.cacheDir, `42-${report.head}.json`), JSON.stringify(report));
    deps.loadReport = (sha) => loadSavedReport(deps.cacheDir, 42, sha);
    const push = (sha: string) => {
      data.head.sha = sha;
      return reviewPullRequest(deps, { ...REF, headSha: sha, baseSha: base });
    };
    expect((await push(head)).report?.incremental).toBeUndefined();
    const { status, report } = await push(await commit(dir, { "b.ts": "new\n" }));
    expect(status).toBe("dry-run");
    expect(report?.incremental).toMatchObject({ mode: "incremental", reusedFiles: ["a.ts"], carriedFindings: 1 });
    expect(report?.findings.map((f) => [f.file, f.line, f.carriedFrom])).toEqual([["a.ts", 2, head]]);
    expect(provider.requests.map((r) => r.mode)).toEqual(["review", "verify", "review", "verify"]);
    expect(comments).toHaveLength(0);
  });

  test("a deep pass stopped between two batches stays open to a deep request", async () => {
    const { deps, store } = await harness({
      report: cannedReport({
        review: {
          ...cannedReport().review,
          routing: { deep: false, changedLines: 900, secondPass: "complex", secondPassSkipped: "plan:deep_cutoff" },
          passes: ["mistral", "deepseek"].map((model) => ({ model, inspections: 1, submissions: 0 })),
        },
      }),
    });
    await reviewPullRequest(deps, REF);
    expect((await store.get("octo/demo", 42))?.deep).toBe(false);
  });
});

test("an inline recheck at an already reviewed head never publishes or overwrites the review", async () => {
  const {deps,comments,reviewCalls,store,dismissed} = await harness({publish:true});
  await store.set("octo/demo",42,HEAD,BASE,true,true,["file:1"]);
  const before = await store.get("octo/demo",42);
  deps.saveReport = async () => { throw new Error("overwriting a PR report"); };
  deps.reviewOptions = {recheck:{finding:VALID_FINDING,reply:"False positive"}};
  const result = await reviewPullRequest(deps,REF);
  expect(result.status).toBe("ok");
  expect(reviewCalls).toHaveLength(1);
  expect(await store.get("octo/demo",42)).toEqual(before);
  expect(comments).toEqual([]);
  expect(dismissed).toEqual([]);
});
