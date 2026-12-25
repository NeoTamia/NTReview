// Text written by models, made inert before it is sent to GitHub. A pull
// request can steer a model into writing a mention (@user, @org/team), which
// notifies someone, or a reference (#12, owner/repo#12, an issue URL), which
// adds an event to the timeline of another issue. Rather than trust a parse of
// the model's Markdown, which the model controls, the text is rebuilt from
// three forms whose rendering does not depend on what surrounds them:
//
// - Code. A fenced block or a code span written by the model is written again
//   with a fence longer than any backtick run inside, a block always at the
//   start of a line and closed. GitHub notifies nobody and links nothing from
//   code, so code is kept byte for byte: a suggestion can be copied as is. A
//   block is one atomic piece: a cut never falls inside it.
// - Tokens. Outside code, a mention, a reference or a word holding a URL
//   becomes a code span of its own: readable and exact, but inert. A span
//   right after another joins it, since their fences would fuse otherwise.
// - Prose. The rest, where every character that could open code, HTML, an
//   HTML comment, an entity, a link, an image, a tilde fence or math is
//   escaped with a backslash: \ ` < & [ ~ $. GitHub shows them unchanged.
//
// Prose can open nothing, so every span and block of the output renders as
// code whatever the model wrote. Reading the model's Markdown differently from
// GitHub only costs looks: a fence the parser misses is shown escaped, an
// unclosed fence is closed. No invisible character is added, and the
// characters that file names lose (INVISIBLE) are replaced here too, in code
// as well, so that a suggestion cannot hide what it contains.

/** A part of the output. A cut must not fall inside an atomic part. */
export interface Piece {
  text: string;
  atomic: boolean;
  /** Text of a code span, so that a span written right after it joins it. */
  code?: string;
  /** A fenced block, from its opening fence to its closing fence. */
  block?: boolean;
  /** Escaped prose: neither code nor a line break. */
  prose?: boolean;
}

export interface InertOptions {
  /** Replace long dashes in prose, never in code (see plainDashes). */
  dashes?: boolean;
  /** Read the text as holding a table, whatever its lines (a caller that cuts it). */
  table?: boolean;
}

/**
 * Characters that show nothing, or turn text around, and can hide what a text
 * holds from a reader: every default ignorable code point of Unicode (zero
 * width characters, joiners, bidirectional marks, isolates and overrides,
 * invisible operators, soft hyphen, fillers, variation selectors, tag
 * characters, which spell hidden instructions, and the byte order mark),
 * plus line separators and interlinear annotations. U+FE0F stays after
 * another character: it selects the color form of an emoji such as a warning
 * sign, and one carries no more than a bit. A run of them is replaced. A
 * regular expression source, for the "u" flag. File names lose the same ones
 * (review-text.ts).
 */
export const INVISIBLE =
  "(?!\\ufe0f)[\\p{Default_Ignorable_Code_Point}\\u2028\\u2029\\ufff9-\\ufffb]|(?<=\\ufe0f)\\ufe0f";
