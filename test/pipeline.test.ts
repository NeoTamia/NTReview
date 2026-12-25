import { metering, QuotaExceededError } from "../src/metering.ts";
import { usageFromAcp, UsageMonitor } from "../src/usage.ts";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runReview } from "../src/pipeline.ts";
import { categorizeError } from "../src/github/queue.ts";
import { reviewFailure } from "../src/github/server.ts";
import type { ProviderSessionRequest } from "../src/provider.ts";
import { FakeProvider, LIMITS_BASE, LIMITS_HEAD, makeRepo, VALID_FINDING } from "./helpers.ts";

const SKILL = "SKILL TEXT FOR TESTS";

function factory(review: FakeProvider, verify: FakeProvider) {
  return (mode: "review" | "verify") => (mode === "review" ? review : verify);
}

describe("runReview pipeline", () => {
  test("keeps only confirmed findings on added lines, in separate sessions", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const bogus = { ...VALID_FINDING, line: 1 }; // context line, not added
    let capturedSnapshot: { files: Record<string, string>; changed: string[] } | null = null;
    const review = new FakeProvider({
      review: () => [VALID_FINDING, bogus, VALID_FINDING], // valid, mislocated, duplicate
      onSession: async (req: ProviderSessionRequest) => {
        if (req.mode === "review") {
          capturedSnapshot = JSON.parse(
            await readFile(join(req.workDir, "snapshot.json"), "utf8"),
          ) as { files: Record<string, string>; changed: string[] };
        }
      },
    });
    const verify = new FakeProvider({
      verify: (req) => [
        {
          file: req.finding!.file,
          line: req.finding!.line,
          verdict: "confirm",
          evidence: "direct",
          reason: "reproduced on the base revision",
        },
      ],
    });
    const report = await runReview({
      repo: dir,
      base,
      head,
      skill: SKILL,
      providerFactory: factory(review, verify),
    });
    expect(report.status).toBe("ok");
    expect(report.base).toBe(base);
    expect(report.head).toBe(head);
    expect(report.review.candidates).toEqual([VALID_FINDING]);
    expect(report.review.invalid).toHaveLength(1);
    expect(report.review.invalid[0]!.error).toContain("Not an added line");
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      ...VALID_FINDING,
      verification: "reproduced on the base revision",
    });
    expect(report.verification).toMatchObject({
      attempted: 1,
      confirmed: 1,
      rejected: 0,
      errors: [],
    });

    // The review prompt carries the skill, the diff and the qualified tool names.
    const reviewReq = review.requests[0]!;
    expect(reviewReq.mode).toBe("review");
    expect(reviewReq.model).toBe("mistral-5-0-flash");
    expect(reviewReq.prompt).toContain(SKILL);
    expect(reviewReq.prompt).toContain("current + 1 < limit");
    expect(reviewReq.prompt).toContain("mcp_ntreview_1.ntreview__inspect_repo");
    expect(reviewReq.prompt).toContain("mcp_ntreview_1.ntreview__submit_finding");
    expect(reviewReq.prompt).toContain("canInvite current at limit minus one");

    // The snapshot given to the agent is pinned to the head revision.
    expect(capturedSnapshot).not.toBeNull();
    const snapshot = capturedSnapshot as unknown as {
      files: Record<string, string>;
      changed: string[];
    };
    expect(snapshot.files["src/limits.ts"]).toContain("current + 1 < limit");
    expect(snapshot.changed).toEqual(["src/limits.ts"]);

    // Verification runs in a separate session, with the verify model.
    expect(verify.requests).toHaveLength(1);
    const verifyReq = verify.requests[0]!;
    expect(verifyReq.mode).toBe("verify");
    expect(verifyReq.model).toBe("zai-glm-5-3");
    expect(verifyReq.workDir).not.toBe(reviewReq.workDir);
    expect(verifyReq.finding).toEqual(VALID_FINDING);
    expect(verifyReq.prompt).toContain("independent verifier");
    expect(verifyReq.prompt).toContain("mcp_ntreview_1.ntreview__submit_verdict");
    expect(verifyReq.prompt).toContain('evidence: "direct" | "unverified"');
    expect(verifyReq.prompt).toContain("automatically downgraded");
    expect(verifyReq.prompt).toContain("src/limits.ts lines");
  });

  test("a review session failure is an error, not an empty review", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const review = new FakeProvider({ review: () => new Error("boom") });
    const verify = new FakeProvider();
    const report = await runReview({
      repo: dir,
      base,
      head,
      skill: SKILL,
      providerFactory: factory(review, verify),
    });
    expect(report.status).toBe("error");
    expect(report.error).toContain("Review session failed");
    expect(report.error).toContain("boom");
    expect(review.requests).toHaveLength(1);
    expect(report.findings).toEqual([]);
    expect(verify.requests).toHaveLength(0);
  });

  test("a verification failure retains no finding and reports an error", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const review = new FakeProvider({ review: () => [VALID_FINDING] });
    const verify = new FakeProvider({ verify: () => new Error("verifier down") });
    const report = await runReview({
      repo: dir,
      base,
      head,
      skill: SKILL,
      providerFactory: factory(review, verify),
    });
    expect(report.status).toBe("error");
    expect(report.error).toContain("Verification session failed");
    expect(report.findings).toEqual([]);
    expect(report.verification.errors).toHaveLength(1);
    expect(report.review.candidates).toEqual([VALID_FINDING]); // kept for inspection
  });

  test("an invalid or mismatched verdict retains no finding", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    for (const submissions of [
      [{ file: "src/other.ts", line: 2, verdict: "confirm", evidence: "direct", reason: "wrong target" }],
      [{ file: "src/limits.ts", line: 2, verdict: "maybe", reason: "bad enum" }],
      [],
    ]) {
      const review = new FakeProvider({ review: () => [VALID_FINDING] });
      const verify = new FakeProvider({ verify: () => submissions });
      const report = await runReview({
        repo: dir,
        base,
        head,
        skill: SKILL,
        providerFactory: factory(review, verify),
      });
      expect(report.status).toBe("error");
      expect(report.error).toContain("invalid verdict");
      expect(report.errorCode).toBe("invalid_verdict");
      expect(report.findings).toEqual([]);
    }
  });

  test("a rejected verdict drops the finding but the review stays ok", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const review = new FakeProvider({ review: () => [VALID_FINDING] });
    const verify = new FakeProvider({
      verify: (req) => [
        {
          file: req.finding!.file,
          line: req.finding!.line,
          verdict: "reject",
          reason: "intended behavior",
        },
      ],
    });
    const report = await runReview({
      repo: dir,
      base,
      head,
      skill: SKILL,
      providerFactory: factory(review, verify),
    });
    expect(report.status).toBe("ok");
    expect(report.findings).toEqual([]);
    expect(report.verification).toMatchObject({
      attempted: 1,
      confirmed: 0,
      rejected: 1,
      errors: [],
    });
  });

  test("an unverified central premise cannot produce a confirmed finding", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    for (const evidence of [undefined, "unverified"] as const) {
      const review = new FakeProvider({ review: () => [VALID_FINDING] });
      const verify = new FakeProvider({
        verify: (req) => [
          {
            file: req.finding!.file,
            line: req.finding!.line,
            verdict: "confirm",
            reason: "crates.io manifests could not be fetched offline",
            ...(evidence ? { evidence } : {}),
          },
        ],
      });
      const report = await runReview({
        repo: dir,
        base,
        head,
        skill: SKILL,
        providerFactory: factory(review, verify),
      });
      expect(report.status).toBe("ok");
      expect(report.findings).toEqual([]);
      expect(report.compatibilityRisks).toEqual([]);
      expect(report.verification.confirmed).toBe(0);
      expect(report.verification.rejected).toBe(0);
      expect(report.verification.verdicts).toHaveLength(1);
      expect(report.verification.verdicts[0]).toMatchObject({ verdict: "unverified" });
    }
  });

  test("no candidate means no verification session", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const review = new FakeProvider({ review: () => [] });
    const verify = new FakeProvider({
      verify: () => {
        throw new Error("must not be called");
      },
    });
    const report = await runReview({
      repo: dir,
      base,
      head,
      skill: SKILL,
      providerFactory: factory(review, verify),
    });
    expect(report.status).toBe("ok");
    expect(report.findings).toEqual([]);
    expect(report.verification.attempted).toBe(0);
    expect(verify.requests).toHaveLength(0);
  });

  test("maxFindings caps the candidates sent to verification", async () => {
    const baseFiles = { "src/old.ts": "export const a = 1;\n" };
    const headFiles = {
      "src/old.ts": "export const a = 1;\n",
      "src/new.ts": "export const x = 1;\nexport const y = 2;\nexport const z = 3;\n",
    };
    const { dir, base, head } = await makeRepo(baseFiles, headFiles);
    const findings = [1, 2, 3].map((line) => ({
      file: "src/new.ts",
      line,
      problem: `p${line}`,
      example: `e${line}`,
      suggestion: `s${line}`,
    }));
    const review = new FakeProvider({ review: () => findings });
    const verify = new FakeProvider({
      verify: (req) => [
        { file: req.finding!.file, line: req.finding!.line, verdict: "confirm", evidence: "direct", reason: "ok" },
      ],
    });
    const report = await runReview({
      repo: dir,
      base,
      head,
      skill: SKILL,
      maxFindings: 2,
      providerFactory: factory(review, verify),
    });
    expect(report.status).toBe("ok");
    expect(report.review.candidates).toHaveLength(3);
    expect(report.review.droppedByCap).toBe(1);
    expect(verify.requests).toHaveLength(2);
    expect(report.findings).toHaveLength(2);
  });

  test("an unresolvable revision is an error", async () => {
    const { dir, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const report = await runReview({
      repo: dir,
      base: "does-not-exist",
      head,
      skill: SKILL,
      providerFactory: factory(new FakeProvider(), new FakeProvider()),
    });
    expect(report.status).toBe("error");
    expect(report.error).toContain("Cannot resolve revisions");
  });

  test("an empty diff reviews nothing and calls no provider", async () => {
    const { dir, base } = await makeRepo(LIMITS_BASE, LIMITS_BASE);
    const review = new FakeProvider({
      review: () => {
        throw new Error("must not be called");
      },
    });
    const report = await runReview({
      repo: dir,
      base,
      head: base,
      skill: SKILL,
      providerFactory: factory(review, new FakeProvider()),
    });
    expect(report.status).toBe("ok");
    expect(report.diff.files).toEqual([]);
    expect(report.findings).toEqual([]);
    expect(review.requests).toHaveLength(0);
  });

  test("entirely invalid submissions are a failed review", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const review = new FakeProvider({
      review: () => [null, { line: 2 }, { ...VALID_FINDING, line: 99 }],
    });
    const report = await runReview({
      repo: dir,
      base,
      head,
      skill: SKILL,
      providerFactory: factory(review, new FakeProvider()),
    });
    expect(report.status).toBe("error");
    expect(report.review.candidates).toEqual([]);
    expect(report.review.invalid).toHaveLength(3);
    expect(review.requests).toHaveLength(1);
    expect(report.findings).toEqual([]);
  });
});

