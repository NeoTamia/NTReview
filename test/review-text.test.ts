import { describe, expect, test } from "bun:test";
import MarkdownIt from "markdown-it";
import { inertMarkdown, inertPieces, plainDashes } from "../src/github/model-text.ts";
import {
  blobUrl,
  codeSpan,
  CODE_LENGTH,
  CUT_NOTE,
  cutPieces,
  DISPLAY_LENGTH,
  fencedFix,
  formatComment,
  locationLink,
  MAX_BODY_LENGTH,
  MAX_LISTED_FILES,
  MAX_LISTED_FINDINGS,
  reviewBody,
  riskOf,
  riskText,
  SMALL_CHANGE_LINES,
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

/**
 * Every link of `markdown`, in order, as markdown-it reads them, but the
 * mailto: links GitHub makes of an email address left as text (model-text.ts).
 */
function links(markdown: string): string[] {
  return new MarkdownIt({ html: true, linkify: true }).parse(markdown, {})
    .flatMap((token) => token.children ?? [])
    .filter((token) => token.type === "link_open")
    .map((token) => String(token.attrGet("href")))
    .filter((href) => !href.startsWith("mailto:"));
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
      .toBe("**1 confirmed issue** · Risk: 4/5 High (1 without severity, partial review)\n\n- `a.ts:1`: Bad.\n\nFull review of 0 files.");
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
    expect(body).toStartWith("**No confirmed issue** · Risk: Unknown (partial review)\n\n**Not reviewed.**");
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

  test("a field past its display length is cut after a word, never inside code, and says so", () => {
    const long = { ...realistic, problem: "Bad. More " + "word ".repeat(400), example: "`call()` ".repeat(100) };
    const comment = formatComment(long);
    expectInert(comment, DETAILS);
    expect(comment).toContain(`word ${CUT_NOTE}\n\nExample:`);
    // Whole code spans only, then the note.
    expect(comment).toMatch(/Example: (`call\(\)` )+`call\(\)` _\(cut, the full text is in the NTReview report\)_\n\nFix:/);
    expect(comment.length).toBeLessThan(DISPLAY_LENGTH.problem + DISPLAY_LENGTH.example + 600);
  });

  test("a fix longer than its display length keeps its code whole", () => {
    const code = "```ts\n" + "const value = compute(input);\n".repeat(30) + "```";
    const comment = formatComment({ ...realistic, suggestion: `${code}\nThen run ${"the tests ".repeat(10)}` });
    expect(comment).toContain(`Fix:\n${code}\n${CUT_NOTE}\n\n<details>`);
    expectInert(comment, DETAILS);
    // Past CODE_LENGTH the code is left out rather than cut.
    const huge = "```ts\n" + "x;\n".repeat(CODE_LENGTH) + "```";
    expect(formatComment({ ...realistic, suggestion: huge })).toContain(`Fix: ${CUT_NOTE}\n\n<details>`);
    // Inline code past the display length stays whole too.
    const span = "`" + "a + ".repeat(200) + "b`";
    expect(formatComment({ ...realistic, suggestion: `${span} and more` })).toContain(`Fix: ${span} ${CUT_NOTE}`);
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

  test("a sentence ends before an upper case letter or a backtick only, and not after an abbreviation", () => {
    expect(splitTitle("Dr. Smith's parser fails. More.").title).toBe("Dr. Smith's parser fails.");
    expect(splitTitle("Returns null, etc. for empty input. More.").title).toBe("Returns null, etc. for empty input.");
    expect(splitTitle("Off by one. `limit` is 4.").title).toBe("Off by one.");
    expect(splitTitle("Use v2. then v3 fails").title).toBe("Use v2. then v3 fails");
  });

  test("only the ** pairs GitHub reads as strong emphasis leave the title", () => {
    expect(splitTitle("**Bug:** the limit is off. More.").title).toBe("Bug: the limit is off.");
    expect(splitTitle("**Off by one.** The limit is wrong.")).toEqual({ title: "Off by one.", rest: "The limit is wrong." });
    // In code, unpaired, or not emphasis, the asterisks stay and are escaped.
    for (const title of ["`a ** b` is wrong.", "**kwargs is lost.", "Passing **kwargs and **opts drops keys.",
      "Globs **/*.ts and **/*.tsx are not matched.", "2**3 equals 2**3 here.", "a ** b ** c."]) {
      expect(splitTitle(title).title).toBe(title);
    }
    expect(formatComment({ ...realistic, problem: "2**3 equals 2**3 here." }))
      .toStartWith("**2\\*\\*3 equals 2\\*\\*3 here.**\n");
    const html = new MarkdownIt().render(formatComment({ ...realistic, problem: "Globs **/*.ts and **/*.tsx fail." }));
    expect(html).toStartWith("<p><strong>Globs **/*.ts and **/*.tsx fail.</strong></p>");
  });

  test("a lone backtick in a title is escaped, and initials do not end it", () => {
    expect(splitTitle("Use `foo. Bar baz.")).toEqual({ title: "Use `foo.", rest: "Bar baz." });
    expect(formatComment({ ...realistic, problem: "The ` character is lost. More." }))
      .toStartWith("**The \\` character is lost.**\n");
    expect(splitTitle("The U.S. Army fails. More.").title).toBe("The U.S. Army fails.");
  });

  test("* and _ in a bold title are escaped, code is not", () => {
    expect(formatComment({ ...realistic, problem: "Fails on *.ts globs. More." })).toStartWith("**Fails on \\*.ts globs.**");
    expect(formatComment({ ...realistic, problem: "__init__.py and *args break `a_b*c`." }))
      .toStartWith("**\\_\\_init\\_\\_.py and \\*args break `a_b*c`.**\n\n");
    const html = new MarkdownIt().render(formatComment({ ...realistic, problem: "__init__.py and *args break." }));
    expect(html).toStartWith("<p><strong>__init__.py and *args break.</strong></p>");
  });

  test("a problem that opens with code has no bold title", () => {
    const comment = formatComment({ ...realistic, problem: "```ts\n@x\n```" });
    expect(comment).toStartWith("\n```ts\n@x\n```\n\nExample:");
    expectInert(comment, DETAILS);
  });

  test("a lone or Windows carriage return is a line break for the title too", () => {
    // Reported by review: the title held a fenced block, its closing fence
    // got the ** of the bold, and code and prose swapped from there on.
    const finding = {
      ...realistic,
      problem: "Bug here\r```\rx\r```",
      example: "```\n@octocat see <img src=\"https://example.com/p.png\"> and https://example.com/x #1\n```",
    };
    const comment = formatComment(finding);
    expect(comment).toStartWith("**Bug here**\n\n\n```\nx\n```\n\nExample:\n```\n@octocat");
    expectInert(comment, DETAILS);
    for (const problem of ["a\r\nb", "a\rb", "a. B\r```\r@x"]) expectInert(formatComment({ ...finding, problem }), DETAILS);
  });
});

describe("long dashes", () => {
  test("em and en dashes become hyphens", () => {
    expect(plainDashes("a\u2014b, c \u2014 d, e \u2013 f, pages 1\u20135")).toBe("a - b, c - d, e - f, pages 1-5");
  });

  test("prose loses them, code keeps the model's bytes", () => {
    const finding = {
      file: "a.ts", line: 1, problem: "Wrong \u2014 badly. x \u2013 y", example: "`s.replace(/\u2014/g, \"-\")`",
      suggestion: "```py\nif a:\n    \u2014 b\n```", verification: "see https://x.example\u2014then",
    };
    for (const text of [formatComment(finding), reviewBody(report({}), [finding], { inline: false })]) {
      expect(text).toContain("Wrong - badly. x - y");
      expect(text).toContain("`s.replace(/\u2014/g, \"-\")`");
      expect(text).toContain("```py\nif a:\n    \u2014 b\n```");
      expect(text).toContain("`https://x.example` - then");
    }
  });

  test("a dash that starts a line opens no list item and makes no heading", () => {
    const comment = formatComment({ ...realistic, verification: "Title\n\u2014\nrest\n  \u2014 more" });
    expect(comment).toContain("Title\n\\-\nrest\n  \\- more");
    const html = new MarkdownIt({ html: true }).render(comment);
    expect(html).toContain("<p>Title\n-\nrest\n- more</p>");
  });
});

describe("links built from trusted data", () => {
  test("a file line at the head commit", () => {
    expect(blobUrl(REPO, HEAD, "src/a.ts", 3)).toBe(`${BLOB}/src/a.ts#L3`);
    expect(locationLink("src/a.ts", 3, HEAD, REPO)).toBe(`[\`src/a.ts:3\`](${BLOB}/src/a.ts#L3)`);
    expect(locationLink("src/a.ts", 3, HEAD)).toBe("`src/a.ts:3`");
  });

  test("every character of a hostile path that a URL could read is percent-encoded", () => {
    const path = "dir/we ird (1)#?&{}`<>\"'%2e%2e/@octocat).ts";
    const url = blobUrl(REPO, HEAD, path, 7)!;
    expect(url).toBe(
      `${BLOB}/dir/we%20ird%20%281%29%23%3F%26%7B%7D%60%3C%3E%22%27%252e%252e/%40octocat%29.ts#L7`,
    );
    expect(new URL(url).pathname).toStartWith(`/NeoTamia/ntreview-sandbox/blob/${HEAD}/dir/`);
    const link = locationLink(path, 7, HEAD, REPO);
    expectInert(link, { links: [url] });
    const tokens = new MarkdownIt().parseInline(link, {})[0]!.children!;
    expect(tokens.map((t) => t.type)).toEqual(["link_open", "code_inline", "link_close"]);
    expect(tokens[0]!.attrGet("href")).toBe(url);
  });

  test("no link for a path whose ] could end a link label, or with a backslash", () => {
    for (const path of ["\u{1f600}`]", "a]b[c", "a\\]b", "a\\b", "[a]]"]) {
      expect(blobUrl(REPO, HEAD, path, 60)).not.toBeNull();
      const item = `- ${locationLink(path, 60, HEAD, REPO)}`;
      expect(item).toBe(`- ${codeSpan(`${path}:60`)}`);
      expect(new MarkdownIt().render(item)).toContain("<li><code>");
    }
  });

  test("a path with balanced brackets keeps its link", () => {
    for (const path of ["x/[id]/page.tsx", "a[b", "[[a]]/b.ts"]) {
      const url = blobUrl(REPO, HEAD, path, 3)!;
      const item = `- ${locationLink(path, 3, HEAD, REPO)}`;
      expect(item).toBe(`- [${codeSpan(`${path}:3`)}](${url})`);
      expect(links(item)).toEqual([url]);
      expectInert(item, { links: [url] });
    }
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
    for (const name of [".", ".."]) {
      expect(blobUrl({ owner: name, repo: "r" }, HEAD, "a.ts", 1)).toBeNull();
      expect(blobUrl({ owner: "o", repo: name }, HEAD, "a.ts", 1)).toBeNull();
    }
    expect(blobUrl({ owner: ".github", repo: "a..b" }, HEAD, "a.ts", 1)).not.toBeNull();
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
      attempted: 4,
      rejected: 1,
    },
    compatibilityRisks: [],
    findings: [realistic, second],
    incremental: { previousHead: "a".repeat(40), mode: "incremental", reusedFiles: ["test/a.test.ts"] },
  } as unknown as ReviewReport;

  test("a realistic summary: verdict, linked list, what was not posted, unreviewed files, scope", () => {
    const body = reviewBody(full, full.findings, { repository: REPO });
    expect(body).toBe([
      "**2 confirmed issues** · Risk: 4/5 High (2 without severity, partial review)",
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
    const built = [`${BLOB}/src/rate-limit.ts#L61`, `${BLOB}/src/duration.ts#L21`,
      "https://github.com/NeoTamia/ntreview-sandbox/commit/" + "a".repeat(40), COMMIT];
    expectInert(body, { links: built });
    // Exactly the links we built, so that no forged one slips in.
    expect(links(body)).toEqual(built);
  });

  test("no verifier is named when no candidate was verified", () => {
    const none = { ...full, verification: { ...full.verification, attempted: 0 } } as ReviewReport;
    expect(reviewBody(none, [])).toEndWith("by `mistral-5-0-flash` and `deepseek-v4`.");
    expect(reviewBody(full, [])).toEndWith(", verified by `zai-glm-5-3`.");
  });

  test("findings posted on an earlier head are counted, not listed", () => {
    expect(reviewBody(full, [second], { repository: REPO })).toStartWith("**1 new confirmed issue** (1 reported earlier) · Risk: 4/5 High (2 without severity, partial review)\n");
    expect(reviewBody(full, [], { repository: REPO })).toStartWith("**No new confirmed issue** (2 reported earlier) · Risk: 4/5 High (2 without severity, partial review)\n");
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
    const built = [`${BLOB}/src/rate-limit.ts#L61`, "https://github.com/NeoTamia/ntreview-sandbox/commit/" + "a".repeat(40),
      COMMIT];
    expectInert(body, { links: built });
    expect(links(body)).toEqual(built);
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
    // A step of 7, prime with the 25-character period of the spans, still
    // puts the cut on every position of a span.
    for (let shift = 0; shift < 400; shift += 7) {
      const first = { ...filler, problem: "y".repeat(shift) + spans };
      const body = reviewBody(report({}), [first, ...fillers], { inline: false });
      expect(body.length).toBeLessThanOrEqual(MAX_BODY_LENGTH);
      expect(body).toContain("They are cut to fit GitHub's limit");
      expectInert(body, DETAILS);
    }
    // Each body is rendered by markdown-it: a slow CI runner needs more than 5 s.
  }, 30_000);

  test("the local report keeps the raw model text", () => {
    const finding = { ...hostile };
    formatComment(finding);
    reviewBody(report({}), [finding], { inline: false });
    expect(finding).toEqual(hostile);
  });
});

describe("seeded fuzz of everything published", () => {
  // Pieces that open, close or confuse Markdown, line breaks of every kind,
  // fences, long fields, dashes and paths a URL could read.
  const PARTS = [
    "`", "``", "```", "````", "~~~", "```ts", "~~~suggestion", "```mermaid", "@v", "@v/t", "\uff20v", "#9", "o/r#2",
    "GH-1", "abc1234@v", "a@b.co", "https://x.y", "www.x`y", "github.com/o/r/issues/1", "![i](u)", "[x](u)", "[x]: u",
    `[\`a:1\`](${BLOB}/x#L1)`, "_", "__", "*", "**", "\\", "$", "$`", "&", "&#64;", "<b>", "<!--", "</details>",
    "<details>", "<summary>", ">", "|", "|-|-|", " ", "    ", "\t", "\n", "\n\n", "\r", "\r\n", "\r```\r", "> ", "- ",
    "# ", "===", "---", "a", "A", ".", ". ", ". B", "! ", "? ", "e.g. ", "\u200b", "\u202e", "\n|-|-|\n", "`a|b`",
    "_@v_", "\u2014", "\u2013", " \u2014 ", "1\u20132", "\n\u2014 ", "word ".repeat(40), "`code span` ".repeat(15),
    "|", "|", ":", "\u2014", "\u2013", "|\u2014|\u2014|", "\n|\u2013|\u2013|\n", ":\u2013|\u2013:", "`@v | #9`", "`<b>|x`",
    "x".repeat(200), "```\n" + "line of code\n".repeat(25) + "```", "```\n" + "y".repeat(700),
  ];
  const PATHS = ["a", "src", "/", "..", ".", "%2e%2e", "#", "?", " ", ")", "]", "(", "`", "\n", "\r", "\u202e", "@v",
    "#1", "https://evil.example", "\\", "|", "*", "_", "x".repeat(90), "\u{1f600}"];

  test("comments and bodies, inline or not, hold only our links and tags", () => {
    let seed = 20261225;
    const next = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    const pick = (parts: string[], max: number) =>
      Array.from({ length: Math.floor(next() * max) }, () => parts[Math.floor(next() * parts.length)]).join("");
    const previous = "b".repeat(40);
    const linkOf = (file: string, line: number) => /[[\]\\]/.test(file) ? null : blobUrl(REPO, HEAD, file, line);
    let checked = 0;
    for (let round = 0; round < 250; round++) {
      const findings = Array.from({ length: Math.floor(next() * 3) + (next() < 0.1 ? 11 : 0) }, (_, k) => ({
        file: next() < 0.5 ? `src/f${k}.ts` : pick(PATHS, 8) || "a",
        line: 1 + Math.floor(next() * 500),
        problem: pick(PARTS, 14), example: pick(PARTS, 10), suggestion: pick(PARTS, 10),
        ...(next() < 0.6 ? { fix_code: pick(PARTS, 10) } : {}),
        ...(next() < 0.5 ? { severity: (["critical", "major", "minor"] as const)[Math.floor(next() * 3)] } : {}),
        verification: next() < 0.2 ? "" : pick(PARTS, 10),
      }));
      const incremental = next() < 0.3;
      const fuzzed = {
        ...report({ files: ["a"], deferred: next() < 0.3 ? [pick(PATHS, 6)] : [] }),
        head: HEAD, model: pick(PATHS, 3), verifyModel: pick(PATHS, 3), findings,
        verification: { attempted: findings.length, rejected: Math.floor(next() * 3), verdicts: [] },
        compatibilityRisks: [],
        review: { invalid: [], droppedByCap: 0, routing: { deep: next() < 0.2 }, passes: [{ model: pick(PATHS, 3) }] },
        ...(incremental ? { incremental: { mode: "incremental", reusedFiles: ["a"], previousHead: previous } } : {}),
      } as unknown as ReviewReport;
      const blobs = findings.map((f) => linkOf(f.file, f.line)).filter((url) => url !== null);
      const commits = [...(incremental ? [`https://github.com/NeoTamia/ntreview-sandbox/commit/${previous}`] : []), COMMIT];
      const allowed = { links: [...blobs, ...commits], html: DETAILS.html };
      for (const finding of findings) {
        const comment = formatComment(finding);
        expectInert(comment, DETAILS);
        expect(links(comment)).toEqual([]);
        checked++;
      }
      const inline = reviewBody(fuzzed, findings, { repository: REPO });
      expectInert(inline, allowed);
      const listed = findings.slice(0, MAX_LISTED_FINDINGS).map((f) => linkOf(f.file, f.line));
      expect(links(inline)).toEqual([...listed.filter((url) => url !== null), ...commits]);
      const body = reviewBody(fuzzed, findings, { inline: false, repository: REPO });
      expectInert(body, allowed);
      expect(body.length).toBeLessThanOrEqual(MAX_BODY_LENGTH);
      checked += 2;
    }
    expect(checked).toBeGreaterThan(500);
  });
});

describe("tables that a long dash could make", () => {
  // Reported by review: detection read the raw line "|\u2014|\u2014|", the output
  // showed "| - | - |", a delimiter row, and a code span holding a pipe was
  // split into cells, its mention, link and reference live.
  const hostile = "`@octocat | @octocat #1 https://example.com/x | <img src=x>`";
  const rows = ["|\u2014|\u2014|", "|\u2013|\u2013|", "\u2013|\u2013", ":\u2013|\u2013:", "> |\u2014|\u2014|", " \u2014 | \u2014 "];

  test("every field, the verification and the summary stay inert", () => {
    for (const row of rows) {
      const text = `${hostile}\n${row}`;
      const quoted = row.startsWith(">") ? `> ${hostile}\n${row}` : text;
      for (const finding of [
        { ...realistic, example: quoted }, { ...realistic, suggestion: `${text}\nrow | row` },
        { ...realistic, problem: `Bug here.\n${text}` }, { ...realistic, verification: `x\n\n${text}` },
      ]) {
        const comment = formatComment(finding);
        expectInert(comment, DETAILS);
        // The span holding a pipe is shown as text: a cell cannot split it.
        expect(comment).not.toContain("`@octocat | @octocat");
        expectInert(reviewBody(report({}), [finding], { inline: false }), DETAILS);
      }
    }
  });

  test("a cut never leaves a delimiter row as the last line", () => {
    const finding = { ...realistic, suggestion: `\`@a | @b\`\n|-|-| ${"w".repeat(700)}` };
    const comment = formatComment(finding);
    expect(comment).toContain(`Fix: \`@a | @b\` ${CUT_NOTE}\n\n<details>`);
    expectInert(comment, DETAILS);
    const pieces = inertPieces("`@a | @b`\n|-|-| words");
    expect(cutPieces(pieces, pieces.map((p) => p.text).join("").length - 6)).toBe("`@a | @b`");
  });

  test("targeted fuzz: a header row of spans holding pipes over a delimiter row of mixed dashes", () => {
    let seed = 974;
    const next = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    const one = <T>(parts: T[]) => parts[Math.floor(next() * parts.length)]!;
    const SPANS = ["`@v | #9`", "`a|b`", "`<b>|https://x.y`", "`@v|`", "`|@v`", "@v", "#9", "x", "`x`"];
    const DASHES = ["-", "\u2014", "\u2013"];
    // GitHub makes a table when both rows have as many cells: the rows are
    // built that way, then the pipes between the spans line up with them.
    const row = (cells: string[], edge: boolean) => (edge ? "| " : "") + cells.join(" | ") + (edge ? " |" : "");
    for (let round = 0; round < 3_000; round++) {
      const width = 1 + Math.floor(next() * 3);
      const header = Array.from({ length: width }, () => one(SPANS));
      const delimiter = Array.from({ length: width + (next() < 0.8 ? 0 : 1) }, () =>
        (next() < 0.3 ? ":" : "") + Array.from({ length: 1 + Math.floor(next() * 3) }, () => one(DASHES)).join("") +
        (next() < 0.3 ? ":" : ""));
      const quote = next() < 0.15 ? "> " : "";
      const text = [quote + row(header, next() < 0.5), quote + row(delimiter, next() < 0.5)]
        .join(next() < 0.2 ? "\r\n" : "\n");
      const field = Math.floor(next() * 4);
      const finding = {
        ...realistic,
        ...(field === 0 ? { problem: `Bug here.\n${text}` } : field === 1 ? { example: text }
          : field === 2 ? { suggestion: text + " word".repeat(Math.floor(next() * 200)) } : { verification: text }),
      };
      expectInert(formatComment(finding), DETAILS);
      expectInert(reviewBody(report({}), [finding, { ...finding, line: 2 }], { inline: false }), DETAILS);
    }
  });
});

describe("cuts that keep code", () => {
  test("no cut note when every piece was kept, only code went past the display length", () => {
    const code = "```ts\n" + "const value = compute(input);\n".repeat(22) + "```";
    expect(formatComment({ ...realistic, suggestion: code })).toContain(`Fix:\n${code}\n\n<details>`);
    expect(formatComment({ ...realistic, example: "`" + "x".repeat(450) + "`" })).not.toContain(CUT_NOTE);
  });

  test("a second code block is kept while the field fits CODE_LENGTH", () => {
    const two = "```\n" + "a".repeat(650) + "\n```\n```\n" + "b".repeat(100) + "\n```";
    const comment = formatComment({ ...realistic, suggestion: two });
    expect(comment).toContain(`Fix:\n${two}\n\n<details>`);
    expect(comment).not.toContain(CUT_NOTE);
  });

  test("summary titles escape * and _ too", () => {
    const starred = { ...realistic, problem: "Delay lands in [backoff, 2*backoff] and reaches 2*maxDelayMs, see snake_case." };
    const body = reviewBody({ ...report({}), findings: [starred] } as ReviewReport, [starred]);
    expect(body).toContain("in \\[backoff, 2\\*backoff] and reaches 2\\*maxDelayMs, see snake\\_case.");
    expect(new MarkdownIt().render(body)).not.toContain("<em>");
  });

  test("a dash after a list or quote marker opens no nested item", () => {
    const comment = formatComment({ ...realistic, verification: "1. \u2014 x\n> \u2014 y\n- \u2013 z" });
    expect(comment).toContain("1. \\- x\n> \\- y\n- \\- z");
    const html = new MarkdownIt().render(comment);
    expect(html).toContain("<li>- x</li>");
    expect(html).not.toMatch(/<li>\s*<ul>/);
  });
});

describe("a fix written as bare code", () => {
  // The three fixes of a live review, as the model wrote them.
  const lru = "const value = this.entries.get(key);\n" +
    "if (value !== undefined) { this.entries.delete(key); this.entries.set(key, value); }\nreturn value;";
  const floor = "const base = Math.floor(totalCents / parts);";
  const pad = 'return `${sign}${euros},${String(rest).padStart(2, "0")} €`;';

  test("goes in a block labelled from the file", () => {
    expect(fencedFix(lru, "src/lru.ts")).toBe("```ts\n" + lru + "\n```");
    expect(fencedFix(floor, "src/money.py")).toBe("```python\n" + floor + "\n```");
    expect(fencedFix(pad, "src/money.ts")).toBe("```ts\n" + pad + "\n```");
    expect(fencedFix("Math.floor(total / parts)", "a.ts")).toBe("```ts\nMath.floor(total / parts)\n```");
    expect(fencedFix("base = total // parts", "a.py")).toBe("```python\nbase = total // parts\n```");
    expect(fencedFix(floor, "Makefile")).toBe("```\n" + floor + "\n```");
  });

  test("renders as one code block, the code byte for byte", () => {
    const comment = formatComment({ ...realistic, file: "src/lru.ts", suggestion: lru });
    expect(comment).toContain("Fix:\n```ts\n" + lru + "\n```");
    const html = new MarkdownIt().render(comment);
    expect(html).toContain('<pre><code class="language-ts">');
    const pre = formatComment({ ...realistic, file: "src/money.ts", suggestion: pad });
    expect(new MarkdownIt().render(pre)).toContain("padStart(2, &quot;0&quot;)} €`;\n</code></pre>");
  });

  test("leaves prose, mixed text and written code as they are", () => {
    for (const text of [
      "Use Math.floor instead of Math.round.",
      "Use Math.floor so the shares always sum to the total;",
      "Replace line 8 with `const base = Math.floor(totalCents / parts);`",
      "`const base = Math.floor(totalCents / parts);`",
      "```ts\nconst a = 1;\n```",
      "const a = 1;\nThen the shares sum to the total.",
      "",
    ]) {
      expect(fencedFix(text, "a.ts")).toBe(text);
    }
  });

  test("keeps a mention in it inert", () => {
    const comment = formatComment({ ...realistic, suggestion: "notify(@alice);" });
    expect(new MarkdownIt().render(comment)).toContain("<pre><code");
    expect(comment).toContain("```ts\nnotify(@alice);\n```");
  });
});

describe("the code of a fix, in its own field", () => {
  const floor = "const base = Math.floor(totalCents / parts);";

  test("is always a block labelled from the file, after the sentence", () => {
    const comment = formatComment({ ...realistic, file: "src/money.ts", suggestion: "Floor the base share.", fix_code: floor });
    expect(comment).toContain("Fix: Floor the base share.\n```ts\n" + floor + "\n```\n\n<details>");
    expect(new MarkdownIt().render(comment)).toContain('<pre><code class="language-ts">' + floor);
  });

  test("keeps its indentation and the backticks it holds, byte for byte", () => {
    const code = "if (a) {\n  return `${x}`;\n}\n```\nafter";
    const comment = formatComment({ ...realistic, suggestion: "s", fix_code: code });
    const html = new MarkdownIt().render(comment);
    expect(html).toContain("<pre><code class=\"language-ts\">if (a) {\n  return `${x}`;\n}\n```\nafter\n</code></pre>");
  });

  test("keeps mentions, links and HTML inert", () => {
    const code = "notify(@alice); // see #12 https://example.com <img src=x>";
    const html = new MarkdownIt({ html: true, linkify: true }).render(
      formatComment({ ...realistic, suggestion: "s", fix_code: code }),
    );
    expect(html).toContain("<pre><code class=\"language-ts\">notify(@alice); // see #12 https://example.com &lt;img src=x&gt;");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<a ");
  });

  test("is left out whole past the code limit, never cut", () => {
    const code = "x();\n".repeat(CODE_LENGTH);
    const comment = formatComment({ ...realistic, suggestion: "Call x.", fix_code: code });
    expect(comment).toContain(`Fix: Call x. ${CUT_NOTE}\n\n<details>`);
    expect(comment).not.toContain("x();");
  });

  test("a block at the code limit is kept, one past it is left out with a spaced note", () => {
    // Reported by review: a block of exactly CODE_LENGTH was left out, the note glued to the sentence.
    const fits = "x".repeat(CODE_LENGTH - 10);
    const at = formatComment({ ...realistic, file: "a.ts", suggestion: "Guard the value.", fix_code: fits });
    expect(at).toContain("```ts\n" + fits + "\n```");
    const over = formatComment({ ...realistic, file: "a.ts", suggestion: "Guard the value.", fix_code: fits + "x" });
    expect(over).toContain(`Fix: Guard the value. ${CUT_NOTE}\n\n<details>`);
  });

  test("an empty one shows the sentence as written, a missing one the suggestion as before", () => {
    // Reported by review: a one-sentence fix such as "return early" read as code.
    expect(formatComment({ ...realistic, suggestion: "s", fix_code: "\u200b\u202e " })).toContain("Fix: s\n\n<details>");
    for (const suggestion of ["return early", "await the promise", "x = 1 is wrong"]) {
      expect(formatComment({ ...realistic, suggestion, fix_code: "" })).toContain(`Fix: ${suggestion}\n\n<details>`);
    }
    expect(formatComment({ ...realistic, suggestion: "return early" })).toContain("Fix:\n```ts\nreturn early\n```");
  });
});

describe("severity and risk", () => {
  test("a comment names the severity in its title, from the enum only", () => {
    expect(formatComment({ ...realistic, severity: "major" })).toStartWith("**Major: retryAfterMs returns seconds");
    expect(formatComment({ ...realistic, problem: "```ts\nx\n```", severity: "critical" })).toStartWith("**Critical**\n\n");
    expect(formatComment(realistic)).toStartWith("**retryAfterMs returns seconds");
  });

  test("the summary lists the severity and gives the risk of the findings still present, from 1 to 5", () => {
    const base = report({});
    const at = (severity?: "critical" | "major" | "minor", line = 61) => ({ ...realistic, line, ...(severity ? { severity } : {}) });
    // A review that read and settled everything, so that the level says no more.
    const settled = {
      ...base, review: { ...base.review, passes: [{ model: "m" }], droppedByCap: 0, routing: {} },
      verification: { verdicts: [], errors: [] },
    } as unknown as ReviewReport;
    const of = (...findings: ReturnType<typeof at>[]) => riskOf({ ...settled, findings } as ReviewReport);
    // No finding: a level only for a review that read and settled everything.
    expect(riskOf({ ...base, findings: [] } as ReviewReport)).toEqual({ level: null, label: "Unknown", why: "partial review" });
    // Findings of a partial review keep their level and say the review was partial.
    expect(riskOf({ ...base, findings: [at("minor")] } as ReviewReport).why).toBe("1 minor, partial review");
    const full = (extra: Record<string, unknown> = {}, changedLines = 42) => riskOf({
      ...base, findings: [], review: { ...base.review, passes: [{ model: "m" }], droppedByCap: 0, routing: { changedLines } },
      verification: { verdicts: [], errors: [] }, ...extra,
    } as unknown as ReviewReport);
    expect(full()).toEqual({ level: 1, label: "Minimal", why: "no confirmed issue in 42 changed lines" });
    expect(full({}, SMALL_CHANGE_LINES + 1).level).toBe(2);
    expect(full({ verification: { verdicts: [{ verdict: "unverified" }], errors: [] } }).level).toBeNull();
    expect(full({ diff: { ...base.diff, deferred: ["a.ts"] } }).level).toBeNull();
    expect(full({ diff: { ...base.diff, omitted: ["bun.lock"] } }).level).toBe(1);
    // The size is the whole pull request's, even when an incremental review read one push.
    expect(full({ diff: { ...base.diff, changedLines: 5000 } }, 10)).toEqual({
      level: 2, label: "Low", why: "no confirmed issue in 5000 changed lines",
    });
    // A compatibility risk is no confirmed issue, but not a minimal risk either.
    expect(full({ compatibilityRisks: [realistic] })).toEqual({
      level: 2, label: "Low", why: "no confirmed issue in 42 changed lines, 1 compatibility risk",
    });
    expect(of(at("minor", 1), at("minor", 2))).toEqual({ level: 3, label: "Moderate", why: "2 minor" });
    expect(of(at("minor", 1), at("major", 2))).toEqual({ level: 4, label: "High", why: "1 major, 1 minor" });
    expect(of(at("minor", 1), at(undefined, 2)).level).toBe(4);
    expect(of(at("major", 1), at("critical", 2))).toEqual({ level: 5, label: "Critical", why: "1 critical, 1 major" });
    // A finding both in the report and listed counts once.
    expect(riskOf({ ...settled, findings: [at("minor")] } as ReviewReport, [at("minor")]).why).toBe("1 minor");
    const body = reviewBody({ ...settled, findings: [at("minor")] } as ReviewReport, [at("minor")]);
    expect(body).toStartWith("**1 confirmed issue** · Risk: 3/5 Moderate (1 minor)\n\n- **Minor** `src/rate-limit.ts:61`: retryAfterMs");
    expect(riskText({ level: null, label: "Unknown", why: "partial review" })).toBe("Risk: Unknown (partial review)");
  });
});
