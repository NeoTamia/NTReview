import { describe, expect, test } from "bun:test";
import { inertMarkdown, inertPieces, isDelimiterRow, plainDashes } from "../src/github/model-text.ts";
import { codeSpan } from "../src/github/review-text.ts";
import { expectInert, problems } from "./inert.ts";

describe("mentions", () => {
  test.each([
    ["@octocat", "`@octocat`"],
    ["cc @octocat, please", "cc `@octocat`, please"],
    ["(@octocat)", "(`@octocat`)"],
    ["thanks @octocat.", "thanks `@octocat`."],
    ["a team: @org/team-name", "a team: `@org/team-name`"],
    ["## @octocat", "## `@octocat`"],
    ["- @octocat\n> @octocat", "- `@octocat`\n> `@octocat`"],
    ["*@octocat* and _@octocat_", "*`@octocat`* and _`@octocat`_"],
    ["__@octocat__ and @my_name_", "__`@octocat`__ and `@my_name`_"],
    ["full width \uff20octocat, small \ufe6boctocat", "full width `\uff20octocat`, small `\ufe6boctocat`"],
    ["\\@octocat", "\\\\`@octocat`"],
    ["x_@octocat", "x_`@octocat`"],
    ["@123", "`@123`"],
  ])("%j", (input, output) => {
    expect(inertMarkdown(input)).toBe(output);
    expectInert(inertMarkdown(input));
  });

  test("a mention in a link text is shown with the link as code", () => {
    expect(inertMarkdown("[@octocat](https://example.com)")).toBe("`[@octocat](https://example.com)`");
    expect(inertMarkdown("[@octocat] (x)")).toBe("\\[`@octocat`] (x)");
  });

  test("an email address is not a mention and is left alone", () => {
    for (const text of ["write to user@example.com", "first.last+tag@sub.example.org", "a1@b"]) {
      expect(inertMarkdown(text)).toBe(text);
    }
  });

  test("an at sign right after code or a reference joins it in one code span", () => {
    // GitHub would read the text after a code element on its own, and two
    // spans side by side would make one longer backtick run.
    expect(inertMarkdown("`x`@octocat")).toBe("`x@octocat`");
    expect(inertMarkdown("#1@octocat")).toBe("`#1@octocat`");
    expect(inertMarkdown("@a`x`#1 b")).toBe("`@ax#1` b");
    expectInert(inertMarkdown("`x`@octocat #1@octocat"));
  });

  test("an at sign after a possible commit SHA or after an email address is a mention", () => {
    // GitHub may link the SHA or the address first, then read the rest alone.
    expect(inertMarkdown("abc1234@victim and deadbeefcafe@v")).toBe("abc1234`@victim` and deadbeefcafe`@v`");
    expect(inertMarkdown("a@b.co@v x.y@z.co@team/x")).toBe("a@b.co`@v` x.y@z.co`@team/x`");
    // Not a SHA: too short, or not hexadecimal.
    expect(inertMarkdown("abc123@x.org zdeadbeef1@x.org")).toBe("abc123@x.org zdeadbeef1@x.org");
  });

  test("decorators, JSDoc tags and scoped packages in prose become code", () => {
    expect(inertMarkdown("Add @Override and @param, use @types/node and @lru_cache"))
      .toBe("Add `@Override` and `@param`, use `@types/node` and `@lru_cache`");
    expect(inertMarkdown("@pytest.mark.parametrize.")).toBe("`@pytest.mark.parametrize`.");
  });

  test("an at sign that starts no name is left alone", () => {
    expect(inertMarkdown("a @ b, @-x, @{y}")).toBe("a @ b, @-x, @{y}");
  });
});