describe("independent review and verification records", () => {
  const deepseek = "deepseek-v4-1-flash-1017";
  test("DeepSeek gets the same evidence in a fresh session after an empty review, then GLM verifies", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const provider = new FakeProvider({
      review: ({ model }) => (model === deepseek ? [VALID_FINDING] : []),
      verify: () => [
        { file: VALID_FINDING.file, line: 2, verdict: "confirm", evidence: "direct", reason: "fails on the last seat" },
      ],
    });
    const report = await runReview({
      repo: dir,
      base,
      head,
      deep: true,
      providerFactory: () => provider,
    });
    expect(report.status).toBe("ok");
    expect(provider.requests.map((r) => r.model)).toEqual([
      "mistral-5-0-flash",
      deepseek,
      "zai-glm-5-3",
    ]);
    expect(provider.requests[0]!.prompt).toEqual(provider.requests[1]!.prompt);
    expect(new Set(provider.requests.map((r) => r.workDir)).size).toBe(3);
    expect(report.review.passes.map((p) => p.submissions)).toEqual([0, 1]);
    expect(report.review.tests[0]?.file).toBe("src/limits.test.ts");
    expect(report.findings[0]?.verification).toBe("fails on the last seat");
  });

  test("DeepSeek as the primary model never retries itself", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const provider = new FakeProvider();
    const result = await runReview({
      repo: dir,
      base,
      head,
      model: deepseek,
      deep: true,
      providerFactory: () => provider,
    });
    expect(result.status).toBe("ok");
    expect(provider.requests).toHaveLength(1);
  });

  test("a failed second pass cannot produce a clean result", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const provider = new FakeProvider({
      review: ({ model }) => (model === deepseek ? new Error("unavailable") : []),
    });
    const result = await runReview({
      repo: dir,
      base,
      head,
      deep: true,
      providerFactory: () => provider,
    });
    expect(result.status).toBe("error");
    expect(result.error).toContain(deepseek);
    expect(result.findings).toEqual([]);
  });

  test("risks and rejections retain distinct evidence and never enter findings", async () => {
    const { dir, base, head } = await makeRepo({ "lib.ts": "old" }, { "lib.ts": "new\nmore\n" });
    const provider = new FakeProvider({
      review: () => [1, 2].map((line) => ({ ...VALID_FINDING, file: "lib.ts", line })),
      verify: ({ finding }) => [
        finding!.line === 1
          ? {
              file: "lib.ts",
              line: 1,
              verdict: "compatibility",
              reason: "old consumers may need an explicit loader",
            }
          : { file: "lib.ts", line: 2, verdict: "reject", reason: "pre-existing behavior" },
      ],
    });
    const report = await runReview({ repo: dir, base, head, providerFactory: () => provider });
    expect(report.status).toBe("ok");
    expect(report.review.passes).toHaveLength(1);
    expect(report.findings).toEqual([]);
    expect(report.compatibilityRisks).toHaveLength(1);
    expect(report.compatibilityRisks[0]?.verification).toContain("explicit loader");
    expect(report.verification).toMatchObject({ attempted: 2, rejected: 1, confirmed: 0 });
    expect(report.verification.verdicts[1]).toEqual({
      file: "lib.ts",
      line: 2,
      verdict: "reject",
      reason: "pre-existing behavior",
    });
  });
});

