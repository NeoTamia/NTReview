import { describe, expect, test } from "bun:test";
import { codeSpan, MAX_LISTED_FILES, reviewBody, unreviewedSection } from "../src/github/review-text.ts";
import type { ReviewReport } from "../src/pipeline.ts";

function report(diff: Partial<ReviewReport["diff"]>, unanchoredFiles?: string[]): ReviewReport {
  return {
    diff: { files: [], addedLines: 0, truncated: false, chars: 0, ...diff },
    ...(unanchoredFiles
      ? { incremental: { previousHead: "h", mode: "incremental", reusedFiles: [], carriedFindings: 0, unanchoredFiles } }
      : {}),
  } as ReviewReport;
}

describe("codeSpan", () => {
  test("wraps a plain name in a code span", () => {
    expect(codeSpan("src/a.ts")).toBe("`src/a.ts`");
  });

  test("uses a fence longer than any backtick run inside", () => {
    expect(codeSpan("a`b``c.ts")).toBe("```a`b``c.ts```");
    expect(codeSpan("`x`")).toBe("`` `x` ``");
  });

  test("keeps every name on its line and neutralises control characters", () => {
    const span = codeSpan("a.ts\n# Heading\r\n- item\u2028\u202eevil\u0000");
    expect(span).not.toMatch(/[\n\r\u2028\u202e\u0000]/);
    expect(span).toBe("`a.ts\ufffd# Heading\ufffd\ufffd- item\ufffd\ufffdevil\ufffd`");
  });

  test("mentions, links and HTML stay inside the code span", () => {
    for (const name of ["@octocat.ts", "[x](https://evil.example)", "<img src=x onerror=alert(1)>", "#1"]) {
      expect(codeSpan(name)).toBe("`" + name + "`");
    }
  });

  test("replaces invisible characters that could hide part of a name", () => {
    expect(codeSpan("a\u061cb\u200bc\u200cd\u200de\u2060f\ufeffg")).toBe(
      "`a\ufffdb\ufffdc\ufffdd\ufffde\ufffdf\ufffdg`",
    );
  });

  test("a long name is cut on whole characters", () => {
    const emoji = "\u{1f600}";
    // 199 units leave half an emoji at the cut: it is dropped, not split.
    for (const [units, end] of [[199, "a...`"], [198, emoji + "...`"]] as const) {
      const span = codeSpan("a".repeat(units) + emoji.repeat(5));
      expect(span.isWellFormed()).toBe(true);
      expect(span).toEndWith(end);
    }
    expect(codeSpan("a\udc00b")).toBe("`a\ufffdb`");
  });

  test("cuts very long names and never returns an empty span", () => {
    expect(codeSpan("a".repeat(500))).toBe("`" + "a".repeat(200) + "...`");
    expect(codeSpan("")).toBe("`\ufffd`");
  });
});

describe("unreviewed files in the review body", () => {
  test("nothing is added when every file was read", () => {
    expect(unreviewedSection(report({}))).toBe("");
    expect(reviewBody(report({}), [{ file: "a.ts" } as never])).toBe("NTReview · 1 confirmed finding(s)");
  });

  test("each cause has its own line, with its count", () => {
    const text = unreviewedSection(report({ omitted: ["bun.lock"], deferred: ["src/b.ts", "src/c.ts"] }, ["old.png"]));
    expect(text).toBe([
      "**Not reviewed.** No model read these files, so this review says nothing about them:",
      "",
      "- 1 lock file(s) left out of an oversized diff: `bun.lock`",
      "- 2 file(s) deferred, every verification slot was already taken: `src/b.ts`, `src/c.ts`",
      "- 1 file(s) with only deletions or binary data, no added line to review: `old.png`",
    ].join("\n"));
  });

  test("a long list is cut and counted", () => {
    const deferred = Array.from({ length: MAX_LISTED_FILES + 5 }, (_, i) => `f${i}.ts`);
    const text = unreviewedSection(report({ deferred }));
    expect(text).toContain(`- ${MAX_LISTED_FILES + 5} file(s) deferred`);
    expect(text).toContain(`\`f${MAX_LISTED_FILES - 1}.ts\`, and 5 more`);
    expect(text).not.toContain(`f${MAX_LISTED_FILES}.ts`);
  });

  test("a hostile name cannot add a line, a heading or a mention", () => {
    const body = reviewBody(report({ deferred: ["x\n\n# @everyone see [here](https://evil.example)"] }), []);
    expect(body.split("\n")).toHaveLength(5);
    expect(body).toStartWith("NTReview · no new confirmed finding\n\n");
    expect(body.split("\n").at(-1)).toBe(
      "- 1 file(s) deferred, every verification slot was already taken: " +
        "`x\ufffd\ufffd# @everyone see [here](https://evil.example)`",
    );
  });
});
