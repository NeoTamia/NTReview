import { describe, expect, test } from "bun:test";
import { findingInputSchema, unwrapCode, parseFinding, parseVerdict, TARGET_LENGTH, verdictInputSchema } from "../src/findings.ts";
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
    expect(reviewPrompt()).toContain("({ file, line, problem, example, suggestion, fix_code, severity })");
    expect(findingInputSchema.required).toContain("fix_code");
    expect(findingInputSchema.properties.suggestion.description).toContain("without its code");
    expect(findingInputSchema.properties.fix_code.description).toContain("no backticks");
  });

  test("fix_code is optional, unwrapped, and checked like the other text fields", () => {
    expect(parseFinding(finding)).toEqual({ ok: true, value: finding });
    expect(parseFinding({ ...finding, fix_code: "" })).toEqual({ ok: true, value: { ...finding, fix_code: "" } });
    expect(parseFinding({ ...finding, fix_code: null })).toEqual({ ok: true, value: { ...finding, fix_code: "" } });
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
    // Reported by review: a header with an indented body kept its first line
    // at column 0 and lost the body's indentation.
    for (const code of [
      "if x is None:\n    return 0",
      "def f(a):\n    if a:\n        return 1\n    return 2",
      "services:\n  web:\n    image: x\n  db:\n    image: y",
      "return items\n  .filter(ok)\n  .map(f);",
      "if (a) {\n\tb();\n}",
      // Reported by the second review: a bracket opened on a middle line.
      "if x is None:\n    raise ValueError(\n        \"msg\"\n    )",
      "def f():\n    return [\n        1,\n    ]",
      "deploy:\n  env: {\n    A: 1\n  }",
      "promise\n  .then(() => {\n    x();\n  })",
    ]) {
      expect(unwrapCode(code)).toBe(code);
    }
    // A finding is parsed more than once: each pass gives the same code.
    for (const code of [
      "    for a in b:\n        use(a)",
      "````md\n```sh\nnpm i\n```\n````",
      "```py\n  if a:\n      b()\n```",
      "get(key) {\n    return 1;\n  }",
      "`a();`",
    ]) {
      expect(unwrapCode(unwrapCode(code))).toBe(unwrapCode(code));
    }
    expect(unwrapCode("    for a in b:\n        use(a)")).toBe("for a in b:\n    use(a)");
    expect(unwrapCode("  `]`")).toBe("]");
    expect(unwrapCode("` `")).toBe("");
  });

  test("unwrapping fuzzed code twice gives the same code as once", () => {
    const PARTS = [" ", "  ", "    ", "\t", "\n", "\n\n", "\r\n", "\r", "`", "``", "```", "````", "~~~", "```ts\n",
      "\n```", "(", ")", "[", "]", "{", "}", ":", ";", "a", "b()", "x = 1", "return", "if a:", "#", "@v", "  )", "\n}"];
    let seed = 974;
    const next = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    const differ: string[] = [];
    for (let i = 0; i < 50_000; i++) {
      const code = Array.from({ length: Math.floor(next() * 14) }, () => PARTS[Math.floor(next() * PARTS.length)]).join("");
      const once = unwrapCode(code);
      if (unwrapCode(once) !== once) differ.push(code);
    }
    expect(differ.slice(0, 5)).toEqual([]);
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

describe("documentation findings", () => {
  test("the verifier gets the documentation rule only for a documentation file", () => {
    const rule = "This finding is on a documentation or specification file";
    for (const file of ["specs/002/spec.md", "README.MD", "docs/x.rst", "guide.adoc"]) {
      const prompt = verifyPrompt({ ...finding, file });
      expect(prompt).toContain(rule);
      // The rules of code findings are replaced, not added to.
      expect(prompt).not.toContain("requires a reachable regression");
      expect(prompt).not.toContain("comparing the same input before and after");
    }
    // Reported by review: a reference to something absent can be confirmed.
    expect(verifyPrompt({ ...finding, file: "spec.md" })).toContain("searched for and found absent");
    // Reported by review: code under a docs directory is code.
    for (const file of ["src/a.ts", "requirements.txt", "docs/conf.py", "docs/src/Button.tsx"]) {
      expect(verifyPrompt({ ...finding, file })).not.toContain(rule);
      expect(verifyPrompt({ ...finding, file })).toContain("requires a reachable regression");
    }
  });

  test("the docs checklist asks for both sides of a contradiction and excludes style", () => {
    const docs = loadSkill("docs");
    expect(docs).toContain("Quote both");
    expect(docs).toContain("Do not report wording, style, typos");
    expect(docs).not.toContain("\u2014");
  });
});

describe("severity", () => {
  test("is asked from the model, optional in older reports, and checked", () => {
    expect(findingInputSchema.required).toContain("severity");
    expect(findingInputSchema.properties.severity.enum).toEqual(["critical", "major", "minor"]);
    expect(loadSkill()).toContain("- severity: critical when a release would be blocked for it");
    expect(verdictInputSchema.properties.severity.enum).toEqual(["critical", "major", "minor"]);
    expect(parseVerdict({ file: "a.ts", line: 2, verdict: "confirm", reason: "r", severity: "minor" }))
      .toMatchObject({ ok: true, value: { severity: "minor" } });
    expect(parseVerdict({ file: "a.ts", line: 2, verdict: "confirm", reason: "r", severity: "huge" })).toMatchObject({ ok: false });
    expect(verifyPrompt({ ...finding, severity: "major" })).toContain("- severity given by the reviewer: major");
    expect(verifyPrompt()).toContain("For a confirmation, give the severity you find");
    expect(parseFinding({ ...finding, severity: "major" })).toEqual({ ok: true, value: { ...finding, severity: "major" } });
    expect(parseFinding(finding)).toEqual({ ok: true, value: finding });
    expect(parseFinding({ ...finding, severity: "blocker" }))
      .toEqual({ ok: false, error: "severity must be one of critical, major, minor" });
  });
});
