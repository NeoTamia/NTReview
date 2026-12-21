import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DashboardStore } from "../src/dashboard/store.ts";
import { reviewId, entryFromReport, findingKey } from "../src/dashboard/types.ts";
import type { ReviewReport } from "../src/pipeline.ts";

let dir: string;
let store: DashboardStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ntreview-dash-test-"));
  store = new DashboardStore(dir);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function makeReport(overrides: Partial<ReviewReport> = {}): ReviewReport {
  return {
    status: "ok",
    repo: "test-repo",
    base: "a".repeat(40),
    head: "b".repeat(40),
    model: "mistral-5-0-flash",
    verifyModel: "zai-glm-5-3",
    diff: { files: ["src/a.ts"], addedLines: 10, truncated: false, chars: 500 },
    snapshot: { files: 5, bytes: 1000, skipped: [] },
    review: {
      routing: { deep: false, changedLines: 10, secondPass: null },
      tests: [],
      passes: [{ model: "mistral-5-0-flash", inspections: 5, submissions: 1 }],
      candidates: [
        { file: "src/a.ts", line: 3, problem: "p", example: "e", suggestion: "s" },
      ],
      invalid: [],
      inspections: [],
      droppedByCap: 0,
    },
    compatibilityRisks: [],
    verification: { verdicts: [], attempted: 1, confirmed: 1, rejected: 0, errors: [] },
    findings: [
      {
        file: "src/a.ts",
        line: 3,
        problem: "p",
        example: "e",
        suggestion: "s",
        verification: "v",
      },
    ],
    ...overrides,
  };
}

describe("reviewId", () => {
  test("distinguishes auto from deep on the same SHAs", () => {
    const base = "a".repeat(40);
    const head = "b".repeat(40);
    const auto = reviewId("import", "night-config", base, head, { prNumber: 49, deep: false });
    const deep = reviewId("import", "night-config", base, head, { prNumber: 49, deep: true });
    expect(auto).not.toBe(deep);
    expect(auto).toContain("-auto");
    expect(deep).toContain("-deep");
  });

  test("distinguishes different base SHAs", () => {
    const head = "b".repeat(40);
    const id1 = reviewId("import", "repo", "a".repeat(40), head, { prNumber: 1 });
    const id2 = reviewId("import", "repo", "c".repeat(40), head, { prNumber: 1 });
    expect(id1).not.toBe(id2);
  });

  test("sanitizes repo name", () => {
    const id = reviewId("cli", "org/repo-name", "a".repeat(40), "b".repeat(40));
    expect(id).not.toContain("/");
  });
});

describe("entryFromReport", () => {
  test("tolerates missing review.routing (old reports)", () => {
    const report = makeReport();
    // Simulate an old report without routing
    delete (report.review as any).routing;
    const entry = entryFromReport(report, {
      source: "import",
      repo: "test",
      reviewedAt: new Date().toISOString(),
    });
    expect(entry.routing.deep).toBe(false);
    expect(entry.routing.secondPass).toBeNull();
    expect(entry.diff.changedLines).toBe(0);
  });

  test("tolerates missing verification", () => {
    const report = makeReport();
    delete (report as any).verification;
    const entry = entryFromReport(report, {
      source: "import",
      repo: "test",
      reviewedAt: new Date().toISOString(),
    });
    expect(entry.summary.rejected).toBe(0);
    expect(entry.summary.errors).toBe(0);
  });

  test("computes summary from report fields", () => {
    const entry = entryFromReport(makeReport(), {
      source: "cli",
      repo: "test",
      reviewedAt: new Date().toISOString(),
    });
    expect(entry.summary.confirmed).toBe(1);
    expect(entry.summary.candidates).toBe(1);
    expect(entry.summary.risks).toBe(0);
  });
});