test("late verification failure preserves prior decisions for audit but exposes no findings or risks", async () => {
  const { dir, base, head } = await makeRepo(
    { "lib.ts": "old" },
    { "lib.ts": "first\nsecond\nthird\nfourth\n" },
  );
  const provider = new FakeProvider({
    review: () => [1, 2, 3, 4].map((line) => ({ ...VALID_FINDING, file: "lib.ts", line })),
    verify: ({ finding }) =>
      finding!.line === 4
        ? new Error("offline")
        : [
            {
              file: "lib.ts",
              line: finding!.line,
              verdict: ["reject", "compatibility", "confirm"][finding!.line - 1],
              evidence: "direct",
              reason: "decision " + finding!.line,
            },
          ],
  });
  const result = await runReview({ repo: dir, base, head, providerFactory: () => provider });
  expect(result.status).toBe("error");
  expect(result.findings).toHaveLength(0);
  expect(result.compatibilityRisks).toHaveLength(0);
  expect(result.verification.verdicts.map((v) => v.reason)).toEqual([
    "decision 1",
    "decision 2",
    "decision 3",
  ]);
  expect(result.verification.errors[0]).toContain("offline");
});

describe("selective second pass", () => {
  test("counts removed files and additions, ignoring docs, tests and lock files", async () => {
    for (const size of [299, 300]) {
      const padding = "padding\n".repeat(350);
      const { dir, base, head } = await makeRepo(
        { "removed.ts": "old\n".repeat(100) },
        {
          "lib.ts": "new\n".repeat(size - 100),
          "lib.test.ts": padding,
          "README.md": padding,
          "docs/page.html": padding,
          "pnpm-lock.yaml": padding,
        },
      );
      const provider = new FakeProvider();
      const result = await runReview({ repo: dir, base, head, providerFactory: () => provider });
      expect(result.status).toBe("ok");
      expect(result.review.routing).toEqual({
        deep: false,
        changedLines: size,
        secondPass: size === 300 ? "complex" : null,
        threshold: 300,
      });
      expect(result.review.passes).toHaveLength(size === 300 ? 2 : 1);
    }
  });

  test("a pull request of documentation only is sized by it and reviewed with the docs checklist", async () => {
    for (const size of [299, 300]) {
      const { dir, base, head } = await makeRepo({}, {
        "specs/spec.md": "rule\n".repeat(size - 50),
        "docs/guide.rst": "line\n".repeat(50),
        "spec.test.ts": "padding\n".repeat(400),
        "bun.lock": "padding\n".repeat(400),
      });
      const provider = new FakeProvider();
      const result = await runReview({ repo: dir, base, head, providerFactory: () => provider });
      expect(result.review.routing).toMatchObject({ changedLines: size, secondPass: size === 300 ? "complex" : null });
      expect(provider.requests[0]!.prompt).toContain("Documentation and specification files (Markdown");
      expect(provider.requests[0]!.prompt).toContain("a statement that contradicts another one");
    }
    // Code beside the documentation: the checklist is there, the size is the code's.
    const { dir, base, head } = await makeRepo({}, { "a.ts": "x\n".repeat(10), "README.md": "y\n".repeat(400) });
    const provider = new FakeProvider();
    const result = await runReview({ repo: dir, base, head, providerFactory: () => provider });
    expect(result.review.routing.changedLines).toBe(10);
    expect(provider.requests[0]!.prompt).toContain("Documentation and specification files (Markdown");
    // Code alone: no checklist.
    const code = await makeRepo({}, { "a.ts": "x\n" });
    const alone = new FakeProvider();
    await runReview({ repo: code.dir, base: code.base, head: code.head, providerFactory: () => alone });
    expect(alone.requests[0]!.prompt).not.toContain("Documentation and specification files");
  });

  test("deletion-only diffs report size but have no reviewable anchors", async () => {
    const { dir, base, head } = await makeRepo({ "old.ts": "gone\n".repeat(300) }, {});
    const provider = new FakeProvider();
    const result = await runReview({
      repo: dir,
      base,
      head,
      deep: true,
      providerFactory: () => provider,
    });
    expect(result.review.routing.changedLines).toBe(300);
    expect(result.review.passes).toHaveLength(0);
    expect(provider.requests).toHaveLength(0);
  });

  test("large reviews stop on candidates unless forced, then merge and deduplicate by line", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, {
      ...LIMITS_HEAD,
      "other.ts": "x\n".repeat(310),
    });
    for (const deep of [false, true]) {
      const provider = new FakeProvider({
        review: ({ model }) =>
          model.startsWith("deepseek")
            ? [VALID_FINDING, { ...VALID_FINDING, file: "other.ts" }]
            : [VALID_FINDING],
        verify: ({ finding }) => [
          { file: finding!.file, line: 2, verdict: "confirm", evidence: "direct", reason: "reproduced" },
        ],
      });
      const result = await runReview({
        repo: dir,
        base,
        head,
        deep,
        providerFactory: () => provider,
      });
      expect(result.status).toBe("ok");
      expect(result.review.routing.secondPass).toBe(deep ? "manual" : null);
      expect(result.review.passes).toHaveLength(deep ? 2 : 1);
      expect(result.verification.attempted).toBe(deep ? 2 : 1);
    }
  });

  test("an invalid second pass cannot silently reuse the first findings", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const provider = new FakeProvider({
      review: ({ model }) => (model.startsWith("deepseek") ? [{}] : [VALID_FINDING]),
    });
    const result = await runReview({
      repo: dir,
      base,
      head,
      deep: true,
      providerFactory: () => provider,
    });
    expect(result.status).toBe("error");
    expect(result.findings).toHaveLength(0);
    expect(result.verification.attempted).toBe(0);
  });
});

