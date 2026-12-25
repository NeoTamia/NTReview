import { describe, expect, test } from "bun:test";
import MarkdownIt from "markdown-it";
import { inertMarkdown, inertPieces } from "../src/github/model-text.ts";
import {
  blobUrl,
  codeSpan,
  CUT_MARK,
  cutPieces,
  DISPLAY_LENGTH,
  formatComment,
  locationLink,
  MAX_BODY_LENGTH,
  MAX_LISTED_FILES,
  MAX_LISTED_FINDINGS,
  plainDashes,
  reviewBody,
  splitTitle,
  unreviewedSection,
} from "../src/github/review-text.ts";
import type { ReviewReport } from "../src/pipeline.ts";
import { expectInert } from "./inert.ts";

const HEAD = "37ef90aa48466f9b467ec847aa8e9adeee795586";
const REPO = { owner: "NeoTamia", repo: "ntreview-sandbox" };
const BLOB = `https://github.com/NeoTamia/ntreview-sandbox/blob/${HEAD}`;
const COMMIT = `https://github.com/NeoTamia/ntreview-sandbox/commit/${HEAD}`;
/** The only HTML a comment holds: the static tags folding the verification. */
const DETAILS = { html: ["<details><summary>Verification</summary>", "</details>"] };

function report(diff: Partial<ReviewReport["diff"]>, unanchoredFiles?: string[]): ReviewReport {
  return {
    diff: { files: [], addedLines: 0, truncated: false, chars: 0, ...diff },
    ...(unanchoredFiles
      ? { incremental: { previousHead: "h", mode: "incremental", reusedFiles: [], carriedFindings: 0, unanchoredFiles } }
      : {}),
  } as ReviewReport;
}

/** A finding written the way the review skill asks for. */
const realistic = {
  file: "src/rate-limit.ts",
  line: 61,
  problem: "retryAfterMs returns seconds, not milliseconds. Line 61 divides the deficit by a per-second rate.",
  example: "`retryAfterMs(4, 0)` after draining a `RateLimiter(10, 2, 0)` returns 2, expected 2000.",
  suggestion: "```ts\nreturn (deficit / this.refillPerSec) * 1000;\n```\nAdd a test with a non-zero deficit.",
  verification: "Reproduced: `retryAfterMs(4, 0)` returns 2 while `available(2000)` is 4, so the wait is 2000 ms.",
};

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
    expect(reviewBody(report({}), [{ file: "a.ts", line: 1, problem: "Bad." } as never]))
      .toBe("**1 confirmed issue**\n\n- `a.ts:1`: Bad.\n\nFull review of 0 files.");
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
    expect(body.split("\n")).toHaveLength(7);
    expect(body).toStartWith("**No confirmed issue**\n\n**Not reviewed.**");
    expect(body.split("\n")[4]).toBe(
      "- 1 file(s) deferred, every verification slot was already taken: " +
        "`x\ufffd\ufffd# @everyone see [here](https://evil.example)`",
    );
    expectInert(body);
  });
});

describe("compact inline comment", () => {
  test("a realistic finding: title, rest, example, fix, folded verification", () => {
    expect(formatComment(realistic)).toBe([
      "**retryAfterMs returns seconds, not milliseconds.**",
      "",
      "Line 61 divides the deficit by a per-second rate.",
      "",
      "Example: `retryAfterMs(4, 0)` after draining a `RateLimiter(10, 2, 0)` returns 2, expected 2000.",
      "",
      "Fix:",
      "```ts",
      "return (deficit / this.refillPerSec) * 1000;",
      "```",
      "Add a test with a non-zero deficit.",
      "",
      "<details><summary>Verification</summary>",
      "",
      "Reproduced: `retryAfterMs(4, 0)` returns 2 while `available(2000)` is 4, so the wait is 2000 ms.",
      "",
      "</details>",
    ].join("\n"));
    expectInert(formatComment(realistic), DETAILS);
  });

  test("Markdown inside the folded verification is rendered, not shown as text", () => {
    const html = new MarkdownIt({ html: true }).render(formatComment(realistic));
    expect(html).toContain("<details><summary>Verification</summary>\n<p>Reproduced: <code>retryAfterMs(4, 0)</code>");
    expect(html).toContain("<pre><code class=\"language-ts\">return (deficit / this.refillPerSec) * 1000;\n</code></pre>");
  });

  test("model text cannot close the verification block nor add HTML of its own", () => {
    const comment = formatComment({ ...realistic, verification: "</details>\n\n<script>x</script>\n\n<details>" });
    expectInert(comment, DETAILS);
    const blocks = new MarkdownIt({ html: true }).parse(comment, {}).filter((t) => t.type === "html_block");
    expect(blocks.map((t) => t.content.trim())).toEqual(DETAILS.html);
  });

  test("no verification block when the finding has no verification text", () => {
    expect(formatComment({ ...realistic, verification: "  " })).not.toContain("<details>");
  });

  test("a field past its display length is cut on a word, marked, and a cut code block still closes", () => {
    const long = {
      ...realistic,
      problem: "Bad. " + "word ".repeat(400),
      example: "```ts\n" + "call(); ".repeat(200),
    };
    const comment = formatComment(long);
    expectInert(comment, DETAILS);
    // In prose the mark is escaped, in code it is kept as is.
    expect(comment).toContain(`word${inertMarkdown(CUT_MARK)}\n\nExample:`);
    expect(comment).toContain(`call();${CUT_MARK}\n\`\`\`\n\nFix:`);
    expect(comment.length).toBeLessThan(DISPLAY_LENGTH.problem + DISPLAY_LENGTH.example + 600);
  });
});

