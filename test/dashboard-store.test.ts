import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DashboardStore } from "../src/dashboard/store.ts";
import { reviewId, entryFromReport, findingKey, resolveTokensByModel } from "../src/dashboard/types.ts";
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

describe("resolveTokensByModel", () => {
  function makeEntry(overrides: {
    model?: string;
    verifyModel?: string;
    passes?: { model: string; inspections: number; submissions: number }[];
    tokens?: { total: number; cached: number; mistral: number; deepseek: number; glm: number; byModel?: Record<string, number> } | null;
  }) {
    return {
      id: "test:repo-" + "a".repeat(12) + "-" + "b".repeat(12) + "-auto",
      source: "import" as const,
      repo: "test",
      base: "a".repeat(40),
      head: "b".repeat(40),
      status: "ok" as const,
      model: overrides.model ?? "mistral-5-0-flash",
      verifyModel: overrides.verifyModel ?? "zai-glm-5-3",
      reviewedAt: "2026-01-01T00:00:00Z",
      durationSeconds: null,
      tokens: overrides.tokens ?? null,
      diff: { files: 1, addedLines: 10, changedLines: 10 },
      routing: { deep: false, secondPass: null },
      passes: overrides.passes ?? [{ model: "mistral-5-0-flash", inspections: 5, submissions: 1 }],
      summary: { candidates: 1, confirmed: 1, risks: 0, rejected: 0, errors: 0 },
      reportPath: null,
    };
  }

  test("returns empty for entry without tokens", () => {
    const result = resolveTokensByModel(makeEntry({ tokens: null }));
    expect(result.byModel.size).toBe(0);
    expect(result.unattributed).toBe(0);
    expect(result.complete).toBe(true);
  });

  test("uses byModel directly when present", () => {
    const result = resolveTokensByModel(makeEntry({
      tokens: {
        total: 1000, cached: 0, mistral: 700, deepseek: 200, glm: 100,
        byModel: { "mistral-5-0-flash": 700, "deepseek-v4-1-flash-1017": 200, "zai-glm-5-3": 100 },
      },
    }));
    expect(result.byModel.get("mistral-5-0-flash")).toBe(700);
    expect(result.byModel.get("deepseek-v4-1-flash-1017")).toBe(200);
    expect(result.byModel.get("zai-glm-5-3")).toBe(100);
    expect(result.unattributed).toBe(0);
    expect(result.complete).toBe(true);
  });

  test("byModel with partial attribution reports unattributed remainder", () => {
    const result = resolveTokensByModel(makeEntry({
      tokens: {
        total: 1000, cached: 0, mistral: 700, deepseek: 0, glm: 300,
        byModel: { "mistral-5-0-flash": 700 },
      },
    }));
    expect(result.byModel.get("mistral-5-0-flash")).toBe(700);
    expect(result.unattributed).toBe(300);
    expect(result.complete).toBe(false);
  });

  test("resolves family aggregates to unique model IDs (single pass)", () => {
    // Historical entry: no byModel, one Mistral pass, GLM verifier.
    const result = resolveTokensByModel(makeEntry({
      tokens: { total: 101086, cached: 0, mistral: 67052, deepseek: 0, glm: 34034 },
    }));
    expect(result.byModel.get("mistral-5-0-flash")).toBe(67052);
    expect(result.byModel.get("zai-glm-5-3")).toBe(34034);
    expect(result.unattributed).toBe(0);
    expect(result.complete).toBe(true);
  });

  test("resolves deep pass with DeepSeek second pass", () => {
    const result = resolveTokensByModel(makeEntry({
      passes: [
        { model: "mistral-5-0-flash", inspections: 19, submissions: 1 },
        { model: "deepseek-v4-1-flash-1017", inspections: 13, submissions: 1 },
      ],
      tokens: { total: 132416, cached: 0, mistral: 86109, deepseek: 37968, glm: 8339 },
    }));
    expect(result.byModel.get("mistral-5-0-flash")).toBe(86109);
    expect(result.byModel.get("deepseek-v4-1-flash-1017")).toBe(37968);
    expect(result.byModel.get("zai-glm-5-3")).toBe(8339);
    expect(result.unattributed).toBe(0);
    expect(result.complete).toBe(true);
  });

  test("does not assume second pass is DeepSeek", () => {
    // Second pass with another Mistral model: deepseek family has no matching
    // ID, so deepseek tokens stay unattributed.
    const result = resolveTokensByModel(makeEntry({
      passes: [
        { model: "mistral-5-0-flash", inspections: 10, submissions: 1 },
        { model: "mistral-large-4-0", inspections: 8, submissions: 1 },
      ],
      tokens: { total: 5000, cached: 0, mistral: 3000, deepseek: 1500, glm: 500 },
    }));
    // Two Mistral IDs → mistral family is ambiguous → unattributed.
    // deepseek family has no matching ID → unattributed.
    // glm family has one ID → attributed.
    expect(result.byModel.get("zai-glm-5-3")).toBe(500);
    expect(result.unattributed).toBe(4500);
    expect(result.complete).toBe(false);
  });

  test("ambiguous family (multiple IDs) stays unattributed", () => {
    const result = resolveTokensByModel(makeEntry({
      model: "mistral-5-0-flash",
      verifyModel: "mistral-large-4-0",
      passes: [{ model: "mistral-5-0-flash", inspections: 5, submissions: 1 }],
      tokens: { total: 1000, cached: 0, mistral: 800, deepseek: 0, glm: 200 },
    }));
    // Two Mistral-family IDs (model + verifyModel) → ambiguous.
    expect(result.byModel.size).toBe(0);
    expect(result.unattributed).toBe(1000);
    expect(result.complete).toBe(false);
  });

  test("zero tokens is a valid complete measurement", () => {
    const result = resolveTokensByModel(makeEntry({
      tokens: { total: 0, cached: 0, mistral: 0, deepseek: 0, glm: 0 },
    }));
    expect(result.byModel.size).toBe(0);
    expect(result.unattributed).toBe(0);
    expect(result.complete).toBe(true);
  });

  test("aggregates the 7 reference entries to expected totals", () => {
    // Mirrors the selective-20261221 batch: 7 entries, no byModel field.
    const entries = [
      makeEntry({ tokens: { total: 101086, cached: 0, mistral: 67052, deepseek: 0, glm: 34034 } }),
      makeEntry({ tokens: { total: 54220, cached: 0, mistral: 46906, deepseek: 0, glm: 7314 } }),
      makeEntry({ tokens: { total: 173445, cached: 0, mistral: 118263, deepseek: 0, glm: 55182 } }),
      makeEntry({ tokens: { total: 52629, cached: 0, mistral: 33914, deepseek: 0, glm: 18715 } }),
      makeEntry({ tokens: { total: 30586, cached: 0, mistral: 30586, deepseek: 0, glm: 0 } }),
      makeEntry({ tokens: { total: 125225, cached: 0, mistral: 75980, deepseek: 0, glm: 49245 } }),
      makeEntry({
        passes: [
          { model: "mistral-5-0-flash", inspections: 19, submissions: 1 },
          { model: "deepseek-v4-1-flash-1017", inspections: 13, submissions: 1 },
        ],
        tokens: { total: 132416, cached: 0, mistral: 86109, deepseek: 37968, glm: 8339 },
      }),
    ];

    const agg = new Map<string, number>();
    let unattributed = 0;
    for (const e of entries) {
      const r = resolveTokensByModel(e);
      for (const [id, count] of r.byModel) agg.set(id, (agg.get(id) ?? 0) + count);
      unattributed += r.unattributed;
    }

    expect(agg.get("mistral-5-0-flash")).toBe(458810);
    expect(agg.get("deepseek-v4-1-flash-1017")).toBe(37968);
    expect(agg.get("zai-glm-5-3")).toBe(172829);
    expect(unattributed).toBe(0);
    const total = [...agg.values()].reduce((a, b) => a + b, 0);
    expect(total).toBe(669607);
  });
});
