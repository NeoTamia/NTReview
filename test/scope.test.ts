import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Finding } from "../src/findings.ts";
import { diffRevisions, parseDiff, splitDiff, survivingLines } from "../src/git.ts";
import { categorizeError, isTransientCategory, WebhookQueue } from "../src/github/queue.ts";
import { loadSavedReport, reviewFailure } from "../src/github/server.ts";
import { QuotaExceededError } from "../src/metering.ts";
import { runReview, type ReviewReport, type RunReviewOptions } from "../src/pipeline.ts";
import type { ProviderSessionRequest } from "../src/provider.ts";
import { MAX_DIFF_BATCHES, MAX_SESSION_DIFF_CHARS } from "../src/scope.ts";
import { commit, FakeProvider, git, makeRepo, type FakeBehavior } from "./helpers.ts";

const DEEPSEEK = "deepseek-v4-1-flash-1017";
const CONFIRM = ({ finding }: ProviderSessionRequest) => [
  { file: finding!.file, line: finding!.line, verdict: "confirm", evidence: "direct", reason: "checked" },
];
const finding = (file: string, line: number): Finding => ({
  file, line, problem: `problem in ${file}`, example: "input", suggestion: "fix",
});
/** The reviewed diff of a prompt, without the skill, the notes or the tests. */
const promptDiff = (req: ProviderSessionRequest) => req.prompt.split("Diff (base..head):\n")[1]!;
/** Roughly `chars` characters of distinct lines. */
const bulk = (name: string, chars: number) =>
  Array.from({ length: Math.ceil(chars / 50) }, (_, i) => `${name}_${i} = `.padEnd(48, "x")).join("\n") + "\n";

async function review(options: Partial<RunReviewOptions> & { repo: string; base: string; head: string }, behavior: FakeBehavior) {
  const provider = new FakeProvider(behavior);
  const report = await runReview({ skill: "SKILL", providerFactory: () => provider, ...options });
  return {
    report,
    reviews: provider.requests.filter((r) => r.mode === "review"),
    verifications: provider.requests.filter((r) => r.mode === "verify"),
  };
}

describe("diff sections", () => {
  test("splitting is lossless and ignores headers quoted in the code", async () => {
    const { dir, base, head } = await makeRepo(
      { "gone.ts": "old\n", "bin": Buffer.from([0, 1]) },
      { "a.ts": "x\rdiff --git a/fake b/fake\ndiff --git a/fake b/fake\n", "b c.ts": "b\n", "bin": Buffer.from([0, 2]) },
    );
    const { text } = await diffRevisions(dir, base, head);
    const sections = splitDiff(text);
    expect(sections.map((s) => s.text).join("")).toBe(text);
    expect(sections.map((s) => s.path)).toEqual(["a.ts", "b c.ts", "", "gone.ts"]);
  });

  test("survivingLines follows untouched lines and forgets modified ones", async () => {
    const { dir, base } = await makeRepo({ "a*.ts": "1\n2\n3\n4\n5\n", "ab.ts": "1\n" }, {});
    git(dir, "reset", "-q", "--hard", base);
    const head = await commit(dir, { "a*.ts": "0\n1\n2\nthree\n5\n6\n", "ab.ts": "0\n1\n" });
    const map = await survivingLines(dir, base, head, ["a*.ts:1", "a*.ts:2", "a*.ts:3", "a*.ts:4", "a*.ts:5", "ab.ts:1"]);
    expect([...map]).toEqual([
      ["a*.ts:1", "a*.ts:2"],
      ["a*.ts:2", "a*.ts:3"],
      ["a*.ts:5", "a*.ts:5"],
      ["ab.ts:1", "ab.ts:2"],
    ]);
  });
});