describe("references and links", () => {
  test.each([
    ["see #12", "see `#12`"],
    ["fixes #12", "fixes `#12`"],
    ["#12 at the start", "`#12` at the start"],
    ["owner/repo#12 and owner/re.po-x#3", "`owner/repo#12` and `owner/re.po-x#3`"],
    ["GH-12, gh-7", "`GH-12`, `gh-7`"],
    ["#12ab34 and #1st", "`#12ab34` and `#1st`"],
    // Emphasis stays around the reference.
    ["_GH-12_, __#12__, _owner/repo#3_", "_`GH-12`_, __`#12`__, _`owner/repo#3`_"],
    ["https://github.com/o/r/issues/1", "`https://github.com/o/r/issues/1`"],
    ["(see https://github.com/o/r/pull/2).", "(see `https://github.com/o/r/pull/2`)."],
    ["github.com/o/r/discussions/3", "`github.com/o/r/discussions/3`"],
    ["www.example.com/a_(b)", "`www.example.com/a_(b)`"],
    ["![x](https://t.example/p.png)", "`![x](https://t.example/p.png)`"],
    ["[click](https://evil.example)", "`[click](https://evil.example)`"],
    // cmark-gfm links these, markdown-it does not.
    ["see xmpp:@.evil.example/path", "see `xmpp:@.evil.example/path`"],
    ["XMPP:a@b.co and mailto:foo@bar.com.", "`XMPP:a@b.co` and `mailto:foo@bar.com`."],
  ])("%j", (input, output) => {
    expect(inertMarkdown(input)).toBe(output);
    expectInert(inertMarkdown(input));
  });

  test("a hash that is no reference is left alone", () => {
    for (const text of ["color #fff", "C# and F#", "#include", "a#b", "agh-1"]) expect(inertMarkdown(text)).toBe(text);
  });

  test("an image or link split by a space opens nothing", () => {
    expect(inertMarkdown("![a b](u) [c d][ref]\n[ref]: u")).toBe("!\\[a b](u) \\[c d]\\[ref]\n\\[ref]: u");
  });
});

describe("HTML and other constructs", () => {
  test("tags, comments and entities are shown as written", () => {
    expect(inertMarkdown("<img src=x onerror=alert(1)> <!-- hidden --> <details>"))
      .toBe("\\<img src=x onerror=alert(1)> \\<!-- hidden --> \\<details>");
    expect(inertMarkdown("&#64;octocat &commat;octocat &amp;")).toBe("\\&`#64`;octocat \\&commat;octocat \\&amp;");
    expect(inertMarkdown("Array<string> and a && b")).toBe("Array\\<string> and a \\&\\& b");
  });

  test("math, strikethrough and tilde fences open nothing", () => {
    expect(inertMarkdown("$x$ costs $5 ~~old~~ ~/.config")).toBe("\\$x\\$ costs \\$5 \\~\\~old\\~\\~ \\~/.config");
    // $` would open math: a space keeps the span as code.
    expect(inertMarkdown("$`@a`$")).toBe("\\$ `@a`\\$");
    expectInert(inertMarkdown("$`@a`$ $@a"));
  });

  test("model backslashes are shown, never left to escape our own characters", () => {
    expect(inertMarkdown("C:\\Users\\x and \\`")).toBe("C:\\\\Users\\\\x and \\\\\\`");
  });

  test("ordinary text and Markdown formatting are kept", () => {
    const text = "**Bold**, *italic*, a list:\n\n- one\n- two\n\n### Heading\n\n| a | b |\n|---|---|\n| 1 | 2 |";
    expect(inertMarkdown(text)).toBe(text);
  });
});