describe("session metering", () => {
  const key = "octo/demo#42";
  const usage = usageFromAcp({ totalTokens: 80_000, cachedReadTokens: 30_000 })!;

  test("a depleted PR wins over the daily limit before verification", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const monitor = new UsageMonitor(":memory:", { prTokens: 50_000, dailyTokens: 50_000 });
    const provider = new FakeProvider({
      review: () => [VALID_FINDING],
      onSession(req) {
        req.onUsage!("session", usage);
        req.onUsage!("session", usage);
      },
    });
    try {
      await runReview({ repo: dir, base, head, skill: SKILL, providerFactory: () => provider,
        ...metering(monitor, key) });
      throw new Error("expected quota rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(QuotaExceededError);
      expect(error).toMatchObject({ scope: "pr", consumed: true });
    }
    expect(provider.requests.map(r => r.mode)).toEqual(["review"]);
    expect(monitor.dailyUsed()).toBe(50_000);
    monitor.close();
  });

  test("a missing second pass invalidates partial totals and suspends the affected quota", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const monitor = new UsageMonitor(":memory:", { dailyTokens: 300_000 });
    const provider = new FakeProvider({
      onSession(req) {
        if (req.model.startsWith("mistral")) req.onUsage!("s1", usage);
      },
    });
    const opts = metering(monitor, key);
    const report = await runReview({ repo: dir, base, head, deep: true, skill: SKILL,
      providerFactory: () => provider, ...opts });
    expect(report.status).toBe("error");
    expect(report.tokens).toBeNull();
    expect(monitor.dailyUsed()).toBeNull();
    expect(monitor.prUsed(key)).toBeNull();
    expect(monitor.dailyUsed(Date.now() + 86_400_000)).toBe(0);
    expect(() => opts.checkQuota()).toThrow(QuotaExceededError);
    monitor.close();
  });

  test("failed verification charges both models and retains the Vibe snapshot", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const monitor = new UsageMonitor(":memory:");
    const budget = {usagePercentage: 37, paygEnabled: false, resetAt: null, snapshotsAt: new Date().toISOString()};
    const provider = new FakeProvider({
      review: () => [VALID_FINDING],
      verify: () => new Error("verification interrupted"),
      onSession(req) {
        req.onUsage!(req.mode, usage);
        req.onBudget!(budget);
      },
    });
    const report = await runReview({ repo: dir, base, head, skill: SKILL,
      providerFactory: () => provider, ...metering(monitor, key) });
    expect(report.status).toBe("error");
    expect(report.tokens).toEqual({total: 100_000, cached: 60_000,
      byModel: {"mistral-5-0-flash": 50_000, "zai-glm-5-3": 50_000}});
    expect(monitor.prUsed(key)).toBe(100_000);
    expect(monitor.latestBudget()).toEqual(budget);
    monitor.close();
  });
});