/** Replaced in model text: invisible characters and controls but tab and line feed. */
const UNSAFE = new RegExp(`[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f]|${INVISIBLE}`, "gu");
/** Escaped in prose: they could open code, HTML, an entity, a link, a fence or math. */
const ESCAPED = /[\\`<&[~$]/g;
/**
 * A line that could be the delimiter row of a table (|---|:-:|), also in a
 * quote or a list. Without one, GitHub makes no table and a pipe in a code
 * span is only a pipe. Its header row is not looked for: a line too many
 * only shows a few spans as prose. Long dashes count as hyphens, since prose
 * turns them into hyphens, and so does a backslash, which an escaped hyphen
 * adds: the row is looked for in what is shown as well as in what was read.
 * A row needs a pipe or a colon: GitHub makes no table under a line of
 * hyphens alone (a rule, a list item, a diff line).
 */
const DELIMITER_ROW = /^(?=.*[-\u2013\u2014])(?=.*[|:])[\s>*+\-\u2013\u2014:|.)0-9\\]*$/;

/** True when `line`, one line of model text or of its output, could be a table delimiter row. */
export function isDelimiterRow(line: string): boolean {
  return DELIMITER_ROW.test(line);
}
/** A fence line, at any indentation: the output puts every block at the start of a line. */
const OPENING = /^(\s*)(`{3,}|~{3,})(.*)$/;
const CLOSING = /^\s*(`{3,}|~{3,})\s*$/;
/**
 * Fence labels GitHub renders as something else than code, with their
 * aliases, compared without case and without anything but letters and digits.
 */
const RENDERED = new Set(["suggestion", "math", "mermaid", "geojson", "topojson", "stl", "stla", "asciistl"]);
/** A label kept on a fence: a plain language name, nothing GitHub could read otherwise. */
const LABEL = /^[a-z0-9][\w+#.-]{0,31}$/i;
/** Words, in prose: a URL never spans a space, `<`, `>` or `|`. */
const WORD = /[^\s<>|]+/g;
/** A word GitHub may link: a URL, a www. or github.com address, a mailto: or xmpp: address. */
const LINK = /:\/\/|www\.|github\.com|mailto:|xmpp:/i;
/**
 * A mention (an at sign, also full width or small, and a user, team or
 * package name), an issue reference, or a GH- reference. A reference is taken
 * with the letters after it, "#12ab" whole, whether GitHub links it or not.
 * GH- counts after `_`, which emphasis can remove.
 */
const TOKEN = /[@\uff20\ufe6b][a-z0-9][\w-]*(?:[./][\w-]+)*|#\d\w*|(?<![a-z0-9])gh-\d\w*/gi;

/** Model text as inert GitHub Markdown. Applied once, to the raw text of the report. */
export function inertMarkdown(text: string): string {
  return inertPieces(text).map((piece) => piece.text).join("");
}

export function inertPieces(text: string, options: InertOptions = {}): Piece[] {
  const lines = text.toWellFormed().replace(/\r\n?/g, "\n").replace(UNSAFE, "\ufffd").split("\n");
  const table = options.table ?? lines.some(isDelimiterRow);
  const out = rebuild(lines, table, options);
  // What prose becomes (long dashes) must not make a row that the reading
  // did not see: the output is read again, and the safe form kept.
  // A fenced block of the output is code: its lines make no table.
  const shown = out.map((piece) => (piece.block ? "\n" : piece.text)).join("");
  if (!table && shown.split("\n").some(isDelimiterRow)) {
    return rebuild(lines, true, options);
  }
  return out;
}

function rebuild(lines: string[], table: boolean, options: InertOptions): Piece[] {
  const out: Piece[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = OPENING.exec(lines[i]!);
    // A backtick fence cannot have a backtick in its info string.
    if (open && (open[2]!.startsWith("~") || !open[3]!.includes("`"))) {
      const [, indent, fence, info] = open as unknown as [string, string, string, string];
      const body: string[] = [];
      for (i++; i < lines.length; i++) {
        const close = CLOSING.exec(lines[i]!);
        if (close && close[1]![0] === fence[0] && close[1]!.length >= fence.length) break;
        body.push(dedent(lines[i]!, indent.length));
      }
      // Even the first line: a caller may write a label before the text. A
      // cut may fall in the block, which stays open and code, not in its fence.
      const [opening, rest] = codeBlock(body, info);
      out.push(plain("\n"), { text: opening + rest, atomic: true, block: true });
      continue;
    }
    if (i > 0) out.push(plain("\n"));
    proseLine(lines[i]!, table, out, options);
  }
  for (const piece of out) if (piece.code !== undefined) piece.text += literalSpan(piece.code);
  return out;
}

/**
 * Text as one code span: the fence is longer than any backtick run inside, and
 * a space pads text that starts or ends with a backtick or a space, since
 * GitHub removes one on each side. The text must not hold a line break.
 */
export function literalSpan(text: string): string {
  const fence = "`".repeat(longestRun(text) + 1);
  const pad = /^[` ]|[` ]$/.test(text) && /[^ ]/.test(text) ? " " : "";
  return fence + pad + text + pad + fence;
}