describe("code", () => {
  test("code spans are kept byte for byte", () => {
    for (const code of ["@Override", "#12", "https://github.com/o/r/issues/1", "<T>", "a && b", "$x", "C:\\x"]) {
      expect(inertMarkdown(`use \`${code}\` here`)).toBe(`use \`${code}\` here`);
    }
    // Same rendering, canonical fence and padding.
    expect(inertMarkdown("`` a`@b ``")).toBe("``a`@b``");
    expect(inertMarkdown("``` `@a` ```")).toBe("`` `@a` ``");
  });

  test("a fenced block is kept byte for byte and closed", () => {
    const code = '@Component({})\nimport x from "@types/node";\n#include <a.h>\n// see #12, https://github.com/o/r/issues/1';
    expect(inertMarkdown("Fix:\n```ts\n" + code + "\n```\nafter @a")).toBe(
      "Fix:\n```ts\n" + code + "\n```\nafter `@a`",
    );
  });

  test("a block always starts a line, even at the start of the text", () => {
    expect(inertMarkdown("```\n@a\n```")).toBe("\n```\n@a\n```");
    expect("Example: " + inertMarkdown("```\n@a\n```")).toBe("Example: \n```\n@a\n```");
  });

  test("an unclosed fence is closed at the end of the text", () => {
    expect(inertMarkdown("```ts\nunclosed @a")).toBe("\n```ts\nunclosed @a\n```");
    expect(inertMarkdown("~~~")).toBe("\n```\n```");
  });

  test("tilde fences and fences of any length come out as backtick fences long enough", () => {
    expect(inertMarkdown("~~~py\n@deco\n```\n~~~")).toBe("\n````py\n@deco\n```\n````");
    // A shorter fence does not close a longer one, a longer fence does.
    expect(inertMarkdown("````\n```\n@a\n`````\nafter @b")).toBe("\n````\n```\n@a\n````\nafter `@b`");
    // A tilde line does not close a backtick fence.
    expect(inertMarkdown("```\n~~~\n@a")).toBe("\n```\n~~~\n@a\n```");
  });

  test("an indented fence, in a list, is moved to the start of the line", () => {
    expect(inertMarkdown("1. step\n   ```js\n   foo(@x)\n     bar()\n   ```\n2. done"))
      .toBe("1. step\n```js\nfoo(@x)\n  bar()\n```\n2. done");
  });

  test("info strings that GitHub renders are dropped, odd ones too", () => {
    for (const info of [
      "suggestion", "Mermaid", "math", "geojson", "topojson", "stl", "STLA", "ascii stl", "ascii-stl", ".mermaid",
      "x<y", "a`b", "c++ title=x", "ts {1,3}", "a".repeat(33), "-x",
    ]) {
      const out = inertMarkdown("~~~" + info + "\n@a\n~~~");
      expect(out).toBe("\n```\n@a\n```");
    }
    for (const info of ["ts", "c++", "c#", "objective-c", "x86asm", "python3", "mermaid2"]) {
      expect(inertMarkdown("```" + info + "\nx\n```")).toBe("\n```" + info + "\nx\n```");
    }
  });

  test("a backtick fence with a backtick in its info string is a code span line", () => {
    expect(inertMarkdown("```a`b\n@x")).toBe("\\`\\`\\`a\\`b\n`@x`");
  });

  test("a span holding a pipe is kept when the text holds no table", () => {
    for (const code of ["a || b", "__init__ | __del__", "string | null", "ls | grep @x", "a|b"]) {
      expect(inertMarkdown(`use \`${code}\` here`)).toBe(`use \`${code}\` here`);
    }
    // A line of dashes alone, or with text, is no delimiter row.
    expect(inertMarkdown("`a | b`\n\nsome - text")).toBe("`a | b`\n\nsome - text");
  });

  test.each([
    "| a | b |\n|---|:-:|\n| `x | @y` | z |",
    "a | b\n-|-\n`x|@y` | z",
    "> a | b\n> --- | ---\n> `x|@y` | z",
    "- a | b\n  - | -\n  `x|@y`",
    "`x|@y`\n\n|-|",
  ])("a span holding a pipe stays prose when the text may hold a table: %j", (text) => {
    const out = inertMarkdown(text);
    expect(out).not.toContain("`x|@y`");
    expectInert(out);
  });

  test("a span holding a pipe stays prose, since a table cell would split it", () => {
    const out = inertMarkdown("| `a|@b` |\n|---|");
    expect(out).toBe("| \\`a|`@b`\\` |\n|---|");
    expectInert(out);
  });

  test("an unmatched backtick is escaped", () => {
    expect(inertMarkdown("`@a and ``b")).toBe("\\``@a` and \\`\\`b");
    // A run is closed by the next run of the same length only.
    expect(inertMarkdown("`@a and ``b`")).toBe("```@a and ``b```");
  });

  test("invisible and bidirectional characters are replaced, in code too, but not tabs", () => {
    expect(inertMarkdown("a\u202eb\u200bc\t`d\u2066e`\n```\nf\u200dg\u0000\n```"))
      .toBe("a\ufffdb\ufffdc\t`d\ufffde`\n```\nf\ufffdg\ufffd\n```");
    expect(inertMarkdown("@\u200boctocat")).toBe("@\ufffdoctocat");
    expect(inertMarkdown("a\r\nb\rc")).toBe("a\nb\nc");
  });

  test("hidden characters are replaced: invisible operators, fillers, selectors, tags", () => {
    expect(inertMarkdown("a\u2061b\u2064c\u{e0041}\u{e0042}d\u00ade\u180ef\u034fg\u3164h\ufe00i\u{e0100}j"))
      .toBe("a\ufffdb\ufffdc\ufffd\ufffdd\ufffde\ufffdf\ufffdg\ufffdh\ufffdi\ufffdj");
    // U+FE0F keeps an emoji in color, but a run of them could carry data.
    expect(inertMarkdown("\u26a0\ufe0f warning, \u26a0\ufe0f\ufe0f\ufe0f, x\ufe0e")).toBe(
      "\u26a0\ufe0f warning, \u26a0\ufe0f\ufffd\ufffd, x\ufffd",
    );
    expect(codeSpan("a\u{e0041}\u00ad\ufe0f\ufe0f.ts")).toBe("`a\ufffd\ufffd\ufe0f\ufffd.ts`");
  });

  test("every default ignorable code point is replaced, and interlinear annotations", () => {
    const hidden = [
      [0x206a, 0x206f], [0x180b, 0x180f], [0xfff0, 0xfffb], [0x1bca0, 0x1bca3], [0xe0000, 0xe0fff],
      [0x200b, 0x200f], [0x2060, 0x2069], [0xfe00, 0xfe0e],
    ] as const;
    for (const [from, to] of hidden) {
      for (let code = from; code <= to; code++) {
        const char = String.fromCodePoint(code);
        expect([code, inertMarkdown("a" + char + "b")]).toEqual([code, "a\ufffdb"]);
        expect([code, codeSpan("a" + char + "b")]).toEqual([code, "`a\ufffdb`"]);
      }
    }
    expect(inertMarkdown("\u2800 \u3000 \u00a0")).toBe("\u2800 \u3000 \u00a0"); // visible blanks stay
  });

  test("model text and file names lose the same characters, except tab and line breaks", () => {
    const ranges = [[0, 0xffff], [0x1bc00, 0x1bcff], [0x1d100, 0x1d1ff], [0xe0000, 0xe0fff]] as const;
    for (const [from, to] of ranges) {
      for (let code = from; code <= to; code++) {
        if (code >= 0xd800 && code <= 0xdfff) continue;
        const char = String.fromCodePoint(code);
        const name = codeSpan("a" + char).includes("\ufffd");
        const text = inertMarkdown("a" + char) === "a\ufffd";
        if ("\t\n\r".includes(char)) expect([name, text]).toEqual([true, false]);
        else expect(text).toBe(name);
      }
    }
  });
});