describe("titles", () => {
  test("the title is the first sentence, outside code and abbreviations", () => {
    expect(splitTitle("A is wrong. Rest here.")).toEqual({ title: "A is wrong.", rest: "Rest here." });
    expect(splitTitle("Use e.g. `a. B` here. Next")).toEqual({ title: "Use e.g. `a. B` here.", rest: "Next" });
    expect(splitTitle("What? Yes.")).toEqual({ title: "What?", rest: "Yes." });
    expect(splitTitle("1.5h is read as 5h")).toEqual({ title: "1.5h is read as 5h", rest: "" });
    expect(splitTitle("First line\n\n  second line")).toEqual({ title: "First line", rest: "  second line" });
    expect(splitTitle("```ts\ncode\n```")).toEqual({ title: "", rest: "```ts\ncode\n```" });
  });

  test("a problem that opens with code has no bold title", () => {
    const comment = formatComment({ ...realistic, problem: "```ts\n@x\n```" });
    expect(comment).toStartWith("\n```ts\n@x\n```\n\nExample:");
    expectInert(comment, DETAILS);
  });
});

describe("long dashes", () => {
  test("em and en dashes become hyphens", () => {
    expect(plainDashes("a\u2014b, c \u2014 d, e \u2013 f, pages 1\u20135")).toBe("a - b, c - d, e - f, pages 1-5");
  });

  test("nothing published holds one, prose or code", () => {
    const dashed = "x \u2014 y \u2013 z";
    const finding = {
      file: "a.ts", line: 1, problem: `Wrong \u2014 badly. ${dashed}`, example: "`a\u2014b`",
      suggestion: "```ts\nconst s = \"\u2014\";\n```", verification: dashed,
    };
    for (const text of [formatComment(finding), reviewBody(report({}), [finding], { inline: false })]) {
      expect(text).not.toMatch(/[\u2013\u2014]/);
      expect(text).toContain("Wrong - badly.");
    }
  });
});

describe("links built from trusted data", () => {
  test("a file line at the head commit", () => {
    expect(blobUrl(REPO, HEAD, "src/a.ts", 3)).toBe(`${BLOB}/src/a.ts#L3`);
    expect(locationLink("src/a.ts", 3, HEAD, REPO)).toBe(`[\`src/a.ts:3\`](${BLOB}/src/a.ts#L3)`);
    expect(locationLink("src/a.ts", 3, HEAD)).toBe("`src/a.ts:3`");
  });

  test("every character of a hostile path that a URL could read is percent-encoded", () => {
    const path = "dir/we ird (1)#?&[]`<>\"'\\%2e%2e/@octocat).ts";
    const url = blobUrl(REPO, HEAD, path, 7)!;
    expect(url).toBe(
      `${BLOB}/dir/we%20ird%20%281%29%23%3F%26%5B%5D%60%3C%3E%22%27%5C%252e%252e/%40octocat%29.ts#L7`,
    );
    expect(new URL(url).pathname).toStartWith(`/NeoTamia/ntreview-sandbox/blob/${HEAD}/dir/`);
    const link = locationLink(path, 7, HEAD, REPO);
    expectInert(link, { links: [url] });
    const tokens = new MarkdownIt().parseInline(link, {})[0]!.children!;
    expect(tokens.map((t) => t.type)).toEqual(["link_open", "code_inline", "link_close"]);
    expect(tokens[0]!.attrGet("href")).toBe(url);
  });

  test("no link when a part is not a GitHub name or the path could resolve elsewhere", () => {
    for (const path of ["../../evil", "a/./b", "a//b", "/abs", "a/", "a/.."]) {
      expect(blobUrl(REPO, HEAD, path, 1)).toBeNull();
      expect(locationLink(path, 1, HEAD, REPO)).toBe(codeSpan(`${path}:1`));
    }
    expect(blobUrl({ owner: "o/../x", repo: "r" }, HEAD, "a.ts", 1)).toBeNull();
    expect(blobUrl({ owner: "o", repo: "r?x" }, HEAD, "a.ts", 1)).toBeNull();
    expect(blobUrl(REPO, "main", "a.ts", 1)).toBeNull();
    expect(blobUrl(REPO, HEAD, "a.ts", 0)).toBeNull();
    expect(blobUrl(REPO, HEAD, "a".repeat(1_001), 1)).toBeNull();
  });
});

