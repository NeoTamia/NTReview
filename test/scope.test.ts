import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Finding } from "../src/findings.ts";
import { diffRevisions, parseDiff, splitDiff, survivingLines } from "../src/git.ts";
import { categorizeError, isTransientCategory, WebhookQueue } from "../src/github/queue.ts";
import { loadSavedReport, reviewFailure } from "../src/github/server.ts";
import { unreviewedFiles } from "../src/github/review-text.ts";
import { QuotaExceededError } from "../src/metering.ts";
import { runReview, type ReviewReport, type RunReviewOptions } from "../src/pipeline.ts";
import type { ProviderSessionRequest } from "../src/provider.ts";
import { contractOf, isLockFile, MAX_CARRIED, MAX_DIFF_BATCHES, MAX_SESSION_DIFF_CHARS, SCOPE_VERSION } from "../src/scope.ts";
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
      { repo: dir, base, head, deep: true, maxFindings: 4, checkQuota: () => void quota.push(1) },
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

  test("no batch is paid once every verification slot is taken, and its files stay uncovered", async () => {
    const { dir, base, head } = await makeRepo({}, files);
    const behavior: FakeBehavior = {
      review: (req) => parseDiff(promptDiff(req)).files.flatMap((f) => [finding(f, 1), finding(f, 2)]),
      verify: CONFIRM,
    };
    const { report, reviews, verifications } = await review({ repo: dir, base, head, maxFindings: 2 }, behavior);
    expect(reviews).toHaveLength(1);
    expect(verifications).toHaveLength(2);
    expect(report.findings).toHaveLength(2);
    expect(report.review).toMatchObject({ droppedByCap: 2, dropped: ["src/c.ts:1", "src/c.ts:2"] });
    expect(report.review.routing.secondPassSkipped).toBeUndefined();
    expect(report.diff.deferred).toEqual(["src/b.ts"]);
    expect(report.coverage!.files).toEqual(["src/a.ts", "src/c.ts"]);

    // The next push reads the deferred file, and still verifies the waiting candidates.
    const previousReport = report;
    const next = await commit(dir, { "src/d.ts": "d\n" });
    const second = await review({ repo: dir, base, head: next, previousReport, maxFindings: 2 }, { verify: CONFIRM });
    expect(second.report.incremental).toMatchObject({ mode: "incremental", reusedFiles: ["src/a.ts", "src/c.ts"], carriedFindings: 4 });
    // Same files for both models: enough lines and no new candidate.
    expect(second.reviews.map((r) => parseDiff(promptDiff(r)).files)).toEqual([["src/b.ts", "src/d.ts"], ["src/b.ts", "src/d.ts"]]);
    expect(second.verifications).toHaveLength(2);
    expect(second.report.coverage!.files).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]);
  });

  test("an explicit deep review runs both models on every batch even with full slots", async () => {
    const { dir, base, head } = await makeRepo({}, files);
    const { report, reviews, verifications } = await review({ repo: dir, base, head, maxFindings: 2, deep: true }, {
      review: (req) => parseDiff(promptDiff(req)).files.map((f) => finding(f, req.model === DEEPSEEK ? 9 : 1)),
      verify: CONFIRM,
    });
    expect(reviews.map((r) => r.model)).toEqual(["mistral-5-0-flash", "mistral-5-0-flash", DEEPSEEK, DEEPSEEK]);
    for (const r of reviews) expect(r.prompt).toContain("at most 2.");
    expect(report.review.routing).toMatchObject({ deep: true, secondPass: "manual" });
    expect(report.review.routing.secondPassSkipped).toBeUndefined();
    expect(report.diff.deferred).toBeUndefined();
    // The global cap still bounds the verifications, and names what is left.
    expect(verifications).toHaveLength(2);
    expect(report.review.candidates).toHaveLength(6);
    expect(report.review.dropped).toHaveLength(4);
  });

  test("the packing uses the room left, in the order of the diff", async () => {
    // First fit in diff order needs four sessions for these sizes.
    const sizes = [150, 150, 150, 250, 250, 250];
    const { dir, base, head } = await makeRepo({}, Object.fromEntries(
      sizes.map((k, i) => [`f${i}.ts`, bulk(`f${i}`, k * 1000 - 5000)]),
    ));
    const { report, reviews } = await review({ repo: dir, base, head, maxFindings: 9 }, {
      review: (req) => parseDiff(promptDiff(req)).files.map((f) => finding(f, 7)),
      verify: CONFIRM,
    });
    const sent = reviews.map((r) => parseDiff(promptDiff(r)));
    expect(sent.map((p) => p.files)).toEqual([["f0.ts", "f3.ts"], ["f1.ts", "f4.ts"], ["f2.ts", "f5.ts"]]);
    const expected = parseDiff((await diffRevisions(dir, base, head, Infinity)).text);
    expect(new Set(sent.flatMap((p) => [...p.anchors]))).toEqual(expected.anchors);
    expect(report.findings).toHaveLength(6);
  });

  test("lock files of the supported ecosystems are recognized by name", () => {
    for (const path of [
      "bun.lock", "a/Cargo.lock", "bun.lockb", "package-lock.json", "web/npm-shrinkwrap.json", "pnpm-lock.yaml",
      "gradle.lockfile", "app/gradle.lockfile", "go.sum", "src/App/packages.lock.json",
    ]) expect(isLockFile(path)).toBe(true);
    for (const path of ["src/lock.ts", "go.mod", "cargo.sum", "my-go.sum.ts", "package.json", "x-package-lock.json", "a.lockfile.kt"]) {
      expect(isLockFile(path)).toBe(false);
    }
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

  test("a single oversized file is omitted and listed, not refused", async () => {
    const repo = await makeRepo({}, { "one.ts": bulk("one", MAX_SESSION_DIFF_CHARS + 1000), "ok.ts": "fine\n" });
    const { report, reviews } = await review({ repo: repo.dir, base: repo.base, head: repo.head }, {});
    expect(report.status).toBe("ok");
    expect(report.diff.oversized).toEqual(["one.ts"]);
    expect(report.diff.truncated).toBe(false);
  });

  test("a diff needing too many batches is refused as diff_too_large without any session", async () => {
    const cases: Record<string, string>[] = [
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
      expect(queue.fail(queue.claimNext()!.id, error)).toEqual({ retry: false, dead: true, category: "diff_too_large", detail: expect.any(Object) });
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

  test("a carried finding keeps the severity its verifier gave", async () => {
    // Reported by review: the carry read the reviewer's severity from the candidates.
    const { dir, base, first, previousReport } = await firstReview();
    for (const candidate of previousReport.review.candidates) candidate.severity = "minor";
    previousReport.findings = previousReport.findings.map((f) => ({ ...f, severity: f.file === A ? "critical" : f.severity }));
    const head = await commit(dir, { "src/c.ts": "c\n" });
    const { report } = await review({ repo: dir, base, head, previousReport }, { review: () => [], verify: CONFIRM });
    expect(report.incremental?.previousHead).toBe(first);
    expect(report.findings.find((f) => f.file === A)?.severity).toBe("critical");
    expect(report.findings.find((f) => f.file !== A)?.severity).toBe("minor");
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
    await expectFull("previous_revision_unavailable", { previousReport: { ...previousReport, head: "1".repeat(40) } });
    await expectFull("previous_revision_unavailable", { previousReport: { ...previousReport, base: "1".repeat(40) } });
    // DeepSeek was due but the plan guard skipped it: let it catch up.
    const { review: body } = previousReport;
    await expectFull("second_pass_skipped", {
      previousReport: {
        ...previousReport,
        review: { ...body, routing: { ...body.routing, secondPassSkipped: "plan:deep_cutoff" } },
      },
    });
    await expectFull("too_many_candidates", {
      previousReport: {
        ...previousReport,
        review: { ...body, candidates: Array.from({ length: MAX_CARRIED + 1 }, () => finding(A, 2)) },
      },
    });
    // Malformed reports, whatever is missing.
    for (const broken of [
      { review: undefined }, { review: { ...body, candidates: null } }, { review: { ...body, candidates: [{}] } },
      { verification: undefined }, { verification: { verdicts: [null] } },
      { coverage: { contract: previousReport.coverage!.contract, files: 3 } },
    ]) {
      await expectFull("invalid_report", { previousReport: { ...previousReport, ...broken } as unknown as ReviewReport });
    }
    // b.ts leaves the diff, which may break a.ts.
    await expectFull("change_reverted", {}, await commit(dir, { [B]: null }));
  });

  test("a change of the reuse rules changes the contract", () => {
    expect(contractOf(["a"])).toBe(contractOf(["a"], SCOPE_VERSION));
    expect(contractOf(["a"], SCOPE_VERSION + 1)).not.toBe(contractOf(["a"]));
  });

  test("a push without any added line costs no review session", async () => {
    const { dir, base, first, previousReport } = await firstReview();
    const head = await commit(dir, { "base.ts": null });
    const { report, reviews, verifications } = await review({ repo: dir, base, head, previousReport }, { verify: CONFIRM });
    expect(reviews).toHaveLength(0);
    // Earlier findings may depend on the deleted file: they are verified again.
    expect(verifications).toHaveLength(2);
    expect(report.incremental).toEqual({
      previousHead: first, mode: "incremental", reusedFiles: ["old.ts", A, B], carriedFindings: 2,
      unanchoredFiles: ["base.ts"],
    });
    expect(report.coverage!.files).toEqual(["old.ts", A, B]);

    // The next session that is paid for anyway is shown the deletion.
    const next = await commit(dir, { "src/c.ts": "c\n" });
    const second = await review({ repo: dir, base, head: next, previousReport: report }, { verify: CONFIRM });
    expect(promptDiff(second.reviews[0]!)).toContain("deleted file mode");
    expect(second.report.coverage!.files).toContain("base.ts");
  });

  test("a binary push is named, and a deleted file with a finding is read again in full", async () => {
    const { dir, base, previousReport } = await firstReview();
    const binary = await commit(dir, { "logo.bin": "\0\u0001" });
    const { report, reviews } = await review({ repo: dir, base, head: binary, previousReport }, { verify: CONFIRM });
    expect(reviews).toHaveLength(0);
    expect(report.incremental).toMatchObject({ mode: "incremental", unanchoredFiles: ["logo.bin"] });

    // old.ts carries an earlier candidate and is deleted by this push.
    const repo = await makeRepo({ "x.ts": "1\n", "y.ts": "1\n" }, { "x.ts": "1\n2\n", "y.ts": "1\n2\n" });
    const { report: earlier } = await review({ repo: repo.dir, base: repo.base, head: repo.head }, {
      review: () => [finding("x.ts", 2)], verify: CONFIRM,
    });
    const deleted = await commit(repo.dir, { "x.ts": null });
    const again = await review({ repo: repo.dir, base: repo.base, head: deleted, previousReport: earlier }, {});
    expect(again.report.incremental).toMatchObject({ mode: "full", reason: "finding_affected" });
    expect(again.reviews).toHaveLength(1);
  });

  test("an oversized lock file alone is omitted and earlier findings are still verified", async () => {
    const { dir, base, previousReport } = await firstReview();
    const head = await commit(dir, { "bun.lock": bulk("lock", MAX_SESSION_DIFF_CHARS + 1000) });
    const { report, reviews, verifications } = await review({ repo: dir, base, head, previousReport }, { verify: CONFIRM });
    expect(report.status).toBe("ok");
    expect(reviews).toHaveLength(0);
    expect(verifications).toHaveLength(2);
    expect(report.diff.omitted).toEqual(["bun.lock"]);
    expect(report.incremental).toMatchObject({ mode: "incremental", reusedFiles: ["old.ts", A, B] });
    expect(report.coverage!.files).toEqual(["old.ts", A, B]);
    // The same push in a full review is still refused.
    const alone = await makeRepo({}, { "bun.lock": bulk("lock", MAX_SESSION_DIFF_CHARS + 1000) });
    const refused = await review({ repo: alone.dir, base: alone.base, head: alone.head }, {});
    expect(refused.report.errorCode).toBe("diff_too_large");
  });

  test("deletions beside an oversized lock file are named as unread", async () => {
    const { dir, base, previousReport } = await firstReview();
    const head = await commit(dir, { "bun.lock": bulk("lock", MAX_SESSION_DIFF_CHARS + 1000), "base.ts": null });
    const { report, reviews } = await review({ repo: dir, base, head, previousReport }, { verify: CONFIRM });
    expect(report.status).toBe("ok");
    expect(reviews).toHaveLength(0);
    expect(report.diff.omitted).toEqual(["bun.lock"]);
    expect(report.incremental).toMatchObject({ mode: "incremental", unanchoredFiles: ["base.ts"] });
    expect(report.coverage!.files).not.toContain("base.ts");
    expect(unreviewedFiles(report).map((g) => g.files)).toEqual([["bun.lock"], ["base.ts"]]);
  });

  test("rejected and unverified candidates are verified again, after the findings", async () => {
    const { dir, base, head: first } = await makeRepo({}, { [A]: lines("a"), [B]: lines("b") });
    const outcome: Record<string, string> = { [`${A}:1`]: "reject", [`${A}:2`]: "unverified", [`${B}:3`]: "confirm" };
    const { report: previousReport } = await review({ repo: dir, base, head: first }, {
      review: () => [finding(A, 1), finding(A, 2), finding(B, 3)],
      verify: ({ finding: f }) => [{
        file: f!.file, line: f!.line, verdict: outcome[`${f!.file}:${f!.line}`], evidence: "direct", reason: "first",
      }],
    });
    expect(previousReport.findings).toHaveLength(1);
    // Another file makes the rejected case reachable.
    const head = await commit(dir, { "src/c.ts": "c\n" });
    const { report, verifications } = await review({ repo: dir, base, head, previousReport }, { verify: CONFIRM });
    expect(verifications.map((r) => `${r.finding!.file}:${r.finding!.line}`)).toEqual([`${B}:3`, `${A}:2`, `${A}:1`]);
    expect(report.findings).toHaveLength(3);
    // Only the earlier finding was already reported: the other two are new.
    expect(report.findings.map((f) => f.carriedFrom)).toEqual([first, undefined, undefined]);
  });

  test("kept findings leave verification slots to new ones", async () => {
    const found = [1, 2, 3, 4].map((line) => finding(A, line));
    const { dir, base, previousReport } = await firstReview({ maxFindings: 4 }, found);
    const head = await commit(dir, { "src/c.ts": "1\n2\n3\n" });
    const fresh = [1, 2, 3].map((line) => finding("src/c.ts", line));
    const run = (review_: FakeBehavior["review"], from = previousReport, at = head) =>
      review({ repo: dir, base, head: at, previousReport: from, maxFindings: 4 }, { review: review_, verify: CONFIRM });
    const { report, reviews, verifications } = await run(() => fresh);
    expect(reviews[0]!.prompt).toContain("at most 2.");
    expect(verifications).toHaveLength(4);
    expect(report.findings.map((f) => `${f.file}:${f.line}`)).toEqual([`${A}:1`, `${A}:2`, "src/c.ts:1", "src/c.ts:2"]);
    expect(report.review.dropped).toEqual([`${A}:3`, `${A}:4`, "src/c.ts:3"]);
    // Unused slots go back to the earlier findings.
    expect((await run(() => [])).report.findings).toHaveLength(4);
    // Nothing is lost: candidates without a verdict wait for the next push.
    const next = await commit(dir, { "src/d.ts": "d\n" });
    expect((await run(() => [], report, next)).report.incremental?.carriedFindings).toBe(7);
  });

  test("full slots in an incremental review defer the next batches", async () => {
    const { dir, base, previousReport } = await firstReview({ maxFindings: 2 }, [finding(A, 1), finding(A, 2)]);
    const head = await commit(dir, { "src/c.ts": bulk("c", 250_000), "src/d.ts": bulk("d", 250_000) });
    const { report, reviews, verifications } = await review({ repo: dir, base, head, previousReport, maxFindings: 2 }, {
      review: () => [finding("src/c.ts", 1)], verify: CONFIRM,
    });
    expect(reviews).toHaveLength(1);
    expect(verifications).toHaveLength(2);
    expect(report.diff.deferred).toEqual(["src/d.ts"]);
    expect(report.coverage!.files).not.toContain("src/d.ts");
  });

  describe("with a new merge base", () => {
    /** main moves on, then the pull request is replayed on it with the same content. */
    async function rebased(upstream: Record<string, string | null>, own: Record<string, string | null> = {}) {
      const before = await firstReview();
      const pull = { [A]: lines("a"), [B]: lines("b"), "old.ts": null };
      git(before.dir, "switch", "-q", "-C", "main", before.base);
      const base = await commit(before.dir, upstream);
      const head = await commit(before.dir, { ...pull, ...own });
      return { ...before, base, head };
    }

    test("files identical at both bases and both heads are reused", async () => {
      const { dir, base, head, previousReport } = await rebased({ "base.ts": "moved\n", "main.ts": "m\n" }, { "src/c.ts": "c\n" });
      expect(previousReport.base).not.toBe(base);
      const { report, reviews } = await review({ repo: dir, base, head, previousReport }, { verify: CONFIRM });
      expect(report.incremental).toMatchObject({ mode: "incremental", reusedFiles: ["old.ts", A, B], carriedFindings: 2 });
      expect(parseDiff(promptDiff(reviews[0]!)).files).toEqual(["src/c.ts"]);
      expect(report.findings).toHaveLength(2);
      // The report says what the reused files were not checked against.
      expect(report.incremental!.baseChanges).toEqual({ count: 2, files: ["base.ts", "main.ts"] });
    });

    test("no session at all with a moved base becomes a full review", async () => {
      // Nothing new, a deletion only, then an oversized lock file only.
      const pushes: Record<string, string | null>[] = [
        {}, { "k.ts": null }, { "bun.lock": bulk("lock", MAX_SESSION_DIFF_CHARS + 1000) },
      ];
      for (const own of pushes) {
        const { dir, base, head, first, previousReport } = await rebased({ "base.ts": "moved\n", "k.ts": "k\n" }, own);
        const { report, reviews } = await review({ repo: dir, base, head, previousReport }, {});
        expect(report.status).toBe("ok");
        expect(reviews).toHaveLength(1);
        expect(parseDiff(promptDiff(reviews[0]!)).files).toEqual([A, B]);
        expect(report.incremental).toMatchObject({
          previousHead: first, mode: "full", reason: "base_moved", reusedFiles: [], carriedFindings: 0,
        });
        expect(report.incremental!.baseChanges!.files).toContain("base.ts");
        expect(report.coverage!.files).toEqual(expect.arrayContaining(["old.ts", A, B]));
        // The deletion was shown this time, so it is covered.
        expect(report.coverage!.files.includes("k.ts")).toBe(own["k.ts"] === null);
      }
    });

    test("a commit on the base without any content change still costs no session", async () => {
      const { dir, base, head, previousReport } = await rebased({});
      const { report, reviews, verifications } = await review({ repo: dir, base, head, previousReport }, { verify: CONFIRM });
      expect(previousReport.base).not.toBe(base);
      expect(reviews).toHaveLength(0);
      expect(verifications).toHaveLength(2);
      expect(report.incremental).toMatchObject({ mode: "incremental" });
      expect(report.incremental!.baseChanges).toBeUndefined();
    });

    test("a caller broken by a signature changed on the base branch is read again", async () => {
      const foo = (type: string) => `export function foo(id: ${type}) {\n  return id;\n}\n`;
      const caller = 'import { foo } from "./foo";\nexport const value = foo(1);\n';
      const { dir, base: oldBase, head: first } = await makeRepo({ "foo.ts": foo("number") }, { "foo.ts": foo("number"), "caller.ts": caller });
      const { report: previousReport } = await review({ repo: dir, base: oldBase, head: first }, {});
      expect(previousReport.findings).toEqual([]);

      git(dir, "switch", "-q", "-C", "main", oldBase);
      const base = await commit(dir, { "foo.ts": foo("string") });
      const head = await commit(dir, { "caller.ts": caller });
      const { report } = await review({ repo: dir, base, head, previousReport }, {
        // The reviewer sees the unchanged caller, and the new signature in the snapshot.
        review: (req) => {
          const snapshot = JSON.parse(readFileSync(join(req.workDir, "snapshot.json"), "utf8"));
          return promptDiff(req).includes("+export const value = foo(1);") && snapshot.files["foo.ts"].includes("id: string")
            ? [finding("caller.ts", 2)] : [];
        },
        verify: CONFIRM,
      });
      expect(report.incremental).toMatchObject({
        mode: "full", reason: "base_moved", baseChanges: { count: 1, files: ["foo.ts"] },
      });
      expect(report.findings.map((f) => `${f.file}:${f.line}`)).toEqual(["caller.ts:2"]);
    });

    test("a file whose base content changed is read again even with the same head content", async () => {
      const { dir, base, head, previousReport } = await rebased({ [A]: "a1\na2\n" });
      const { report, reviews } = await review({ repo: dir, base, head, previousReport }, { verify: CONFIRM });
      expect(report.incremental).toMatchObject({ mode: "incremental", reusedFiles: ["old.ts", B] });
      expect(parseDiff(promptDiff(reviews[0]!)).files).toEqual([A]);
      // a.ts:2 is no longer an added line, so its finding cannot be published.
      expect(report.findings.map((f) => f.file)).toEqual([B]);
    });

    test("dropping a change of the pull request while rebasing means a full review", async () => {
      const { dir, base, head, previousReport } = await rebased({ "main.ts": "m\n" }, { [B]: null });
      const { report } = await review({ repo: dir, base, head, previousReport }, {});
      expect(report.incremental).toMatchObject({ mode: "full", reason: "change_reverted" });
    });

    test("a file shown differently because of a rename is read again", async () => {
      const text = Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join("");
      const { dir, base, head: first } = await makeRepo({ "x.ts": text, "k.ts": "k\n" }, { "y.ts": text + "more\n", "k.ts": "k\n" });
      const { report: previousReport } = await review({ repo: dir, base, head: first }, {});
      // y.ts keeps its content, but it is now a new file instead of a renamed one.
      const head = await commit(dir, { "x.ts": text + "again\n" });
      const { report, reviews } = await review({ repo: dir, base, head, previousReport }, {});
      expect(report.incremental).toMatchObject({ mode: "incremental", reusedFiles: [] });
      expect(parseDiff(promptDiff(reviews[0]!)).files).toContain("y.ts");
    });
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

  test("the latest report wins, the deep one on a tie, failed and unreadable ones are ignored", async () => {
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
    await utimes(join(dir, `7-${head}-deep.json`), 2_000, 2_000);
    await utimes(join(dir, `7-${head}.json`), 1_000, 1_000);
    expect((await loadSavedReport(dir, 7, head))?.model).toBe("deep");
    // Reported by review: a rerun after a deep review writes the newer report.
    await utimes(join(dir, `7-${head}.json`), 3_000, 3_000);
    expect((await loadSavedReport(dir, 7, head))?.model).toBe("simple");
    await utimes(join(dir, `7-${head}.json`), 2_000, 2_000);
    expect((await loadSavedReport(dir, 7, head))?.model).toBe("deep");
    await save("-deep", { status: "error", head });
    await save("", { status: "ok", head: "b".repeat(40) });
    expect(await loadSavedReport(dir, 7, head)).toBeNull();
  });
});
