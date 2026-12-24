import { describe, expect, test } from "bun:test";
import { inertMarkdown } from "../src/github/model-text.ts";
import { codeSpan } from "../src/github/review-text.ts";
import { expectInert } from "./inert.ts";

describe("mentions", () => {
  test.each([
    ["@octocat", "`@octocat`"],
    ["cc @octocat, please", "cc `@octocat`, please"],
    ["(@octocat)", "(`@octocat`)"],
    ["thanks @octocat.", "thanks `@octocat`."],
    ["a team: @org/team-name", "a team: `@org/team-name`"],
    ["## @octocat", "## `@octocat`"],
    ["- @octocat\n> @octocat", "- `@octocat`\n> `@octocat`"],
    ["*@octocat* and _@octocat_", "*`@octocat`* and _`@octocat_`"],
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

  test("an at sign right after code or a reference is a mention again", () => {
    // GitHub reads the text after the code element on its own.
    expect(inertMarkdown("`x`@octocat")).toBe("`x``@octocat`");
    expect(inertMarkdown("#1@octocat")).toBe("`#1``@octocat`");
    expectInert(inertMarkdown("`x`@octocat #1@octocat"));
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
    ["https://github.com/o/r/issues/1", "`https://github.com/o/r/issues/1`"],
    ["(see https://github.com/o/r/pull/2).", "(see `https://github.com/o/r/pull/2`)."],
    ["github.com/o/r/discussions/3", "`github.com/o/r/discussions/3`"],
    ["www.example.com/a_(b)", "`www.example.com/a_(b)`"],
    ["![x](https://t.example/p.png)", "`![x](https://t.example/p.png)`"],
    ["[click](https://evil.example)", "`[click](https://evil.example)`"],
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
    for (const info of ["suggestion", "Mermaid", "math", "geojson", "topojson", "stl", "x<y", "a`b"]) {
      const out = inertMarkdown("~~~" + info + "\n@a\n~~~");
      expect(out).toBe("\n```\n@a\n```");
    }
    expect(inertMarkdown("```c++ title=x\nint a;\n```")).toBe("\n```c++\nint a;\n```");
  });

  test("a backtick fence with a backtick in its info string is a code span line", () => {
    expect(inertMarkdown("```a`b\n@x")).toBe("\\`\\`\\`a\\`b\n`@x`");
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

  test("every character a file name loses, model text loses too, except tab and line breaks", () => {
    for (let code = 0; code <= 0xffff; code++) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const char = String.fromCharCode(code);
      if (!codeSpan("a" + char).includes("\ufffd") || "\t\n\r".includes(char)) continue;
      expect(inertMarkdown("a" + char)).toBe("a\ufffd");
    }
  });
});

describe("adversarial text", () => {
  // Deterministic, so a failure can be replayed.
  function random(seed: number) {
    return () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
  }
  const parts = [
    "@", "a", "1", "#", "#1", "`", "``", "```", "~~~", "~", "\n", " ", "    ", "|", "\\", "$", "<", ">", "&",
    "[", "]", "(", ")", "!", "_", "*", "-", ".", "/", "gh-1", "github.com/", "https://", "www.", "\uff20",
    "\u200b", "\u202e", "\ud83d", "\ude00", "<!--", "-->", "```ts", "~~~suggestion", "&#64;", "\r",
  ];

  test("random text never leaves a mention, a reference, a link or an open construct outside code", () => {
    const next = random(42);
    for (let i = 0; i < 3000; i++) {
      const length = Math.floor(next() * 40);
      const text = Array.from({ length }, () => parts[Math.floor(next() * parts.length)]).join("");
      const out = inertMarkdown(text);
      expect(out.isWellFormed()).toBe(true);
      try {
        expectInert(out);
      } catch (error) {
        throw new Error(`input ${JSON.stringify(text)} gave ${JSON.stringify(out)}: ${error}`);
      }
    }
  });

  test("very long text is handled in linear time", () => {
    const started = performance.now();
    for (const text of [
      "`a``".repeat(20_000),
      "@a ".repeat(20_000),
      "#1".repeat(20_000),
      "https://x" + ")".repeat(40_000),
      "a".repeat(80_000) + "#1",
      "```\n" + "@a\n".repeat(20_000),
      "\n".repeat(40_000),
    ]) {
      expectInert(inertMarkdown(text));
    }
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