describe("stable codes of a failed review", () => {
  test("a session whose only finding lies outside the added lines finds nothing", async () => {
    // Job 109: the model anchored its only finding on a renamed file without added lines.
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const review = new FakeProvider({ review: () => [{ ...VALID_FINDING, line: 1 }] });
    const verify = new FakeProvider();
    const report = await runReview({
      repo: dir, base, head, skill: SKILL, providerFactory: factory(review, verify),
    });
    expect(report.status).toBe("ok");
    expect(report.findings).toEqual([]);
    expect(report.review.candidates).toEqual([]);
    expect(report.review.invalid).toEqual([{
      error: `Not an added line of the diff: ${VALID_FINDING.file}:1`,
      finding: { file: VALID_FINDING.file, line: 1, problem: VALID_FINDING.problem, suggestion: VALID_FINDING.suggestion },
    }]);
    expect(verify.requests).toHaveLength(0);
  });

  test("a set-aside finding keeps a bounded copy, and a leading ./ is not a reason to set it aside", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const long = { ...VALID_FINDING, file: "b/src/limits.ts", problem: "p".repeat(1_000), suggestion: "s".repeat(1_000) };
    const review = new FakeProvider({ review: () => [long, { ...VALID_FINDING, file: "./src/limits.ts" }] });
    const verify = new FakeProvider({
      verify: (req) => [{ file: `./${req.finding!.file}`, line: req.finding!.line, verdict: "confirm", evidence: "direct", reason: "seen" }],
    });
    const report = await runReview({ repo: dir, base, head, skill: SKILL, providerFactory: factory(review, verify) });
    expect(report.status).toBe("ok");
    expect(report.findings.map((f) => `${f.file}:${f.line}`)).toEqual(["src/limits.ts:2"]);
    const [aside] = report.review.invalid;
    expect(aside!.error).toBe("Not an added line of the diff: b/src/limits.ts:2");
    expect(aside!.finding).toMatchObject({ file: "b/src/limits.ts", line: 2 });
    expect(aside!.finding!.problem.length).toBeLessThanOrEqual(300);
    expect(aside!.finding!.suggestion!.length).toBeLessThanOrEqual(200);
    expect(report.review.invalid).toHaveLength(1);
  });

  test("a session whose only finding is malformed fails with invalid_submission", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const review = new FakeProvider({ review: () => [{ line: 2 }] });
    const report = await runReview({
      repo: dir, base, head, skill: SKILL, providerFactory: factory(review, new FakeProvider()),
    });
    expect(report).toMatchObject({ status: "error", error: "No valid finding submitted", errorCode: "invalid_submission" });
    expect(report.errorCause).toBeUndefined();
    const failure = reviewFailure({ status: "error", reason: report.error, report });
    expect(categorizeError(failure)).toEqual({ category: "invalid_submission" });
  });

  test("session outcome codes and the error class reach the report, never the cause message", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const cases: [Error, string | undefined, string][] = [
      [Object.assign(new Error("Missing review submission"), { code: "missing_submission" }), "missing_submission", "Error"],
      [Object.assign(new Error("Session stopped: refusal"), { code: "model_stopped" }), "model_stopped", "Error"],
      [Object.assign(new Error("Internal error"), { name: "RequestError", code: -32603 }), undefined, "RequestError"],
      [new SyntaxError("Unexpected token"), undefined, "SyntaxError"],
    ];
    for (const [error, code, name] of cases) {
      const report = await runReview({
        repo: dir, base, head, skill: SKILL, providerFactory: factory(new FakeProvider({ review: () => error }), new FakeProvider()),
      });
      expect(report.status).toBe("error");
      expect(report.errorCode).toBe(code as never);
      expect(report.errorCause?.name).toBe(name);
      expect(JSON.stringify(report.errorCause)).not.toContain(error.message);
    }
    const protocol = await runReview({
      repo: dir, base, head, skill: SKILL,
      providerFactory: factory(new FakeProvider({ review: () => Object.assign(new Error("Internal error"), { name: "RequestError", code: -32603 }) }), new FakeProvider()),
    });
    expect(protocol.errorCause).toEqual({ name: "RequestError", code: -32603 });
    expect(categorizeError(reviewFailure({ status: "error", reason: protocol.error, report: protocol })))
      .toEqual({ category: "acp_protocol" });
  });

  test("unknown revisions and an invalid repository configuration have their own codes", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const missing = await runReview({ repo: dir, base: "f".repeat(40), head, skill: SKILL, providerFactory: () => new FakeProvider() });
    expect(missing).toMatchObject({ status: "error", errorCode: "git" });
    const bad = await makeRepo({ ...LIMITS_BASE, ".ntreview.yml": "version: 1\nunknown_key: 1\n" }, LIMITS_HEAD);
    const invalid = await runReview({ repo: bad.dir, base: bad.base, head: bad.head, skill: SKILL, providerFactory: () => new FakeProvider() });
    expect(invalid).toMatchObject({ status: "error", errorCode: "repo_config", errorCause: { name: "RepoConfigError" } });
  });
});