describe("review summary", () => {
  const second = {
    file: "src/duration.ts", line: 21, problem: "parseDuration accepts \"1h30\" and drops the 30.",
    example: "`parseDuration(\"1h30\")` returns 3600000, expected a throw.", suggestion: "Anchor the pattern.",
    verification: "Reproduced with the regex of line 21.",
  };
  const full = {
    ...report({ files: ["src/rate-limit.ts", "src/duration.ts", "test/a.test.ts", "bun.lock"], omitted: ["bun.lock"] }),
    head: HEAD,
    model: "mistral-5-0-flash",
    verifyModel: "zai-glm-5-3",
    review: {
      routing: { deep: false, changedLines: 131, secondPass: "complex" },
      passes: [{ model: "mistral-5-0-flash" }, { model: "deepseek-v4" }],
      invalid: [{ error: "Not an added line of the diff: src/a.ts:9" }],
      droppedByCap: 1,
    },
    verification: {
      verdicts: [{ verdict: "confirm" }, { verdict: "confirm" }, { verdict: "reject" }, { verdict: "unverified" }],
      rejected: 1,
    },
    compatibilityRisks: [],
    findings: [realistic, second],
    incremental: { previousHead: "a".repeat(40), mode: "incremental", reusedFiles: ["test/a.test.ts"] },
  } as unknown as ReviewReport;

  test("a realistic summary: verdict, linked list, what was not posted, unreviewed files, scope", () => {
    const body = reviewBody(full, full.findings, { repository: REPO });
    expect(body).toBe([
      "**2 confirmed issues**",
      "",
      `- [\`src/rate-limit.ts:61\`](${BLOB}/src/rate-limit.ts#L61): retryAfterMs returns seconds, not milliseconds.`,
      `- [\`src/duration.ts:21\`](${BLOB}/src/duration.ts#L21): parseDuration accepts "1h30" and drops the 30.`,
      "",
      "Not posted: 1 rejected by verification, 1 left unverified, 1 set aside as invalid, " +
        "1 over the verification cap.",
      "",
      "**Not reviewed.** No model read these files, so this review says nothing about them:",
      "",
      "- 1 lock file(s) left out of an oversized diff: `bun.lock`",
      "",
      "Incremental review of 4 files (1 unchanged since " +
        "[`aaaaaaa`](https://github.com/NeoTamia/ntreview-sandbox/commit/" + "a".repeat(40) + "), not read again) " +
        `at [\`37ef90a\`](${COMMIT}), by \`mistral-5-0-flash\` and \`deepseek-v4\`, verified by \`zai-glm-5-3\`.`,
    ].join("\n"));
    expectInert(body, {
      links: [`${BLOB}/src/rate-limit.ts#L61`, `${BLOB}/src/duration.ts#L21`, COMMIT,
        "https://github.com/NeoTamia/ntreview-sandbox/commit/" + "a".repeat(40)],
    });
  });

  test("findings posted on an earlier head are counted, not listed", () => {
    expect(reviewBody(full, [second], { repository: REPO })).toStartWith("**1 new confirmed issue** (1 already posted)\n");
    expect(reviewBody(full, [], { repository: REPO })).toStartWith("**No new confirmed issue** (2 already posted)\n");
  });

  test("a deep review says so", () => {
    const deep = { ...full, incremental: undefined, review: { ...full.review, routing: { deep: true } } } as never;
    expect(reviewBody(deep, [realistic])).toEndWith(
      "Deep review of 4 files at `37ef90a`, by `mistral-5-0-flash` and `deepseek-v4`, verified by `zai-glm-5-3`.",
    );
  });

  test("the list is capped", () => {
    const findings = Array.from({ length: MAX_LISTED_FINDINGS + 3 }, (_, i) => ({ ...realistic, line: i + 1 }));
    const body = reviewBody({ ...full, findings } as ReviewReport, findings, { repository: REPO });
    expect(body).toContain(`#L${MAX_LISTED_FINDINGS}): retryAfterMs`);
    expect(body).not.toContain(`#L${MAX_LISTED_FINDINGS + 1})`);
    expect(body).toContain("\n- and 3 more\n");
    expect(body.split("\n").length).toBeLessThanOrEqual(25);
  });

  test("hostile model text in a listed title stays inert, and only our links are links", () => {
    const hostile = {
      ...realistic,
      problem: "@octocat see #12, owner/repo#4 and https://evil.example [x](https://evil.example) <img src=x> " +
        "![i](https://t.example/p.png) `@a`$`b`$. Rest @b.",
    };
    const body = reviewBody({ ...full, findings: [hostile] } as ReviewReport, [hostile], { repository: REPO });
    expectInert(body, {
      links: [`${BLOB}/src/rate-limit.ts#L61`, COMMIT, "https://github.com/NeoTamia/ntreview-sandbox/commit/" + "a".repeat(40)],
    });
    expect(body).not.toContain("Rest");
    // The model text alone is checked with no link allowed at all.
    const item = body.split("\n").find((line) => line.includes("octocat"))!;
    expectInert(item.slice(item.indexOf("): ") + 3));
  });

  test("hostile model text in an inline comment stays inert, with no link allowed", () => {
    const hostile = {
      file: "src/a.ts", line: 3,
      problem: "[x](https://evil.example). <details><summary>y</summary>",
      example: "<!--", suggestion: "@org/team", verification: "</details> [z](javascript:alert(1))",
    };
    expectInert(formatComment(hostile), DETAILS);
  });
});