describe("adversarial text", () => {
  test.each([
    // Two spans side by side: the fences would fuse into one longer run.
    "@a``x` @victim``",
    "``@victim `y``@a",
    "#1``x` @victim #99 https://evil.example/p.png ![i](u)``",
    "@a``x` @victim #99 https://evil.example/p.png ![i](u)``",
    "```ts<b>----->\\`` a```GH-1````&``",
    "https://x`y`@victim",
    "`a`https://x``@v",
    // Emphasis removes the underscores GitHub's \\b would have seen.
    "_GH-12_",
    "__GH-12__ and (_gh-7_)",
    "_GH-12@victim_",
    "_@victim_ __#12__ _owner/repo#12_",
    // A SHA or an email linked first.
    "abc1234@victim a@b.co@v mailto:foo@bar.com@v",
  ])("regression %j", (input) => {
    expectInert(inertMarkdown(input));
  });

  // Deterministic, so a failure can be replayed.
  // mulberry32: an LCG computed in floating point loses bits and cycles early.
  function random(seed: number) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
  }
  /** Pieces that interact: backtick runs, tokens, URLs with backticks, emphasis, escapes. */
  const parts = [
    "`", "``", "```", "````", "`````", "~~~", "```ts", "~~~suggestion", "```mermaid",
    "@v", "@v/t", "\uff20v", "#9", "o/r#2", "GH-1", "gh-1", "abc1234", "a@b.co", "x.y",
    "https://x.y", "https://x`y", "www.x`y", "github.com/o/r/issues/1", "![i](u)", "[x](u)", "[x]: u",
    "_", "__", "*", "**", "\\", "$", "$$", "&", "&#64;", "<b>", "<!--", "-->", "<", ">", "|", "|-|-|",
    " ", " ", "  ", "    ", "\t", "\n", "\n", "\n\n", "> ", "- ", "1. ", "# ", "===", "a", "1", "(", ")", ".",
    "\u200b", "\u202e", "\ud83d", "\r", "\n|-|-|\n", "\n-|-\n", "\n> |---|\n", " | ", "`a|b`", "||",
  ];

  test("random compositions render with nothing active outside code", () => {
    const next = random(42);
    for (let i = 0; i < 20_000; i++) {
      const length = Math.floor(next() * 16);
      const text = Array.from({ length }, () => parts[Math.floor(next() * parts.length)]).join("");
      const out = inertMarkdown(text);
      expect(out.isWellFormed()).toBe(true);
      try {
        expectInert(out);
      } catch (error) {
        throw new Error(`input ${JSON.stringify(text)}: ${error}`);
      }
    }
  });

  test.each([
    ["span with a leading space", "` " + "a".repeat(300_000) + "`"],
    ["many runs in a block", "```\n" + "` ".repeat(300_000) + "\n```"],
    ["many runs in a span", "``" + "` ".repeat(200_000) + "``"],
    ["runs of every length", Array.from({ length: 700 }, (_, i) => "`".repeat(i + 1)).join(" ")],
    ["adjacent spans", "`x`@a".repeat(40_000)],
    ["at signs", "a@".repeat(80_000)],
    ["one long address", "a@" + "b.".repeat(80_000) + "b"],
    ["chained addresses", "a@b".repeat(80_000)],
    ["references", "x#1".repeat(80_000)],
    ["a long alphanumeric run", "a".repeat(200_000) + "#1@x"],
    ["parentheses in a URL", "https://x" + "(".repeat(80_000) + ")".repeat(80_000)],
    ["closing fence candidates", "```\n" + ("```" + " ".repeat(200) + "x\n").repeat(400)],
    ["spans with pipes", "`a|b` ".repeat(40_000)],
    ["many lines", "`a` @b\n".repeat(80_000)],
    ["blank lines", "\n".repeat(200_000)],
  ])("%s is handled in linear time", (_, text) => {
    // Quadratic shapes took seconds to minutes; linear ones take milliseconds.
    // The bound leaves room for a loaded runner.
    const started = performance.now();
    const out = inertMarkdown(text);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(out.isWellFormed()).toBe(true);
  });

  test("a million backtick runs do not overflow the stack", () => {
    expect(() => inertMarkdown("```\n" + "` ".repeat(1_200_000))).not.toThrow();
    expect(() => inertMarkdown("x " + "` ".repeat(1_200_000))).not.toThrow();
  });
});