describe("sandboxed execution", () => {
  const access = { socket: "/run/ntreview.sock", token: "t".repeat(40), key: "o/r#1:job-1" };
  const confirm = () => [{ file: "src/limits.ts", line: 2, verdict: "confirm", reason: "ran it", evidence: "direct" }];

  async function run(config: string | null, execution?: { access: typeof access; force?: boolean }) {
    const head = { ...LIMITS_HEAD, ...(config !== null ? { ".ntreview.yml": config } : {}) };
    const { dir, base, head: sha } = await makeRepo({ ...LIMITS_BASE, ...(config !== null ? { ".ntreview.yml": config } : {}) }, head);
    const seen: { prompt: string; execution: string | null }[] = [];
    const provider = new FakeProvider({
      review: () => [VALID_FINDING],
      verify: confirm,
      runs: () => [{ language: "python", exitCode: 0 }, { language: "python", exitCode: 1 }],
      onSession: async (req) => {
        if (req.mode !== "verify") return;
        const file = join(req.workDir, "execution.json");
        seen.push({ prompt: req.prompt, execution: existsSync(file) ? await readFile(file, "utf8") : null });
      },
    });
    const report = await runReview({ repo: dir, base, head: sha, providerFactory: () => provider, ...(execution ? { execution } : {}) });
    return { report, seen };
  }

  test("a repository opts in from its base branch, and the verifier gets the runner and the tool", async () => {
    const on = await run("version: 1\nexecution: true\n", { access });
    expect(on.report.status).toBe("ok");
    expect(JSON.parse(on.seen[0]!.execution!)).toEqual({ ...access, maxRuns: 3 });
    expect(on.seen[0]!.prompt).toContain("ntreview__run_code");
    expect(on.report.verification.runs).toBe(2);
  });

  test("no runner, no opt-in, or an opt-out: no execution", async () => {
    for (const [config, execution] of [
      ["version: 1\nexecution: true\n", undefined],
      [null, { access }],
      ["version: 1\nexecution: false\n", { access }],
    ] as const) {
      const { report, seen } = await run(config, execution);
      expect(seen[0]!.execution).toBeNull();
      expect(seen[0]!.prompt).not.toContain("ntreview__run_code");
      expect(report.verification.runs).toBeUndefined();
    }
  });

  test("the run budget is the verification's, across its retries, and every attempt's runs count", async () => {
    // Reported by review: a retried session started again at three runs.
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const budgets: number[] = [];
    let attempt = 0;
    const provider = new FakeProvider({
      review: () => [VALID_FINDING],
      verify: () => (attempt === 1 ? new Error("ACP connection closed") : confirm()),
      runs: (req) => (req.mode === "verify" ? [{ language: "python", exitCode: 0 }, { language: "python", exitCode: 0 }] : []),
      onSession: async (req) => {
        if (req.mode !== "verify") return;
        attempt++;
        budgets.push(JSON.parse(await readFile(join(req.workDir, "execution.json"), "utf8")).maxRuns);
      },
    });
    const report = await runReview({
      repo: dir, base, head, providerFactory: () => provider, execution: { access, force: true }, sleep: async () => {},
    });
    expect(report.status).toBe("ok");
    expect(budgets).toEqual([3, 1]);
    expect(report.verification.runs).toBe(4);
  });

  test("the local CLI forces it without a repository setting", async () => {
    const { seen } = await run(null, { access, force: true });
    expect(seen[0]!.execution).not.toBeNull();
  });
});