/** Length of the longest backtick run of `text`. */
function longestRun(text: string): number {
  let longest = 0;
  let run = 0;
  for (let i = 0; i < text.length; i++) {
    run = text.charCodeAt(i) === 96 ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  return longest;
}

function plain(text: string): Piece {
  return { text, atomic: false };
}

function dedent(line: string, width: number): string {
  let start = 0;
  while (start < width && (line[start] === " " || line[start] === "\t")) start++;
  return line.slice(start);
}

/** The opening fence of a block, then its lines and closing fence. */
function codeBlock(body: string[], info: string): [string, string] {
  const content = body.join("\n");
  const fence = "`".repeat(Math.max(3, longestRun(content) + 1));
  // A label with a space is dropped whole: how GitHub reads it is not known.
  const label = info.trim();
  const rendered = RENDERED.has(label.toLowerCase().replace(/[^a-z0-9]/g, ""));
  const kept = LABEL.test(label) && !rendered ? label : "";
  return [fence + kept, "\n" + (body.length ? content + "\n" : "") + fence];
}

/**
 * A line outside fenced blocks. A backtick run opens a code span closed by the
 * next run of the same length on the line. When the text may hold a table, a
 * span holding `|` stays prose, since a table cell would split it. Runs left
 * alone are escaped.
 */
function proseLine(line: string, table: boolean, out: Piece[], options: InertOptions): void {
  const runs = [...line.matchAll(/`+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
  const byLength = new Map<number, number[]>();
  runs.forEach((run, k) => {
    const n = run.end - run.start;
    const same = byLength.get(n);
    if (same) same.push(k);
    else byLength.set(n, [k]);
  });
  // Runs are visited in order, so the search for a closer only moves forward.
  const next = new Map<number, number>();
  let done = 0;
  for (let k = 0; k < runs.length; k++) {
    const run = runs[k]!;
    const n = run.end - run.start;
    const same = byLength.get(n)!;
    let p = next.get(n) ?? 0;
    while (p < same.length && same[p]! <= k) p++;
    next.set(n, p);
    if (p === same.length) continue;
    const close = runs[same[p]!]!;
    const content = line.slice(run.end, close.start);
    if (!table || !content.includes("|")) {
      prose(line.slice(done, run.start), out, done === 0, options);
      // GitHub removes one space on each side when there is one on both.
      const padded = content.length > 2 && content.startsWith(" ") && content.endsWith(" ") && /[^ ]/.test(content);
      span(padded ? content.slice(1, -1) : content, out);
      done = close.end;
    }
    k = same[p]!;
  }
  prose(line.slice(done), out, done === 0, options);
}

/**
 * A long dash at the start of a line, after the markers of quotes and list
 * items: shown as a hyphen, it would open a list item.
 */
const LEADING_DASH = /^([ \t]*(?:>[ \t]*|(?:[*+-]|\d{1,9}[.)])[ \t]+)*)[\u2013\u2014][ \t]*/;

/** Prose: tokens become code spans, the rest is escaped. */
function prose(text: string, out: Piece[], lineStart: boolean, options: InertOptions): void {
  let done = 0;
  // Dashes go before the tokens: a URL ends at the space of " - ". A dash
  // that starts a line becomes a hyphen escaped below, which opens no list
  // item and makes no heading of the line above.
  const lead = options.dashes && lineStart ? LEADING_DASH.exec(text) : null;
  if (lead) {
    const rest = plainDashes(text.slice(lead[0].length)).replace(/^ +/, "");
    text = `${lead[1]}-${rest ? " " + rest : ""}`;
  } else if (options.dashes) {
    text = plainDashes(text);
  }
  // The markers before the hyphen escape nothing, so it keeps its place.
  const at = lead ? lead[1]!.length : -1;
  const push = (from: number, to: number) => {
    const escaped = text.slice(from, to).replace(ESCAPED, "\\$&");
    const shown = from === 0 && at >= 0 && to > at ? escaped.slice(0, at) + "\\" + escaped.slice(at) : escaped;
    out.push({ text: shown, atomic: false, prose: true });
  };
  const emit = (start: number, end: number) => {
    if (start > done) push(done, start);
    span(text.slice(start, end), out);
    done = end;
  };
  for (const { 0: word, index: at } of text.matchAll(WORD)) {
    if (LINK.test(word)) {
      const [start, end] = linkBounds(word);
      emit(at + start, at + end);
      continue;
    }
    const tokens = new RegExp(TOKEN);
    let last = 0;
    for (let found; (found = tokens.exec(word));) {
      const { 0: token, index } = found;
      let start = index;
      // _GH-12_ is emphasis around a reference: the underscores stay prose.
      let end = index + token.length;
      while (word[end - 1] === "_") end--;
      if (token[0] === "#") {
        // owner/repo#12 is one reference.
        while (start > last && /[\w./-]/.test(word[start - 1]!)) start--;
        while (word[start] === "_") start++;
      } else if (/^[@\uff20\ufe6b]/.test(token) && emailAt(word, index, last, at === 0 || /\s/.test(text[at - 1]!))) {
        // What follows the at sign of an email address is read again.
        tokens.lastIndex = index + 1;
        continue;
      }
      emit(at + start, at + end);
      last = end;
    }
  }
  if (done < text.length) push(done, text.length);
}

/**
 * Prose without long dashes: an em dash, or an en dash next to a space,
 * becomes " - "; an en dash between two words or numbers becomes "-".
 */
export function plainDashes(text: string): string {
  return text
    .replace(/[ \t]*\u2014[ \t]*/g, " - ")
    .replace(/[ \t]+\u2013[ \t]*|[ \t]*\u2013[ \t]+/g, " - ")
    .replace(/\u2013/g, "-");
}

/**
 * True when the at sign at `at` starts the domain of an email address: GitHub
 * only mentions after a character that is not a letter or digit. The address
 * must start the word, after a space, or follow a code span (`from`, before
 * which `word` is code), so that no link GitHub finds before it can take its
 * first letters and leave the at sign at the start of a text. Not after a
 * possible commit SHA (abc1234@x) nor after another address (a@b.co@x).
 */
function emailAt(word: string, at: number, from: number, spaced: boolean): boolean {
  let start = at;
  while (start > from && /[a-z0-9]/i.test(word[start - 1]!)) start--;
  if (start === at || /^[0-9a-f]{7,}$/i.test(word.slice(start, at))) return false;
  while (start > from && /[\w.%+-]/.test(word[start - 1]!)) start--;
  return start === from && (from > 0 || spaced);
}

/**
 * The URL of a word, without the punctuation around it, as GitHub would link
 * it: "(see https://x)." leaves "(" and ")." to the prose. Only punctuation
 * is left out, so the prose never gets a part of the URL.
 */
function linkBounds(word: string): [number, number] {
  let start = 0;
  let end = word.length;
  while (start < end && /[("'*_]/.test(word[start]!)) start++;
  const url = word.slice(start, end);
  const opened = url.split("(").length;
  let closed = url.split(")").length;
  for (;;) {
    const last = word[end - 1]!;
    const unbalanced = last === ")" && opened < closed;
    if (end - start <= 1 || !(unbalanced || /[.,;:!?'"*_]/.test(last))) return [start, end];
    if (last === ")") closed--;
    end--;
  }
}

/**
 * A code span. Right after another one, both become one span: side by side,
 * the closing fence of the first and the opening fence of the second would
 * make one longer backtick run, and GitHub would pair the runs otherwise. Its
 * text is written once the line is done, see inertPieces.
 */
function span(code: string, out: Piece[]): void {
  const last = out.at(-1);
  if (last?.code !== undefined) {
    last.code += code;
    return;
  }
  // $` opens math on GitHub, which would no longer be code.
  out.push({ text: last?.text.endsWith("$") ? " " : "", atomic: true, code });
}