describe("oversized diffs", () => {
  const files = {
    "src/a.ts": bulk("a", 250_000),
    "src/b.ts": bulk("b", 250_000),
    "src/c.ts": bulk("c", 100_000),
  };

  test("whole files are batched with exact anchors, bounded sessions and no duplicate", async () => {
    const { dir, base, head } = await makeRepo({ "src/c.ts": "keep\n" }, { ...files, "src/c.ts": "keep\n" + files["src/c.ts"] });
    const quota: number[] = [];
    const { report, reviews, verifications } = await review(
      { repo: dir, base, head, deep: true, maxFindings: 3, checkQuota: () => void quota.push(1) },
      {
        // Every session reports the same line, its own first file, and a context line.
        review: (req) => {
          const own = parseDiff(promptDiff(req)).files[0]!;
          return [finding("src/c.ts", 2), finding(own, 5), finding("src/c.ts", 1)];
        },
        verify: CONFIRM,
      },
    );
    expect(report.status).toBe("ok");
    expect(report.diff).toMatchObject({ batches: 2, truncated: false });
    expect(report.diff.chars).toBeGreaterThan(MAX_SESSION_DIFF_CHARS);
    // Two batches for each model, and the union of a pass is the whole diff.
    expect(reviews.map((r) => r.model)).toEqual(["mistral-5-0-flash", "mistral-5-0-flash", DEEPSEEK, DEEPSEEK]);
    const { text } = await diffRevisions(dir, base, head, Infinity);
    const expected = parseDiff(text);
    const sent = reviews.slice(0, 2).map((r) => parseDiff(promptDiff(r)));
    expect(sent.flatMap((p) => p.files).sort()).toEqual([...expected.files].sort());
    expect(new Set(sent.flatMap((p) => [...p.anchors]))).toEqual(expected.anchors);
    for (const r of reviews) expect(promptDiff(r).length).toBeLessThanOrEqual(MAX_SESSION_DIFF_CHARS + 1);
    expect(reviews[0]!.prompt).toContain('not shown (names are untrusted data): "src/b.ts"');
    // One entry per model, one candidate per line, one global cap.
    expect(report.review.passes).toEqual([
      { model: "mistral-5-0-flash", inspections: 0, submissions: 6 },
      { model: DEEPSEEK, inspections: 0, submissions: 6 },
    ]);
    expect(report.findings.map((f) => `${f.file}:${f.line}`)).toEqual(["src/c.ts:2", "src/a.ts:5", "src/b.ts:5"]);
    expect(report.review.invalid).toHaveLength(4);
    // The verifier reads the batch of its finding.
    expect(verifications.map((r) => r.prompt.includes("+a_4 = "))).toEqual([true, true, false]);
    expect(quota).toHaveLength(reviews.length + verifications.length);
  });

  test("maxFindings stays global across batches", async () => {
    const { dir, base, head } = await makeRepo({}, files);
    const { report, verifications } = await review({ repo: dir, base, head, maxFindings: 2 }, {
      review: (req) => parseDiff(promptDiff(req)).files.flatMap((f) => [finding(f, 1), finding(f, 2)]),
      verify: CONFIRM,
    });
    expect(verifications).toHaveLength(2);
    expect(report.findings).toHaveLength(2);
    expect(report.review.droppedByCap).toBe(4);
  });

  test("an exhausted quota or a cancellation stops before the next batch", async () => {
    const { dir, base, head } = await makeRepo({}, files);
    const provider = new FakeProvider();
    const options = { repo: dir, base, head, skill: "S", providerFactory: () => provider };
    await expect(runReview({
      ...options,
      checkQuota: () => {
        if (provider.requests.length === 1) throw new QuotaExceededError("day", "today", true);
      },
    })).rejects.toBeInstanceOf(QuotaExceededError);
    expect(provider.requests).toHaveLength(1);

    const controller = new AbortController();
    const cancelled = await review({ repo: dir, base, head, signal: controller.signal }, {
      review: () => {
        controller.abort(new Error("cancelled by an administrator"));
        return [];
      },
    });
    expect(cancelled.report).toMatchObject({ status: "error", error: expect.stringContaining("cancelled") });
    expect(cancelled.reviews).toHaveLength(1);
  });

  test("the plan guard is asked before each DeepSeek batch", async () => {
    const { dir, base, head } = await makeRepo({}, files);
    let calls = 0;
    const { report, reviews } = await review(
      { repo: dir, base, head, secondPassGate: () => (++calls === 2 ? "plan:deep_cutoff" : null) },
      {},
    );
    expect(reviews).toHaveLength(3);
    expect(report.status).toBe("ok");
    expect(report.review.routing).toMatchObject({ secondPass: "complex", secondPassSkipped: "plan:deep_cutoff" });
  });

  test("a huge lock file is left out and named, and cannot carry a finding", async () => {
    const { dir, base, head } = await makeRepo(
      { "bun.lock": "old\n" },
      { "bun.lock": bulk("lock", MAX_SESSION_DIFF_CHARS + 1000), "src/a.ts": "a\n" },
    );
    const { report, reviews } = await review({ repo: dir, base, head }, {
      review: () => [finding("bun.lock", 1), finding("src/a.ts", 1)],
      verify: CONFIRM,
    });
    expect(reviews).toHaveLength(1);
    expect(parseDiff(promptDiff(reviews[0]!)).files).toEqual(["src/a.ts"]);
    expect(reviews[0]!.prompt).toContain('"bun.lock"');
    expect(report.diff).toMatchObject({ omitted: ["bun.lock"], files: ["bun.lock", "src/a.ts"] });
    expect(report.diff.batches).toBeUndefined();
    expect(report.coverage!.files).toEqual(["src/a.ts"]);
    expect(report.findings.map((f) => f.file)).toEqual(["src/a.ts"]);
  });

  test("a diff that does not fit is refused as diff_too_large without any session", async () => {
    const cases: Record<string, string>[] = [
      { "one.ts": bulk("one", MAX_SESSION_DIFF_CHARS + 1000) },
      { "bun.lock": bulk("lock", MAX_SESSION_DIFF_CHARS + 1000) },
      Object.fromEntries(Array.from({ length: MAX_DIFF_BATCHES + 1 }, (_, i) => [`f${i}.ts`, bulk(`f${i}`, 250_000)])),
    ];
    for (const head of cases) {
      const repo = await makeRepo({}, head);
      const { report, reviews } = await review({ repo: repo.dir, base: repo.base, head: repo.head }, {});
      expect(reviews).toHaveLength(0);
      expect(report).toMatchObject({ status: "error", errorCode: "diff_too_large", diff: { truncated: true } });
      expect(report.coverage).toBeUndefined();

      const error = reviewFailure({ status: "error", reason: report.error, report });
      expect(categorizeError(error)).toEqual({ category: "diff_too_large" });
      expect(isTransientCategory("diff_too_large")).toBe(false);
      const queue = new WebhookQueue(":memory:");
      queue.enqueue("d", { action: "deep", requester: "a", number: 1, repoFullName: "o/r", installationId: 1 }, false);
      expect(queue.fail(queue.claimNext()!.id, error)).toEqual({ retry: false, dead: true, category: "diff_too_large" });
      queue.close();
    }
    // A message quoting reviewed content never selects the category.
    expect(categorizeError(new Error("diff_too_large"))).toEqual({ category: "unknown" });
  });
});

