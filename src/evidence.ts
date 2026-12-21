// Heuristic selection of relevant test excerpts from the reviewed revision
// (never from a later fix). Language-agnostic patterns cover JS/TS, Python,
// Rust, Go and JVM test declarations; scoring reuses the POC approach: word overlap
// between the test and the added lines, plus bonuses for changed files and
// files referencing the added symbols. The result is advisory context for the
// review prompt, not a guarantee of coverage.
import { isTestFile } from "./snapshot.ts";

export interface TestExcerpt {
  file: string;
  line: number;
  name: string;
  body: string;
}

const STOPWORDS = new Set(
  "the and for when only with without from should after before not test tests let true false some none this has into assert return const await async function describe it".split(
    " ",
  ),
);

function words(text: string): Set<string> {
  return new Set(
    text
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .match(/[a-z][a-z0-9]{2,}/g) ?? [],
  );
}

interface TestBlock {
  name: string;
  index: number;
}

/** Find test declarations in one file and return their name + start offset. */
function findTestBlocks(text: string): TestBlock[] {
  const blocks: TestBlock[] = [];
  const patterns: RegExp[] = [
    // JS/TS: test("..."), it('...'), describe(`...`)
    /^[ \t]*(?:export\s+)?(?:async\s+)?(?:test|it|describe)\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\\r\n])*)\1/gm,
    // Python: def test_*
    /^[ \t]*def (test_\w+)/gm,
    // Rust: #[test] fn name
    /#\[test\]\s*\n(?:[ \t]*#\[[^\n]*\]\s*\n)*[ \t]*(?:async\s+)?fn (\w+)/g,
    // JUnit and kotlin.test. Permit other annotations before the method.
    /^[ \t]*@(?:[\w.]+\.)?(?:Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate)\b(?:\([^\n]*?\))?\s*(?:@[\w.]+(?:\([^\n]*\))?\s*)*(?:(?:public|private|protected|final|internal|suspend|static)\s+)*(?:fun|void|Stream<[^>\n]+>)\s+(?:`([^`\n]+)`|(\w+))\s*\(/gm,
    // Go: func TestXxx
    /^func (Test\w+)/gm,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const name = (match[2] ?? match[1] ?? "").trim();
      if (name && match.index !== undefined) blocks.push({ name, index: match.index });
    }
  }
  return blocks.sort((a, b) => a.index - b.index);
}

export function relatedTestExcerpts(
  files: Map<string, string>,
  diff: string,
  changed: string[],
  max = 4,
): TestExcerpt[] {
  const added = diff
    .split("\n")
    .filter((line) => /^\+[^+]/.test(line))
    .join("\n");
  if (!added) return [];
  const terms = words(added);
  for (const stop of STOPWORDS) terms.delete(stop);
  const symbols = new Set([...added.matchAll(/\b([A-Za-z_]\w{3,})\s*[:(]/g)].map((m) => m[1]!));
  // Repeated diagnostic strings often link an added assertion to a different
  // caller testing the same guard. Score individual tests, not entire files.
  const literals = (value: string) =>
    [...value.matchAll(/"([^"\n]{12,160})"/g)]
      .map((m) => m[1]!)
      .filter((value) => /[a-z]+ [a-z]+ [a-z]+/i.test(value));
  const addedStrings = new Set(literals(added));
  const candidates: (TestExcerpt & { score: number })[] = [];
  for (const [file, text] of files) {
    if (!isTestFile(file) && !(file.endsWith(".rs") && text.includes("#[test]"))) continue;
    const blocks = findTestBlocks(text);
    let line = 1,
      cursor = 0;
    for (const [i, block] of blocks.entries()) {
      line += text.slice(cursor, block.index).split("\n").length - 1;
      cursor = block.index;
      const body = text
        .slice(block.index, Math.min(block.index + 1500, blocks[i + 1]?.index ?? text.length))
        .split("\n")
        .slice(0, 40)
        .join("\n")
        .trimEnd();
      const overlap = [...words(block.name)].filter((w) => terms.has(w)).length;
      const references = [...body.matchAll(/\b[A-Za-z_]\w{3,}\b/g)].some((m) => symbols.has(m[0]!));
      const diagnostic = literals(body).some((value) => addedStrings.has(value));
      const score =
        Math.min(8, overlap * 2) +
        (changed.includes(file) ? 6 : 0) +
        (references ? 4 : 0) +
        (added.includes(block.name) ? 10 : 0) +
        (diagnostic && !added.includes(block.name) ? 12 : 0);
      if (score > 0) candidates.push({ file, line, name: block.name, body, score });
    }
  }
  if (candidates.length === 0) return [];
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0]!.score;
  const selected: (TestExcerpt & { score: number })[] = [];
  const perFile = new Map<string, number>();
  for (const candidate of candidates) {
    if (selected.length >= max) break;
    if (candidate.score < best / 3 && candidate.score < 10) continue;
    if ((perFile.get(candidate.file) ?? 0) >= 2) continue;
    selected.push(candidate);
    perFile.set(candidate.file, (perFile.get(candidate.file) ?? 0) + 1);
  }
  return selected.map(({ file, line, name, body }) => ({ file, line, name, body }));
}

// A small map of potential consumers for boolean flips. Literal field matches
// are leads only: identical field names do not imply identical receivers.
export function changedFlagContext(files: Map<string, string>, diff: string): string {
  const flips = new Map<string, string>();
  for (const [, name, oldValue, newValue] of diff.matchAll(
    /^-\s*([a-zA-Z_]\w*)\s*[:=]\s*(true|false)[,;]?[ \t]*\r?\n\+[ \t]*\1\s*[:=]\s*(true|false)[,;]?[ \t]*\r?$/gm,
  )) {
    if (oldValue !== newValue) flips.set(name!, oldValue + " → " + newValue);
    if (flips.size === 3) break;
  }
  if (!flips.size) return "";
  const hits: string[] = [];
  for (const [file, text] of files) {
    if (isTestFile(file) || ![...flips.keys()].some((name) => text.includes("." + name))) continue;
    const lines = text.split("\n");
    for (const [i, line] of lines.entries()) {
      if (!/(?:\bif\b|\bwhen\b|&&|\|\||[!?])/.test(line)) continue;
      const field = [...line.matchAll(/\.(\w+)/g)].find((m) => flips.has(m[1]!))?.[1];
      if (!field) continue;
      const from = Math.max(i - 4, 0);
      hits.push(
        `${file}:${i + 1} (${field} ${flips.get(field)})\n${lines
          .slice(from, i + 4)
          .map((l) => l.slice(0, 180))
          .join("\n")}`,
      );
      if (hits.length === 8) return hits.join("\n\n");
    }
  }
  return hits.join("\n\n");
}