describe("the inert checker allows only what the caller built", () => {
  const url = "https://github.com/o/r/blob/" + "a".repeat(40) + "/a.ts#L1";
  const details = ["<details><summary>Verification</summary>", "</details>"];

  test("an allowed link must hold code only, and any other link stays a problem", () => {
    expect(problems(`[\`a.ts:1\`](${url})`, { links: [url] })).toEqual([]);
    expect(problems(`[a.ts @x](${url})`, { links: [url] })).toEqual([`text in a built link "a.ts @x"`]);
    expect(problems(`[\`a\`](${url}x)`, { links: [url] })).toEqual([`link ${url}x`]);
  });

  test("only the exact allowed HTML blocks pass", () => {
    expect(problems(`${details[0]}\n\ntext\n\n${details[1]}`, { html: details })).toEqual([]);
    expect(problems("<details open>\n\ntext", { html: details })).toEqual(["block html_block"]);
  });

  test("model text that copies our link and tags gives neither", () => {
    const text = inertMarkdown(`[\`a.ts:1\`](${url})\n\n${details[0]}\n\n${details[1]}`);
    // Checked with nothing allowed: no link and no HTML block at all.
    expect(problems(text)).toEqual([]);
  });
});

describe("pieces and long dashes", () => {
  test("a fenced block is one atomic piece, prose pieces are marked", () => {
    const pieces = inertPieces("see `a` then\n```ts\n@x\n```\nend");
    expect(pieces.filter((p) => p.block).map((p) => p.text)).toEqual(["```ts\n@x\n```"]);
    expect(pieces.filter((p) => p.block).every((p) => p.atomic)).toBe(true);
    expect(pieces.filter((p) => p.prose).map((p) => p.text)).toEqual(["see ", " then", "end"]);
  });

  test("dashes are replaced in prose only, and only when asked", () => {
    const text = "a \u2014 b `c\u2014d`\n```\n    \u2014 e\n```\nf\u2013g";
    expect(inertMarkdown(text)).toContain("a \u2014 b");
    const out = inertPieces(text, { dashes: true }).map((p) => p.text).join("");
    expect(out).toBe("a - b `c\u2014d`\n```\n    \u2014 e\n```\nf-g");
  });

  test("a dash that starts a line becomes an escaped hyphen, and a URL ends before a dash", () => {
    const out = (text: string) => inertPieces(text, { dashes: true }).map((p) => p.text).join("");
    expect(out("Title\n\u2014\nrest")).toBe("Title\n\\-\nrest");
    expect(out("  \u2014 item")).toBe("  \\- item");
    expect(out("\u2014@a")).toBe("\\- `@a`");
    expect(out("see https://x.example\u2014then")).toBe("see `https://x.example` - then");
    expect(plainDashes("a\u2014b 1\u20132")).toBe("a - b 1-2");
  });
});