describe("DashboardStore", () => {
  test("upsert is idempotent", async () => {
    const entry = entryFromReport(makeReport(), {
      source: "import",
      repo: "test",
      reviewedAt: "2026-01-01T00:00:00Z",
    });
    await store.upsertReview(entry);
    await store.upsertReview(entry);
    await store.upsertReview(entry);
    const reviews = await store.listReviews();
    expect(reviews.length).toBe(1);
    expect(reviews[0]!.id).toBe(entry.id);
  });

  test("upsertReviews batch is idempotent", async () => {
    const e1 = entryFromReport(makeReport({ head: "b".repeat(40) }), {
      source: "import",
      repo: "test",
      reviewedAt: "2026-01-01T00:00:00Z",
    });
    const e2 = entryFromReport(makeReport({ head: "c".repeat(40) }), {
      source: "import",
      repo: "test",
      reviewedAt: "2026-01-02T00:00:00Z",
    });
    await store.upsertReviews([e1, e2]);
    await store.upsertReviews([e1, e2]);
    const reviews = await store.listReviews();
    expect(reviews.length).toBe(2);
  });

  test("concurrent annotations do not lose updates", async () => {
    const entry = entryFromReport(makeReport(), {
      source: "import",
      repo: "test",
      reviewedAt: "2026-01-01T00:00:00Z",
    });
    await store.upsertReview(entry);

    // Fire 10 concurrent annotations on different findings
    const promises = Array.from({ length: 10 }, (_, i) =>
      store.annotate(entry.id, `src/file${i}.ts`, i + 1, "false-positive", `note ${i}`),
    );
    await Promise.all(promises);

    const annotations = await store.listAnnotations(entry.id);
    expect(annotations.length).toBe(10);
  });

  test("annotate then cancel keeps audit trail", async () => {
    const entry = entryFromReport(makeReport(), {
      source: "import",
      repo: "test",
      reviewedAt: "2026-01-01T00:00:00Z",
    });
    await store.upsertReview(entry);

    const ann = await store.annotate(entry.id, "src/a.ts", 3, "false-positive", "not a bug");
    expect(ann.cancelledAt).toBeNull();

    const cancelled = await store.cancelAnnotation(ann.id);
    expect(cancelled).toBeDefined();
    expect(cancelled!.cancelledAt).not.toBeNull();

    // Active annotations should not include the cancelled one
    const active = await store.activeAnnotations(entry.id);
    expect(active.size).toBe(0);

    // But listAnnotations still returns it (audit trail)
    const all = await store.listAnnotations(entry.id);
    expect(all.length).toBe(1);
  });

  test("re-annotate same finding updates in place", async () => {
    const entry = entryFromReport(makeReport(), {
      source: "import",
      repo: "test",
      reviewedAt: "2026-01-01T00:00:00Z",
    });
    await store.upsertReview(entry);

    await store.annotate(entry.id, "src/a.ts", 3, "false-positive", "first");
    await store.annotate(entry.id, "src/a.ts", 3, "confirmed", "second");

    const annotations = await store.listAnnotations(entry.id);
    expect(annotations.length).toBe(1);
    expect(annotations[0]!.kind).toBe("confirmed");
    expect(annotations[0]!.note).toBe("second");
  });

  test("listReviews sorts by reviewedAt descending", async () => {
    const e1 = entryFromReport(makeReport({ head: "1".repeat(40) }), {
      source: "import",
      repo: "test",
      reviewedAt: "2026-01-01T00:00:00Z",
    });
    const e2 = entryFromReport(makeReport({ head: "2".repeat(40) }), {
      source: "import",
      repo: "test",
      reviewedAt: "2026-01-03T00:00:00Z",
    });
    const e3 = entryFromReport(makeReport({ head: "3".repeat(40) }), {
      source: "import",
      repo: "test",
      reviewedAt: "2026-01-02T00:00:00Z",
    });
    await store.upsertReviews([e1, e2, e3]);
    const reviews = await store.listReviews();
    expect(reviews[0]!.reviewedAt).toBe("2026-01-03T00:00:00Z");
    expect(reviews[2]!.reviewedAt).toBe("2026-01-01T00:00:00Z");
  });
});

describe("findingKey", () => {
  test("formats file:line", () => {
    expect(findingKey("src/a.ts", 42)).toBe("src/a.ts:42");
  });
});
