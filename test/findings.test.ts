import { describe, expect, test } from "bun:test";
import { isAddedLine, parseFinding, parseVerdict } from "../src/findings.ts";
import { parseDiff } from "../src/git.ts";
import { VALID_FINDING } from "./helpers.ts";

describe("parseFinding", () => {
  test("accepts a well-formed finding", () => {
    const result = parseFinding(VALID_FINDING);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual(VALID_FINDING);
  });

  test("rejects malformed submissions", () => {
    const cases: [unknown, string][] = [
      [null, "object"],
      [["a"], "object"],
      [{ ...VALID_FINDING, extra: 1 }, "unexpected key"],
      [{ file: "src/limits.ts", line: 2, problem: "p", example: "e" }, "missing key"],
      [{ ...VALID_FINDING, line: 2.5 }, "integer"],
      [{ ...VALID_FINDING, line: 0 }, "integer"],
      [{ ...VALID_FINDING, line: "2" }, "integer"],
      [{ ...VALID_FINDING, problem: "   " }, "must not be empty"],
      [{ ...VALID_FINDING, example: 42 }, "must be a string"],
      [{ ...VALID_FINDING, file: "x".repeat(400) }, "exceeds"],
      [{ ...VALID_FINDING, suggestion: "y".repeat(2000) }, "exceeds"],
    ];
    for (const [raw, fragment] of cases) {
      const result = parseFinding(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain(fragment);
    }
  });
});

describe("parseVerdict", () => {
  test("accepts verdict evidence and rejects invalid values", () => {
    expect(
      parseVerdict({ file: "a.ts", line: 2, verdict: "confirm", evidence: "direct", reason: "reproduced" }).ok,
    ).toBe(true);
    expect(
      parseVerdict({ file: "a.ts", line: 2, verdict: "unverified", evidence: "unverified", reason: "manifest unavailable" }).ok,
    ).toBe(true);
    expect(
      parseVerdict({ file: "a.ts", line: 2, verdict: "reject", reason: "not reachable" }).ok,
    ).toBe(true);
    for (const raw of [
      { file: "a.ts", line: 2, verdict: "maybe", reason: "r" },
      { file: "a.ts", line: 2, verdict: "confirm" },
      { file: "a.ts", line: 0, verdict: "confirm", reason: "r" },
      { file: "a.ts", line: 2, verdict: "confirm", reason: "" },
      { file: "a.ts", line: 2, verdict: "confirm", evidence: "maybe", reason: "r" },
      null,
    ]) {
      expect(parseVerdict(raw).ok).toBe(false);
    }
  });

  test("accepts historical verdicts without evidence", () => {
    const result = parseVerdict({ file: "a.ts", line: 2, verdict: "confirm", reason: "reproduced" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.evidence).toBeUndefined();
  });
});

describe("finding paths", () => {
  test("a leading ./ is dropped from findings and verdicts, other prefixes are kept", () => {
    const base = { line: 2, problem: "p", example: "e", suggestion: "s" };
    expect(parseFinding({ ...base, file: " ./src/a.ts " })).toMatchObject({ ok: true, value: { file: "src/a.ts" } });
    expect(parseFinding({ ...base, file: "././src/a.ts" })).toMatchObject({ ok: true, value: { file: "src/a.ts" } });
    expect(parseFinding({ ...base, file: "b/src/a.ts" })).toMatchObject({ ok: true, value: { file: "b/src/a.ts" } });
    expect(parseFinding({ ...base, file: "../a.ts" })).toMatchObject({ ok: true, value: { file: "../a.ts" } });
    expect(parseVerdict({ file: "./src/a.ts", line: 2, verdict: "reject", reason: "r" }))
      .toMatchObject({ ok: true, value: { file: "src/a.ts" } });
  });
});

describe("isAddedLine", () => {
  test("only added lines of the new side are valid anchors", () => {
    const diff = [
      "diff --git a/src/limits.ts b/src/limits.ts",
      "--- a/src/limits.ts",
      "+++ b/src/limits.ts",
      "@@ -1,3 +1,3 @@",
      " export function canInvite(current: number, limit: number) {",
      "-  return current + 1 <= limit;",
      "+  return current + 1 < limit;",
      " }",
    ].join("\n");
    const { anchors } = parseDiff(diff);
    expect(isAddedLine(anchors, "src/limits.ts", 2)).toBe(true);
    expect(isAddedLine(anchors, "src/limits.ts", 1)).toBe(false);
    expect(isAddedLine(anchors, "src/limits.ts", 3)).toBe(false);
    expect(isAddedLine(anchors, "src/other.ts", 2)).toBe(false);
  });
});