describe("table rows made by long dashes", () => {
  test("a row of long dashes is read as a row, so a span holding a pipe is shown as text", () => {
    for (const row of ["|\u2014|\u2014|", "|\u2013|\u2013|", "\u2013|\u2013", ":\u2013|\u2013:", "> |\u2014|\u2014|"]) {
      const text = `\`@octocat | @octocat #1 https://example.com/x\`\n${row}`;
      for (const options of [{}, { dashes: true }]) {
        const out = inertPieces(text, options).map((p) => p.text).join("");
        expect(out).not.toContain("`@octocat | @octocat");
        expectInert(out);
      }
    }
  });

  test("a span with a pipe stays code beside a diff block or a rule", () => {
    const fix = "Use `a || b`:\n```diff\n-old\n+new\n```\n---";
    const out = inertMarkdown(fix);
    expect(out).toStartWith("Use `a || b`:");
    expectInert(out);
  });

  test("the shown text is read again: a row that only the output holds is seen", () => {
    expect(isDelimiterRow("| - | - |")).toBe(true);
    expect(isDelimiterRow("\\-|-")).toBe(true);
    expect(isDelimiterRow("|\u2014|")).toBe(true);
    expect(isDelimiterRow("a|-")).toBe(false);
    // Hyphens alone make no table on GitHub: a rule, a list item, a diff line.
    expect(isDelimiterRow("---")).toBe(false);
    expect(isDelimiterRow("- ")).toBe(false);
    expect(isDelimiterRow("2024-01-15")).toBe(false);
    expect(isDelimiterRow(":-")).toBe(true);
    // Forced, the table reading applies whatever the lines.
    expect(inertPieces("`a|b`", { table: true }).map((p) => p.text).join("")).toBe("\\`a|b\\`");
    expect(inertPieces("`a|b`").map((p) => p.text).join("")).toBe("`a|b`");
  });
});
