// Checks that text sent to GitHub holds nothing active outside code. Written
// for the tests only, independently of src/github/model-text.ts: it reads the
// restricted Markdown that module writes, not Markdown in general.
import { expect } from "bun:test";

/**
 * The prose of an inert text, read the way GitHub reads it, written for these
 * tests only: fenced blocks and code spans become a space, an escaped
 * character becomes a space. It throws on a backtick that opens nothing, on a
 * code span GitHub could read differently (after a $, or holding a pipe),
 * and on a fence left open unless `open` allows it (a cut text).
 */
export function prose(markdown: string, open = false): string {
  let fence: string | null = null;
  const kept: string[] = [];
  for (const line of markdown.split("\n")) {
    if (fence) {
      if (line === fence) fence = null;
      continue;
    }
    const opening = /^(`{3,})[\w+#.-]*$/.exec(line);
    if (opening) fence = opening[1]!;
    else kept.push(line);
  }
  if (fence && !open) throw new Error("fence left open");
  return kept.map((line) => {
    let out = "";
    for (let i = 0; i < line.length;) {
      if (line[i] === "\\") {
        out += " ";
        i += 2;
      } else if (line[i] === "`") {
        const run = /^`+/.exec(line.slice(i))![0];
        const close = line.indexOf(run, i + run.length);
        if (close < 0) throw new Error(`backtick opening nothing in ${JSON.stringify(line)}`);
        // A table cell would split the span at the pipe.
        if (line.slice(i, close).includes("|")) throw new Error("pipe in a code span");
        if (line[i - 1] === "$") throw new Error("code span after $, read as math");
        out += " ";
        i = close + run.length;
      } else {
        out += line[i++];
      }
    }
    return out;
  }).join("\n");
}

/** Everything the output must not hold outside code. */
export function expectInert(markdown: string, open = false) {
  const text = prose(markdown, open);
  expect(text).not.toMatch(/(^|[^a-z0-9])[@\uff20\ufe6b][a-z0-9]/im); // mention
  expect(text).not.toMatch(/#\d|\bgh-\d/i); // reference
  expect(text).not.toMatch(/:\/\/|www\.|github\.com/i); // link
  expect(text).not.toMatch(/[\\`<&[~$]/); // code, HTML, entity, link, image, fence, math
}
