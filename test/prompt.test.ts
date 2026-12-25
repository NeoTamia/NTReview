import { describe, expect, test } from "bun:test";
import { findingInputSchema, parseFinding, parseVerdict, TARGET_LENGTH, verdictInputSchema } from "../src/findings.ts";
import { buildReviewPrompt, buildVerifyPrompt, loadSkill } from "../src/prompt.ts";

const finding = { file: "a.ts", line: 2, problem: "p", example: "e", suggestion: "s" };

function reviewPrompt(): string {
  return buildReviewPrompt({
    skill: loadSkill(), diff: "diff", diffTruncated: false, tests: [], base: "b", head: "h", maxFindings: 3,
  });
}

function verifyPrompt(candidate: Parameters<typeof buildVerifyPrompt>[0]["finding"] = finding): string {
  return buildVerifyPrompt({ finding: candidate, diff: "diff", excerpt: "1: x", tests: [], head: "h" });
}

describe("short findings", () => {
  test("the skill, the prompts and the tool schemas give the same target lengths", () => {
    const skill = loadSkill();
    expect(skill).toContain(`at most ${TARGET_LENGTH.problem} characters`);
    expect(skill).toContain(`at most ${TARGET_LENGTH.example}`);
    expect(skill).toContain(`at most ${TARGET_LENGTH.suggestion} characters`);
    expect(skill).toContain("first sentence names the defect");
    const review = reviewPrompt();
    for (const field of ["problem", "example", "suggestion"] as const) {
      expect(review).toContain(`"${field}" at most ${TARGET_LENGTH[field]}`);
      expect(findingInputSchema.properties[field].description).toContain(`at most ${TARGET_LENGTH[field]}`);
    }
    expect(verifyPrompt()).toContain(`at most ${TARGET_LENGTH.verification} characters`);
    expect(verifyPrompt()).toContain("Do not restate the problem");
    expect(verdictInputSchema.properties.reason.description).toContain(`at most ${TARGET_LENGTH.verification}`);
  });

  test("a finding past its target length is still accepted: a refused finding could lose a real bug", () => {
    const long = { ...finding, problem: "x".repeat(1_000), example: "y".repeat(1_000), suggestion: "z".repeat(1_000) };
    expect(parseFinding(long)).toMatchObject({ ok: true });
    expect(parseVerdict({ file: "a.ts", line: 2, verdict: "confirm", reason: "r".repeat(1_000) }))
      .toMatchObject({ ok: true });
  });

  test("the code of the fix is asked alone in fix_code, the sentence in suggestion", () => {
    expect(loadSkill()).toContain("- fix_code: the code of the fix alone");
    expect(reviewPrompt()).toContain('"fix_code" the code of the fix alone, a few lines with no backticks, fence or prose');
    expect(reviewPrompt()).toContain("({ file, line, problem, example, suggestion, fix_code })");
    expect(findingInputSchema.required).toContain("fix_code");
    expect(findingInputSchema.properties.suggestion.description).toContain("without its code");
    expect(findingInputSchema.properties.fix_code.description).toContain("no backticks");
  });

  test("fix_code is optional, unwrapped, and checked like the other text fields", () => {
    expect(parseFinding(finding)).toEqual({ ok: true, value: finding });
    expect(parseFinding({ ...finding, fix_code: "" })).toEqual({ ok: true, value: finding });
    expect(parseFinding({ ...finding, fix_code: "\n  a();\r\n  b();\n\n" }))
      .toEqual({ ok: true, value: { ...finding, fix_code: "a();\nb();" } });
    // As a live review wrote it: the method copied from its class, first line trimmed.
    const method = "get(key) {\n    const value = this.entries.get(key);\n    return value;\n  }";
    expect(parseFinding({ ...finding, fix_code: method })).toEqual({
      ok: true,
      value: { ...finding, fix_code: "get(key) {\n  const value = this.entries.get(key);\n  return value;\n}" },
    });
    expect(parseFinding({ ...finding, fix_code: "if (a) {\n\tb();\n}" }))
      .toEqual({ ok: true, value: { ...finding, fix_code: "if (a) {\n\tb();\n}" } });
    expect(parseFinding({ ...finding, fix_code: "```ts\na();\n```" }))
      .toEqual({ ok: true, value: { ...finding, fix_code: "a();" } });
    expect(parseFinding({ ...finding, fix_code: "`a();`" })).toEqual({ ok: true, value: { ...finding, fix_code: "a();" } });
    expect(parseFinding({ ...finding, fix_code: 1 })).toEqual({ ok: false, error: "fix_code must be a string" });
    expect(parseFinding({ ...finding, fix_code: "x".repeat(1_501) })).toMatchObject({ ok: false });
    expect(verifyPrompt({ ...finding, fix_code: "a();" })).toContain("- code of the fix:\na();");
  });

  test("a lone or Windows carriage return becomes a line feed in every text field", () => {
    const parsed = parseFinding({ ...finding, problem: "a\rb\r\nc", example: "e\r", suggestion: "s\rt" });
    expect(parsed).toEqual({ ok: true, value: { ...finding, problem: "a\nb\nc", example: "e", suggestion: "s\nt" } });
    expect(parseVerdict({ file: "a.ts", line: 2, verdict: "reject", reason: "r\rs" }))
      .toEqual({ ok: true, value: { file: "a.ts", line: 2, verdict: "reject", reason: "r\ns" } });
  });

  test("past the hard bound, the error tells the model to shorten and submit again", () => {
    expect(parseFinding({ ...finding, problem: "x".repeat(1_501) })).toEqual({
      ok: false, error: "problem exceeds 1500 characters: shorten it and submit again",
    });
  });

  test("no em dash in what the models read", () => {
    for (const text of [loadSkill(), reviewPrompt(), verifyPrompt(), JSON.stringify(findingInputSchema),
      JSON.stringify(verdictInputSchema)]) {
      expect(text).not.toContain("\u2014");
    }
  });
});
