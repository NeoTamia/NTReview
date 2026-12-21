// Heuristic selection of relevant test excerpts from the reviewed revision
// (never from a later fix). Language-agnostic patterns cover JS/TS, Python,
// Rust and Go test declarations; scoring reuses the POC approach: word overlap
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
  return new Set(text.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? []);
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
    // Go: func TestXxx
    /^func (Test\w+)/gm,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const name = (match[2] ?? match[1] ?? "").trim();
      if (name && match.index !== undefined) blocks.push({ name, index: match.index });
    }
  }
  return blocks;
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
  const candidates: (TestExcerpt & { score: number })[] = [];
  for (const [file, text] of files) {
    if (!isTestFile(file) && !(file.endsWith(".rs") && text.includes("#[test]"))) continue;
    const linked = [...text.matchAll(/\b[A-Za-z_]\w{3,}\b/g)].some((m) => symbols.has(m[0]));
    for (const block of findTestBlocks(text)) {
      const nameWords = [...words(block.name)].filter((w) => !STOPWORDS.has(w));
      const overlap = nameWords.filter((w) => terms.has(w)).length;
      const score =
        overlap * 2 +
        (changed.includes(file) ? 6 : 0) +
        (linked ? 4 : 0) +
        (added.includes(block.name) ? 5 : 0);
      if (score <= 0) continue;
      const line = text.slice(0, block.index).split("\n").length;
      const body = text
        .slice(block.index, block.index + 1500)
        .split("\n")
        .slice(0, 40)
        .join("\n")
        .slice(0, 1500);
      candidates.push({ file, line, name: block.name, body, score });
    }
  }
  if (candidates.length === 0) return [];
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0]!.score;
  const selected: (TestExcerpt & { score: number })[] = [];
  const perFile = new Map<string, number>();
  for (const candidate of candidates) {
    if (selected.length >= max) break;
    if (candidate.score < best / 3) continue;
    if ((perFile.get(candidate.file) ?? 0) >= 2) continue;
    selected.push(candidate);
    perFile.set(candidate.file, (perFile.get(candidate.file) ?? 0) + 1);
  }
  return selected.map(({ file, line, name, body }) => ({ file, line, name, body }));
}
