import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runReview } from "../src/pipeline.ts";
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
    expect(report.verification).toEqual({ attempted: 1, confirmed: 1, rejected: 0, errors: [] });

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
      [{ file: "src/other.ts", line: 2, verdict: "confirm", reason: "wrong target" }],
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
    expect(report.verification).toEqual({ attempted: 1, confirmed: 0, rejected: 1, errors: [] });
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
        { file: req.finding!.file, line: req.finding!.line, verdict: "confirm", reason: "ok" },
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
    expect(report.findings).toEqual([]);
  });
});