describe("model text sent to GitHub", () => {
  const hostile = {
    file: "src/a.ts",
    line: 3,
    problem: "@octocat look: #12 and https://github.com/o/r/issues/1 <!-- hidden -->",
    example: "```ts\nunclosed @Override",
    suggestion: "Ping @org/team ![x](https://t.example/p.png) [x](https://evil.example)",
    verification: "owner/repo#4 GH-5 &#64;octocat <img src=x> $`@a`$",
  };

  test("an inline comment holds no mention, reference, link, image or HTML", () => {
    const comment = formatComment(hostile);
    expectInert(comment, DETAILS);
    expect(comment).toStartWith("**`@octocat` look: `#12` and `https://github.com/o/r/issues/1` \\<!-- hidden -->**\n\n");
  });

  test("a fence left open by one field is closed before the next label", () => {
    expect(formatComment(hostile)).toContain("Example:\n```ts\nunclosed @Override\n```\n\nFix: ");
  });

  test("model text is made inert once, from the raw text", () => {
    const finding = { ...hostile, problem: "a\\b", example: "c", suggestion: "d", verification: "e" };
    expect(formatComment(finding)).toStartWith("**a\\\\b**\n\nExample: c\n\nFix: d\n\n");
    for (const field of ["example", "suggestion", "verification"] as const) {
      expect(formatComment(hostile)).toContain(inertMarkdown(hostile[field]));
    }
  });

  test("findings written in the body after a 422 are inert too", () => {
    const body = reviewBody(report({ deferred: ["@x.ts"] }), [hostile, { ...hostile, line: 4 }], { inline: false });
    expectInert(body, DETAILS);
    expect(body).toContain("#### `src/a.ts:3`\n\n**`@octocat` look");
    expect(body).toContain("#### `src/a.ts:4`");
  });

  test("a cut at any length never leaves half a code span", () => {
    const text = "see @a, `@b` and #1 ```\n@c\n``` then https://github.com/o/r/issues/1 and $`@d`$";
    const pieces = inertPieces(text);
    const full = pieces.map((piece) => piece.text).join("");
    for (let max = 0; max <= full.length; max++) {
      const cut = cutPieces(pieces, max);
      expect(cut.length).toBeLessThanOrEqual(max);
      expect(full.startsWith(cut)).toBe(true);
      // A cut fence stays open to the end, which keeps its text code.
      expectInert(cut);
    }
    expect(cutPieces(pieces, full.length)).toBe(full);
  });

  test("a body cut to fit GitHub's limit never ends inside a code span", () => {
    // Every field is made of spans of every kind, and the shift moves the cut
    // by one character over them, far past GitHub's limit.
    const spans = " @octocat `@Override` #12".repeat(60);
    const filler = { ...hostile, problem: spans, example: spans, suggestion: spans, verification: spans };
    const fillers = Array.from({ length: 40 }, (_, i) => ({ ...filler, line: i + 10 }));
    for (let shift = 0; shift < 400; shift += 3) {
      const first = { ...filler, problem: "y".repeat(shift) + spans };
      const body = reviewBody(report({}), [first, ...fillers], { inline: false });
      expect(body.length).toBeLessThanOrEqual(MAX_BODY_LENGTH);
      expect(body).toContain("They are cut to fit GitHub's limit");
      expectInert(body, DETAILS);
    }
  });

  test("the local report keeps the raw model text", () => {
    const finding = { ...hostile };
    formatComment(finding);
    reviewBody(report({}), [finding], { inline: false });
    expect(finding).toEqual(hostile);
  });
});
