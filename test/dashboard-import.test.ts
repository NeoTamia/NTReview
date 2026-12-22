import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DashboardStore } from "../src/dashboard/store.ts";
import { importResultsFile, importGithubCache, importSingleReport } from "../src/dashboard/import.ts";
import type { ReviewReport } from "../src/pipeline.ts";

let dir: string;
let store: DashboardStore;
let sourceDir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ntreview-import-test-"));
  store = new DashboardStore(join(dir, "dashboard"));
  sourceDir = join(dir, "source");
  await mkdir(sourceDir, { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function makeReport(head: string, base: string): ReviewReport {
  return {
    status: "ok",
    repo: "test-repo",
    base,
    head,
    model: "mistral-5-0-flash",
    verifyModel: "zai-glm-5-3",
    diff: { files: ["src/a.ts"], addedLines: 10, truncated: false, chars: 500 },
    snapshot: { files: 5, bytes: 1000, skipped: [] },
    review: {
      routing: { deep: false, changedLines: 10, secondPass: null },
      tests: [],
      passes: [{ model: "mistral-5-0-flash", inspections: 5, submissions: 1 }],
      candidates: [{ file: "src/a.ts", line: 3, problem: "p", example: "e", suggestion: "s" }],
      invalid: [],
      inspections: [],
      droppedByCap: 0,
    },
    compatibilityRisks: [],
    verification: { verdicts: [], attempted: 1, confirmed: 1, rejected: 0, errors: [] },
    findings: [{ file: "src/a.ts", line: 3, problem: "p", example: "e", suggestion: "s", verification: "v" }],
  };
}

describe("importResultsFile", () => {
  test("imports runs from results.json with timing sidecar", async () => {
    const head = "b".repeat(40);
    const base = "a".repeat(40);
    const reportPath = join(sourceDir, "run1.json");
    await writeFile(reportPath, JSON.stringify(makeReport(head, base)));
    await writeFile(
      join(sourceDir, "run1.timing.json"),
      JSON.stringify({ start: 1000, end: 1222.3, elapsed: 222.3, code: 0 }),
    );
    await writeFile(
      join(sourceDir, "results.json"),
      JSON.stringify({
        runs: [
          {
            id: "run1",
            repo: "test-repo",
            number: 1,
            base,
            head,
            deep: false,
            seconds: 222.3,
            tokens: 1000,
            report: reportPath,
          },
        ],
      }),
    );

    const result = await importResultsFile({ sourceDir, store });
    expect(result.imported).toBe(1);
    expect(result.errors.length).toBe(0);

    const reviews = await store.listReviews();
    expect(reviews.length).toBe(1);
    expect(reviews[0]!.durationSeconds).toBe(222.3);
    expect(reviews[0]!.tokens?.total).toBe(1000);
    // reviewedAt should come from timing.end, not import time
    expect(reviews[0]!.reviewedAt).toBe(new Date(1222.3 * 1000).toISOString());
  });

  test("retains exact usage IDs and measured zeros without assigning other models to Mistral", async () => {
    await writeFile(join(sourceDir, "report.json"), JSON.stringify(makeReport("b".repeat(40), "a".repeat(40))));
    await writeFile(join(sourceDir, "results.json"), JSON.stringify({ runs: [{ id: "run", report: "report.json" }] }));
    await writeFile(join(sourceDir, "usage.json"), JSON.stringify({ run: [
      { model: "future-model", total: 250, cached: 200 },
      { model: "future-model", total: 30, cached: 20 },
      { model: "zai-glm-5-3", total: 12, cached: 12 },
      { model: "mistral-5-0-flash", total: 0, cached: 0 },
    ] }));
    await importResultsFile({ sourceDir, store });
    const [review] = await store.listReviews();
    expect(review!.tokens).toEqual({
      total: 60, cached: 232, mistral: 0, deepseek: 0, glm: 0,
      byModel: { "future-model": 60, "zai-glm-5-3": 0, "mistral-5-0-flash": 0 },
    });
  });

  test("rejects report paths escaping the import directory", async () => {
    const outsidePath = join(dir, "outside.json");
    await writeFile(outsidePath, JSON.stringify(makeReport("b".repeat(40), "a".repeat(40))));
    await writeFile(
      join(sourceDir, "results.json"),
      JSON.stringify({
        runs: [{ id: "evil", repo: "test", report: outsidePath }],
      }),
    );

    const result = await importResultsFile({ sourceDir, store });
    expect(result.imported).toBe(0);
    expect(result.errors.length).toBe(1);
    expect(result.errors[0]!.reason).toContain("escapes");
  });

  test("rejects symlinks escaping the import directory", async () => {
    const outsidePath = join(dir, "outside.json");
    await writeFile(outsidePath, JSON.stringify(makeReport("b".repeat(40), "a".repeat(40))));
    const linkPath = join(sourceDir, "link.json");
    await symlink(outsidePath, linkPath);
    await writeFile(
      join(sourceDir, "results.json"),
      JSON.stringify({
        runs: [{ id: "link", repo: "test", report: linkPath }],
      }),
    );

    const result = await importResultsFile({ sourceDir, store });
    expect(result.imported).toBe(0);
    expect(result.errors.length).toBe(1);
  });

  test("re-import is idempotent (same ids, no duplicates)", async () => {
    const head = "b".repeat(40);
    const base = "a".repeat(40);
    const reportPath = join(sourceDir, "run1.json");
    await writeFile(reportPath, JSON.stringify(makeReport(head, base)));
    await writeFile(
      join(sourceDir, "results.json"),
      JSON.stringify({
        runs: [{ id: "run1", repo: "test-repo", number: 1, base, head, report: reportPath }],
      }),
    );

    const r1 = await importResultsFile({ sourceDir, store });
    const r2 = await importResultsFile({ sourceDir, store });
    expect(r1.imported).toBe(1);
    expect(r2.imported).toBe(1);

    const reviews = await store.listReviews();
    expect(reviews.length).toBe(1);
  });

  test("retains batch mode for legacy and automatic second passes", async () => {
    const report = makeReport("b".repeat(40), "a".repeat(40));
    report.review.routing.secondPass = "complex";
    await writeFile(join(sourceDir, "auto.json"), JSON.stringify(report));
    await writeFile(join(sourceDir, "old.json"), JSON.stringify({ ...report, review: {} }));
    await writeFile(join(sourceDir, "results.json"), JSON.stringify({ runs: [
      { deep: false, report: "auto.json" },
      { deep: true, report: "old.json" },
    ] }));
    await importResultsFile({ sourceDir, store });
    const entries = await store.listReviews();
    expect(entries).toHaveLength(2);
    expect(entries.find(e => e.id.endsWith("-deep"))?.routing.deep).toBe(true);
    expect(entries.find(e => e.id.endsWith("-auto"))?.routing.secondPass).toBe("complex");
    expect(entries[0]!.reportPath).not.toBe(entries[1]!.reportPath);
  });

  test("distinguishes auto and deep on same SHAs", async () => {
    const head = "b".repeat(40);
    const base = "a".repeat(40);
    const autoPath = join(sourceDir, "auto.json");
    const deepPath = join(sourceDir, "deep.json");
    await writeFile(autoPath, JSON.stringify(makeReport(head, base)));
    const deepReport = makeReport(head, base);
    deepReport.review.routing = { deep: true, changedLines: 10, secondPass: "manual" };
    await writeFile(deepPath, JSON.stringify(deepReport));
    await writeFile(
      join(sourceDir, "results.json"),
      JSON.stringify({
        runs: [
          { id: "auto", repo: "test", number: 49, base, head, deep: false, report: autoPath },
          { id: "deep", repo: "test", number: 49, base, head, deep: true, report: deepPath },
        ],
      }),
    );

    const result = await importResultsFile({ sourceDir, store });
    expect(result.imported).toBe(2);

    const reviews = await store.listReviews();
    expect(reviews.length).toBe(2);
    const ids = reviews.map((r) => r.id);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids.some((id) => id.endsWith("-auto"))).toBe(true);
    expect(ids.some((id) => id.endsWith("-deep"))).toBe(true);
  });

  test("tolerates old reports without review.routing", async () => {
    const head = "b".repeat(40);
    const base = "a".repeat(40);
    const report = makeReport(head, base);
    delete (report.review as any).routing;
    const reportPath = join(sourceDir, "old.json");
    await writeFile(reportPath, JSON.stringify(report));
    await writeFile(
      join(sourceDir, "results.json"),
      JSON.stringify({
        runs: [{ id: "old", repo: "test", base, head, report: reportPath }],
      }),
    );

    const result = await importResultsFile({ sourceDir, store });
    expect(result.imported).toBe(1);
    expect(result.errors.length).toBe(0);

    const reviews = await store.listReviews();
    expect(reviews[0]!.routing.deep).toBe(false);
    expect(reviews[0]!.diff.changedLines).toBe(0);
  });
});

describe("importGithubCache", () => {
  test("imports reports from cache directory layout", async () => {
    const cacheDir = join(dir, "cache");
    const repoDir = join(cacheDir, "reports", "myorg", "myrepo");
    await mkdir(repoDir, { recursive: true });
    const head = "b".repeat(40);
    const base = "a".repeat(40);
    await writeFile(
      join(repoDir, `42-${head}.json`),
      JSON.stringify(makeReport(head, base)),
    );

    const result = await importGithubCache({ cacheDir, store });
    expect(result.imported).toBe(1);

    const reviews = await store.listReviews();
    expect(reviews.length).toBe(1);
    expect(reviews[0]!.source).toBe("github");
    expect(reviews[0]!.repo).toBe("myorg/myrepo");
    expect(reviews[0]!.prNumber).toBe(42);
    expect(reviews[0]!.url).toBe("https://github.com/myorg/myrepo/pull/42");
    expect(reviews[0]!.durationSeconds).toBeNull();
    await writeFile(join(repoDir, `42-${head}.timing.json`), JSON.stringify({ elapsed: 33, end: 1000 }));
    await importGithubCache({ cacheDir, store });
    const updated = await store.listReviews();
    expect(updated).toHaveLength(1);
    expect(updated[0]!.durationSeconds).toBe(33);
    expect(updated[0]!.reviewedAt).toBe(new Date(1000000).toISOString());
  });

  test("distinguishes deep suffix in filename", async () => {
    const cacheDir = join(dir, "cache");
    const repoDir = join(cacheDir, "reports", "myorg", "myrepo");
    await mkdir(repoDir, { recursive: true });
    const head = "b".repeat(40);
    const base = "a".repeat(40);
    await writeFile(join(repoDir, `42-${head}.json`), JSON.stringify(makeReport(head, base)));
    await writeFile(join(repoDir, `42-${head}-deep.json`), JSON.stringify(makeReport(head, base)));

    const result = await importGithubCache({ cacheDir, store });
    expect(result.imported).toBe(2);

    const reviews = await store.listReviews();
    expect(reviews.length).toBe(2);
    expect(reviews.some((r) => r.routing.deep)).toBe(true);
    expect(reviews.some((r) => !r.routing.deep)).toBe(true);
  });

  test("skips unrecognized filenames", async () => {
    const cacheDir = join(dir, "cache");
    const repoDir = join(cacheDir, "reports", "myorg", "myrepo");
    await mkdir(repoDir, { recursive: true });
    await writeFile(join(repoDir, "random.txt"), "hello");
    await writeFile(join(repoDir, "not-a-report.json"), "{}");

    const result = await importGithubCache({ cacheDir, store });
    expect(result.imported).toBe(0);
    expect(result.skipped.length).toBe(2);
  });
});

describe("importSingleReport", () => {
  test("imports a single report file", async () => {
    const head = "b".repeat(40);
    const base = "a".repeat(40);
    const reportPath = join(dir, "single.json");
    await writeFile(reportPath, JSON.stringify(makeReport(head, base)));

    const result = await importSingleReport({ reportPath, store, repo: "my-repo" });
    expect(result.imported).toBe(1);

    const reviews = await store.listReviews();
    expect(reviews.length).toBe(1);
    expect(reviews[0]!.repo).toBe("my-repo");
    expect(reviews[0]!.source).toBe("cli");
  });
});