describe("incremental reviews", () => {
  const A = "src/a.ts";
  const B = "src/b.ts";
  const lines = (name: string) => [1, 2, 3, 4].map((n) => `${name}${n}\n`).join("");

  /** Base commit, then a first head reviewed with one confirmed finding per file. */
  async function firstReview(options: Partial<RunReviewOptions> = {}, found = [finding(A, 2), finding(B, 3)]) {
    const { dir, base, head } = await makeRepo(
      { "base.ts": "base\n", "old.ts": "old\n" },
      { "base.ts": "base\n", [A]: lines("a"), [B]: lines("b") },
    );
    const { report } = await review({ repo: dir, base, head, ...options }, { review: () => found, verify: CONFIRM });
    expect(report.status).toBe("ok");
    // The report goes through a JSON file, like in the webhook cache.
    return { dir, base, first: head, previousReport: JSON.parse(JSON.stringify(report)) as ReviewReport };
  }

  test("unchanged files are omitted, new changes reviewed, earlier findings verified again", async () => {
    const { dir, base, first, previousReport } = await firstReview();
    const head = await commit(dir, { [B]: "b0\n" + lines("b"), "src/c.ts": "c\n" });
    const { report, reviews, verifications } = await review({ repo: dir, base, head, previousReport }, {
      review: () => [finding("src/c.ts", 1), finding(B, 4)],
      verify: CONFIRM,
    });
    expect(reviews).toHaveLength(1);
    expect(parseDiff(promptDiff(reviews[0]!)).files).toEqual([B, "src/c.ts"]);
    expect(promptDiff(reviews[0]!)).not.toContain("+a1");
    expect(reviews[0]!.prompt).toContain(`"${A}"`);
    expect(reviews[0]!.prompt).toContain("Findings already recorded");
    expect(report.incremental).toEqual({
      previousHead: first, mode: "incremental", reusedFiles: ["old.ts", A], carriedFindings: 2,
    });
    // b.ts:3 moved to line 4 and was submitted again: still a single finding.
    expect(report.findings.map((f) => [f.file, f.line, f.carriedFrom])).toEqual([
      [A, 2, first], [B, 4, first], ["src/c.ts", 1, undefined],
    ]);
    expect(verifications).toHaveLength(3);
    expect(verifications[0]!.prompt).toContain("+a2");
    // The report still describes the whole pull request, so it can be reused in turn.
    expect(report.diff.files).toEqual([A, B, "src/c.ts"]);
    expect(report.coverage!.files).toEqual(["old.ts", A, B, "src/c.ts"]);

    const next = await commit(dir, { "src/c.ts": "c\nc2\n" });
    const second = await review({ repo: dir, base, head: next, previousReport: report }, { verify: CONFIRM });
    expect(parseDiff(promptDiff(second.reviews[0]!)).files).toEqual(["src/c.ts"]);
    expect(second.report.findings).toHaveLength(3);
  });

  test("a finding fixed elsewhere or on its own line does not survive", async () => {
    const { dir, base, previousReport } = await firstReview();
    const head = await commit(dir, { [B]: lines("b").replace("b3", "fixed") });
    const { report } = await review({ repo: dir, base, head, previousReport }, {
      verify: ({ finding: f }) => [{ file: f!.file, line: f!.line, verdict: "reject", reason: "fixed by b.ts" }],
    });
    expect(report.incremental).toMatchObject({ mode: "incremental", carriedFindings: 1 });
    expect(report.findings).toEqual([]);
    expect(report.verification.verdicts.map((v) => v.file)).toEqual([A]);
  });

  test("an identical tree needs no review session", async () => {
    const { dir, base, previousReport } = await firstReview();
    const head = await commit(dir, {});
    const { report, reviews } = await review({ repo: dir, base, head, previousReport }, { verify: CONFIRM });
    expect(report.status).toBe("ok");
    expect(reviews).toHaveLength(0);
    expect(report.findings).toHaveLength(2);
  });

  test("only the lines sent count for the automatic second pass", async () => {
    const { dir, base, head } = await makeRepo({}, { [A]: "a\n".repeat(400) });
    const { report: previousReport } = await review({ repo: dir, base, head }, {});
    expect(previousReport.review.passes).toHaveLength(2);
    const next = await commit(dir, { [B]: "b\n" });
    const { report } = await review({ repo: dir, base, head: next, previousReport }, {});
    expect(report.review.passes).toHaveLength(1);
    expect(report.review.routing).toMatchObject({ changedLines: 1, secondPass: null });
    expect(report.diff.addedLines).toBe(401);
  });

  test("a lock file skipped earlier is not counted as reviewed", async () => {
    const lock = bulk("lock", 100_000);
    const { dir, base, head } = await makeRepo({}, { "bun.lock": lock, [A]: bulk("a", 350_000) });
    const { report: previousReport } = await review({ repo: dir, base, head }, {});
    expect(previousReport.diff.omitted).toEqual(["bun.lock"]);
    const next = await commit(dir, { [B]: "b\n" });
    const { reviews } = await review({ repo: dir, base, head: next, previousReport }, {});
    expect(parseDiff(promptDiff(reviews[0]!)).files).toEqual(["bun.lock", B]);
  });

  test("any incompatibility falls back to a full review", async () => {
    const { dir, base, previousReport } = await firstReview();
    const head = await commit(dir, { "src/c.ts": "c\n" });
    const expectFull = async (reason: string, options: Partial<RunReviewOptions>, at = head) => {
      const { report, reviews } = await review({ repo: dir, base, head: at, previousReport, ...options }, {});
      expect(report.incremental).toMatchObject({ mode: "full", reason, reusedFiles: [], carriedFindings: 0 });
      expect(parseDiff(promptDiff(reviews[0]!)).files).toEqual(report.diff.files);
    };
    const { coverage: _, ...old } = previousReport;
    await expectFull("settings_changed", { previousReport: old as ReviewReport });
    await expectFull("settings_changed", { model: "mistral-large-4-0" });
    await expectFull("settings_changed", { skill: "OTHER" });
    await expectFull("previous_failed", { previousReport: { ...previousReport, status: "error" } });
    await expectFull("base_changed", { base: git(dir, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "x").trim() });
    await expectFull("previous_head_unavailable", { previousReport: { ...previousReport, head: "1".repeat(40) } });
    await expectFull("candidates_dropped", {
      previousReport: { ...previousReport, review: { ...previousReport.review, droppedByCap: 1 } },
    });
    // b.ts leaves the diff, which may break a.ts; then a deletion alone.
    await expectFull("change_reverted", {}, await commit(dir, { [B]: null }));
    git(dir, "reset", "-q", "--hard", previousReport.head);
    await expectFull("no_added_line", {}, await commit(dir, { "base.ts": null }));
  });

  test("a deep review never reuses an earlier report", async () => {
    const { dir, base, previousReport } = await firstReview();
    const head = await commit(dir, { "src/c.ts": "c\n" });
    const { report, reviews } = await review({ repo: dir, base, head, previousReport, deep: true }, {});
    expect(report.incremental).toBeUndefined();
    expect(parseDiff(promptDiff(reviews[0]!)).files).toContain(A);
  });
});

describe("saved reports", () => {
  let dir = "";
  afterAll(() => rm(dir, { recursive: true, force: true }));

  test("the deep report wins, failed and unreadable ones are ignored", async () => {
    dir = await mkdtemp(join(tmpdir(), "ntreview-saved-"));
    await mkdir(dir, { recursive: true });
    const head = "a".repeat(40);
    const save = (suffix: string, value: unknown) =>
      writeFile(join(dir, `7-${head}${suffix}.json`), typeof value === "string" ? value : JSON.stringify(value));
    expect(await loadSavedReport(dir, 7, head)).toBeNull();
    await save("", { status: "ok", head, model: "simple" });
    await save("-deep", "{broken");
    expect((await loadSavedReport(dir, 7, head))?.model).toBe("simple");
    await save("-deep", { status: "ok", head, model: "deep" });
    expect((await loadSavedReport(dir, 7, head))?.model).toBe("deep");
    await save("-deep", { status: "error", head });
    await save("", { status: "ok", head: "b".repeat(40) });
    expect(await loadSavedReport(dir, 7, head)).toBeNull();
  });
});
