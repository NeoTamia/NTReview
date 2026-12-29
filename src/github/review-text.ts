// Text of the review published on GitHub: the summary body, the inline
// comments, and the list of files that no model read. File names come from
// the pull request and are untrusted: they are always shown as inline code,
// with control, bidirectional and invisible characters replaced, so that a
// name can neither format the review, nor mention someone, nor break out of
// its line. Text written by models goes through model-text.ts, which leaves
// no mention, reference, link, image or HTML. Every text is cut on whole
// characters and kept well formed.
//
// The only links and HTML are ours: links to a file line or a commit, built
// from the repository name, a commit SHA and an encoded path, and the static
// <details> tags folding the verification. Model text never adds one.
//
// The writing follows the reader of a review comment: the defect first, then
// one example, then the fix, nothing the diff already shows. These rules are
// adapted from the i-have-adhd skill by Ayoub Ghriss (MIT license,
// https://github.com/ayghri/i-have-adhd).
import { TARGET_LENGTH, type Severity } from "../findings.ts";
import type { ReviewReport } from "../pipeline.ts";
import { INVISIBLE, inertPieces, isDelimiterRow, literalSpan, type InertOptions, type Piece } from "./model-text.ts";

type Finding = ReviewReport["findings"][number];

/** Names shown per category before "and N more". */
export const MAX_LISTED_FILES = 10;
/** Findings listed in the review body before "and N more". */
export const MAX_LISTED_FINDINGS = 10;
/** Longest name shown, in characters, before it is cut. */
const MAX_NAME_LENGTH = 200;
/** GitHub refuses a review body over 65,536 characters. */
export const MAX_BODY_LENGTH = 60_000;
/**
 * Longest text of each field shown on GitHub, in characters: twice the length
 * the models are asked for (findings.ts). A longer text is cut after a word,
 * with CUT_NOTE, never refused; the report keeps it whole. Code is never cut,
 * see CODE_LENGTH.
 */
export const DISPLAY_LENGTH = {
  problem: 2 * TARGET_LENGTH.problem,
  example: 2 * TARGET_LENGTH.example,
  suggestion: 2 * TARGET_LENGTH.suggestion,
  verification: 2 * TARGET_LENGTH.verification,
} as const;
/**
 * Longest field holding a code span or block past its display length. Such a
 * code is kept whole up to this length, or left out: a suggestion is never
 * published as half a fix. A field holds at most 1,500 characters, plus fences.
 */
export const CODE_LENGTH = 2_000;
/** Longest title in the list of the review body. */
const LIST_TITLE_LENGTH = 160;
/** Ends a field that was cut. */
export const CUT_NOTE = "_(cut, the full text is in the NTReview report)_";
/** Ends a title that was cut. */
const TITLE_MARK = " \\[...]";
/** Model text is shown without long dashes, in prose only. */
const DASHES: InertOptions = { dashes: true };

/** Characters replaced in a name: controls, and the invisible characters of model-text.ts. */
const UNSAFE = new RegExp(`[\\u0000-\\u001f\\u007f-\\u009f]|${INVISIBLE}`, "gu");

/**
 * At most `max` UTF-16 units of `text`, never half of a surrogate pair: GitHub
 * refuses a body that is not valid UTF-8 (HTTP 400). Lone surrogates already
 * in the text become U+FFFD.
 */
export function cutText(text: string, max: number): string {
  const well = text.toWellFormed();
  if (well.length <= max) return well;
  const cut = well.slice(0, max);
  // The text is well formed: a high surrogate at the end lost its pair.
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * Untrusted text as a Markdown code span. Line breaks, other control
 * characters, bidirectional and invisible characters become U+FFFD; the fence
 * is longer than any run of backticks inside. Mentions, links and HTML stay
 * inert.
 */
export function codeSpan(text: string): string {
  let safe = text.toWellFormed().replace(UNSAFE, "\ufffd");
  if (safe.length > MAX_NAME_LENGTH) safe = cutText(safe, MAX_NAME_LENGTH) + "...";
  return literalSpan(safe === "" ? "\ufffd" : safe);
}

/**
 * The longest prefix of `pieces` within `max` UTF-16 units, never cut inside
 * an atomic piece: half a code span would leave its text outside code. The
 * result must end the text, since a cut fence stays open.
 */
export function cutPieces(pieces: Piece[], max: number): string {
  let out = "";
  for (const piece of pieces) {
    if (out.length + piece.text.length <= max) {
      out += piece.text;
      continue;
    }
    if (!piece.atomic) out += cutText(piece.text, max - out.length);
    break;
  }
  return withoutRowTail(out);
}

/**
 * `text` without its last line when that line could be a table delimiter row.
 * A cut shortens only the last line, and could turn it into a row under a
 * line whose code spans hold a pipe; the other lines were read whole.
 */
function withoutRowTail(text: string): string {
  const start = text.lastIndexOf("\n") + 1;
  return isDelimiterRow(text.slice(start)) ? text.slice(0, Math.max(0, start - 1)) : text;
}

export interface UnreviewedGroup {
  label: string;
  files: string[];
}

/** Files of the pull request that no model read in this review, by cause. */
export function unreviewedFiles(report: ReviewReport): UnreviewedGroup[] {
  const groups: UnreviewedGroup[] = [
    { label: "lock file(s) left out of an oversized diff", files: report.diff.omitted ?? [] },
    { label: "file(s) too large to review (exceeds the per-session limit)", files: report.diff.oversized ?? [] },
    { label: "file(s) deferred, every verification slot was already taken", files: report.diff.deferred ?? [] },
    {
      label: "file(s) with only deletions or binary data, no added line to review",
      files: report.incremental?.unanchoredFiles ?? [],
    },
  ];
  return groups.filter((group) => group.files.length > 0);
}

/** Markdown section naming the unreviewed files, or "" when every file was read. */
export function unreviewedSection(report: ReviewReport): string {
  const groups = unreviewedFiles(report);
  if (!groups.length) return "";
  const lines = groups.map(({ label, files }) => {
    const shown = files.slice(0, MAX_LISTED_FILES).map(codeSpan).join(", ");
    const more = files.length > MAX_LISTED_FILES ? `, and ${files.length - MAX_LISTED_FILES} more` : "";
    return `- ${files.length} ${label}: ${shown}${more}`;
  });
  return [
    "**Not reviewed.** No model read these files, so this review says nothing about them:",
    "",
    ...lines,
  ].join("\n");
}

/** Model text with "\n" line breaks: inertPieces reads a lone "\r" as one too, so a title must. */
export function normalizeText(text: string | undefined): string {
  return (text ?? "").toWellFormed().replace(/\r\n?/g, "\n").trim();
}

/**
 * The code spans of a line, as [start, end) ranges. Paired as model-text.ts
 * pairs them: a backtick run with the next one of the same length.
 */
function backtickRuns(line: string): { spans: [number, number][] } {
  const runs = [...line.matchAll(/`+/g)].map((m) => [m.index, m.index + m[0].length] as [number, number]);
  const spans: [number, number][] = [];
  for (let k = 0; k < runs.length; k++) {
    const [start, end] = runs[k]!;
    const close = runs.findIndex(([s, e], j) => j > k && e - s === end - start);
    if (close < 0) continue;
    spans.push([start, runs[close]![1]]);
    k = close;
  }
  return { spans };
}

/** Abbreviations whose period does not end a sentence, and initials such as U.S. */
const ABBREVIATION = /(?:^|[\s(])(?:e\.g|i\.e|vs|cf|etc|dr|mr|mrs|ms|(?:[A-Z]\.)+[A-Z])$/i;

/**
 * The ** pairs of a line that GitHub reads as strong emphasis, outside code:
 * an opener after a space, a punctuation mark or the start, before a
 * non-space; a closer after a non-space, before a space, a punctuation mark
 * or the end. "2**3", "**kwargs" or "**\/*.ts" are no pair and stay.
 */
function strongPairs(line: string): [number, number][] {
  const code = backtickRuns(line).spans;
  const runs = [...line.matchAll(/(?<!\*)\*\*(?!\*)/g)]
    .map((m) => m.index)
    .filter((at) => !code.some(([start, end]) => at >= start && at < end));
  const word = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
  const space = (c: string | undefined) => c === undefined || /\s/.test(c);
  const pairs: [number, number][] = [];
  for (let k = 0; k < runs.length; k++) {
    const open = runs[k]!;
    if (word(line[open - 1]) || space(line[open + 2])) continue;
    const close = runs.findIndex((at, j) => j > k && !space(line[at - 1]) && !word(line[at + 2]));
    if (close < 0) continue;
    pairs.push([open, open + 2], [runs[close]!, runs[close]! + 2]);
    k = close;
  }
  return pairs;
}

/** `text` without the parts in `ranges`, sorted [start, end) ranges. */
function without(text: string, ranges: [number, number][]): string {
  let out = "";
  let done = 0;
  for (const [start, end] of ranges) {
    out += text.slice(done, start);
    done = end;
  }
  return out + text.slice(done);
}

/**
 * The first sentence of a problem, its title, and the rest. The sentence ends
 * at a period, question or exclamation mark outside code, followed by the end
 * of the first line or by a space and an upper case letter or a backtick. The
 * title is shown in bold: the ** pairs of the first line that GitHub would
 * read as strong emphasis are dropped. No title when the problem opens with a
 * code block.
 */
export function splitTitle(problem: string): { title: string; rest: string } {
  const text = normalizeText(problem);
  const newline = text.indexOf("\n");
  const line = newline < 0 ? text : text.slice(0, newline);
  // "**Bug:** the limit..." would otherwise show its asterisks escaped.
  const first = without(line, strongPairs(line));
  const after = newline < 0 ? "" : text.slice(newline + 1).replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  if (/^\s*(?:`{3,}|~{3,})/.test(first)) return { title: "", rest: text };
  const { spans } = backtickRuns(first);
  let end = first.length;
  for (const { index: at } of first.matchAll(/[.!?](?=\s+[A-Z`]|\s*$)/g)) {
    if (spans.some(([start, stop]) => at >= start && at < stop)) continue;
    if (ABBREVIATION.test(first.slice(0, at))) continue;
    end = at + 1;
    break;
  }
  const rest = [first.slice(end).trim(), after].filter((part) => part !== "").join("\n");
  return { title: first.slice(0, end).replace(/\s+/g, " ").trim(), rest };
}

/** Owner and name of the repository, to build links to its files. */
export interface RepositoryRef {
  owner: string;
  repo: string;
}

/** An owner or repository name; "." and ".." would move a URL to another page. */
const NAME = /^(?!\.\.?$)[A-Za-z0-9_.-]{1,100}$/;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A path segment with every character but letters, digits and -_.~ percent-encoded. */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment.toWellFormed())
    .replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

/**
 * Link to a line of a file at a commit, or null when a part is not what
 * GitHub names hold. A path segment that is empty, "." or ".." gets no link,
 * since a URL parser would resolve it, even percent-encoded, to another page.
 */
export function blobUrl(repository: RepositoryRef, sha: string, path: string, line: number): string | null {
  const segments = path.split("/");
  if (!NAME.test(repository.owner) || !NAME.test(repository.repo) || !SHA.test(sha)) return null;
  if (!Number.isInteger(line) || line < 1 || path.length > 1_000) return null;
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  const base = `https://github.com/${repository.owner}/${repository.repo}`;
  return `${base}/blob/${sha}/${segments.map(encodeSegment).join("/")}#L${line}`;
}

/**
 * True when a `]` of `path` closes no `[` before it. At the start of a list
 * item, "[`a]:1`](...)" is read as a link reference definition, whose label
 * ignores code spans and ends at the first `]`, and the item would vanish. A
 * label holding a `[` is no label: "x/[id]/page.tsx" is safe.
 */
function closesLabel(path: string): boolean {
  let depth = 0;
  for (const c of path) {
    if (c === "[") depth++;
    else if (c === "]" && --depth < 0) return true;
  }
  return false;
}

/**
 * `path:line` as inline code, linked to the line at `sha` when the parts allow
 * it. No link when a `]` could end a link label (closesLabel), or for a
 * backslash, which escapes a bracket in a label.
 */
export function locationLink(path: string, line: number, sha: string, repository?: RepositoryRef): string {
  const text = codeSpan(`${path}:${line}`);
  const safe = !closesLabel(path) && !path.includes("\\");
  const url = repository && safe ? blobUrl(repository, sha, path, line) : null;
  return url ? `[${text}](${url})` : text;
}

/** The short SHA as inline code, linked to the commit when the parts allow it. */
function commitLink(sha: string, repository?: RepositoryRef): string {
  const text = codeSpan(sha.slice(0, 7));
  if (!repository || !SHA.test(sha) || !NAME.test(repository.owner) || !NAME.test(repository.repo)) return text;
  return `[${text}](https://github.com/${repository.owner}/${repository.repo}/commit/${sha})`;
}

const label = (text: string, atomic = false): Piece => ({ text, atomic });

/** Prose of at most `max` units, cut after a word, never after half an escape. */
function cutProse(text: string, max: number): string {
  if (max <= 0) return "";
  let cut = cutText(text, max);
  const space = cut.search(/\s\S*$/);
  if (space > 0) cut = cut.slice(0, space);
  cut = cut.trimEnd();
  // An odd run of backslashes at the end would escape what follows.
  return /(?:^|[^\\])(?:\\\\)*\\$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * The inert pieces of a field within `max` units. Only prose is cut, after a
 * word. A code span or block is never cut: past `max`, it is kept whole while
 * the field stays within CODE_LENGTH, and left out otherwise.
 */
function cutInert(pieces: Piece[], max: number): { pieces: Piece[]; cut: boolean } {
  if (pieces.reduce((n, piece) => n + piece.text.length, 0) <= max) return { pieces, cut: false };
  const code = Math.max(max, CODE_LENGTH);
  const out: Piece[] = [];
  let length = 0;
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i]!;
    const next = pieces[i + 1];
    // The line break before a code that still fits goes with it.
    const before = !piece.prose && !piece.atomic && next?.atomic === true &&
      length + piece.text.length + next.text.length <= code;
    if (length + piece.text.length <= (piece.atomic || before ? code : max)) {
      out.push(piece);
      length += piece.text.length;
      continue;
    }
    const kept = piece.prose ? cutProse(piece.text, max - length) : "";
    if (kept) out.push({ ...piece, text: kept });
    return { pieces: trimEnd(out), cut: true };
  }
  // Every piece fitted: only code went past `max`.
  return { pieces, cut: false };
}

/**
 * Cut pieces without trailing blank pieces, nor a last line that the cut
 * made a possible table delimiter row (see withoutRowTail). Such a line holds
 * no code: a span or a fence would hold a backtick.
 */
function trimEnd(pieces: Piece[]): Piece[] {
  const out = [...pieces];
  const blank = () => {
    while (out.length && !out.at(-1)!.atomic && out.at(-1)!.text.trim() === "") out.pop();
  };
  blank();
  const text = out.map((piece) => piece.text).join("");
  let drop = text.length - withoutRowTail(text).length;
  while (drop > 0 && out.length) {
    const last = out.pop()!;
    if (last.text.length > drop) out.push({ ...last, text: last.text.slice(0, last.text.length - drop) });
    drop -= last.text.length;
  }
  blank();
  return out;
}

/** CUT_NOTE after the pieces of a cut field, on its own line after a code block. */
function cutNote(pieces: Piece[]): Piece {
  return label(`${pieces.at(-1)?.block ? "\n" : pieces.length ? " " : ""}${CUT_NOTE}`);
}

/** Model text as inert pieces within `max` units, with CUT_NOTE when it was cut. */
function textPieces(text: string, max: number): Piece[] {
  const { pieces, cut } = cutInert(inertPieces(normalizeText(text), DASHES), max);
  return cut ? [...pieces, cutNote(pieces)] : pieces;
}

/**
 * A labelled field, made inert on its own: an open fence ends with its field.
 * A field that opens with a code block starts on the next line, right after
 * the label.
 */
function fieldPieces(name: string, text: string, max: number): Piece[] {
  const pieces = textPieces(text, max);
  return [label(`\n\n${name}:${pieces[0]?.text.startsWith("\n") ? "" : " "}`), ...pieces];
}

/**
 * A title as inert pieces of one line within `max` units, or null when it
 * cannot be one: a lone "\r" that model-text.ts reads as a line break, or a
 * block, would leave the closing ** of the bold on a fence line.
 */
function titleLine(title: string, max: number): Piece[] | null {
  const { pieces, cut } = cutInert(inertPieces(title, DASHES), max);
  if (!pieces.length || pieces.some((piece) => piece.block || piece.text.includes("\n"))) return null;
  // * and _ of the prose would end or open emphasis, in the bold of a comment
  // or across the titles of the summary list.
  const escaped = pieces.map((piece) => piece.prose ? { ...piece, text: piece.text.replace(/[*_]/g, "\\$&") } : piece);
  return cut ? [...escaped, label(TITLE_MARK)] : escaped;
}

/** Fence label of a fix, from the extension of its file. */
const FENCE_LANGUAGE: Record<string, string> = {
  ts: "ts", mts: "ts", cts: "ts", tsx: "tsx", js: "js", mjs: "js", cjs: "js", jsx: "jsx",
  py: "python", go: "go", rs: "rust", java: "java", kt: "kotlin", kts: "kotlin", scala: "scala",
  rb: "ruby", php: "php", cs: "csharp", c: "c", h: "c", cc: "cpp", cpp: "cpp", hpp: "cpp",
  swift: "swift", dart: "dart", lua: "lua", zig: "zig", sh: "sh", bash: "bash", zsh: "sh",
  sql: "sql", json: "json", yaml: "yaml", yml: "yaml", toml: "toml", css: "css", scss: "scss",
  html: "html", vue: "vue", svelte: "svelte",
};
/** Starts a line of code: a lowercase keyword, then a space, a bracket or the end. */
const CODE_START =
  /^(?:const|let|var|return|if|else|for|while|do|switch|case|break|continue|throw|try|catch|finally|function|async|await|import|export|class|interface|type|enum|def|elif|raise|yield|pass|fn|pub|impl|func|defer)(?=[\s(;{]|$)/;
/** A whole line of code: a call, an assignment, or only closing brackets. */
const CODE_LINE = /^[\w$.]+(?:\(.*\))+;?$|^[\w$.[\]]+\s*[-+*/%|&^]?=(?![=>])\s*\S|^[)\]}]+[;,]?$/;
/** Five plain words in a row: a sentence, not code. */
const SENTENCE = /(?:\b[A-Za-z]+ ){4}[A-Za-z]+\b/;

/** Whether a line of a fix reads as code, not as a sentence. */
function codeLine(line: string): boolean {
  const t = line.trim();
  if (!t || t.endsWith(".") || SENTENCE.test(t)) return false;
  return CODE_START.test(t) || CODE_LINE.test(t) || /[;{}]$/.test(t);
}

/**
 * A fix written as bare code, put in a fenced block labelled from the file's
 * extension: models are asked for code in backticks but do not always do it,
 * and bare code renders as prose with its line breaks. A fix holding a fence,
 * or a line of prose, is left as written.
 */
export function fencedFix(suggestion: string, file: string): string {
  const text = normalizeText(suggestion);
  const lines = text.split("\n").filter((line) => line.trim());
  if (!lines.length || /^\s*(?:`{3,}|~{3,})/m.test(text) || !lines.every(codeLine)) return text;
  return fenced(text, file);
}

/** Code in a fenced block labelled from the extension of its file. */
function fenced(code: string, file: string): string {
  const language = FENCE_LANGUAGE[file.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() ?? ""] ?? "";
  const longest = Math.max(0, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${code}\n${fence}`;
}

/**
 * The fix: its sentence, then its code, as parseFinding stored it, in a
 * block. A fix that is not code (an empty fix_code) shows its sentence alone.
 * Only an older report, without fix_code, may hold code in its suggestion.
 */
function fixPieces(finding: Finding): Piece[] {
  const code = finding.fix_code;
  if (code === undefined) {
    return fieldPieces("Fix", fencedFix(finding.suggestion, finding.file), DISPLAY_LENGTH.suggestion);
  }
  // Only invisible characters would show as a block of replacement characters.
  if (!code.replace(UNSAFE, "").trim()) return fieldPieces("Fix", finding.suggestion, DISPLAY_LENGTH.suggestion);
  const sentence = normalizeText(finding.suggestion);
  const prose = sentence ? textPieces(sentence, DISPLAY_LENGTH.suggestion) : [];
  // A block is never cut: past CODE_LENGTH, it is left out. The line break
  // inertPieces writes before it does not count.
  const block = textPieces(fenced(code, finding.file), CODE_LENGTH + 1);
  const pieces = block.some((piece) => piece.block) ? block : [label(` ${CUT_NOTE}`)];
  const space = prose.length && !prose[0]!.text.startsWith("\n") ? " " : "";
  return [label(`\n\nFix:${space}`), ...prose, ...pieces];
}

/**
 * The text of a finding, each model field made inert on its own: the title in
 * bold, the rest of the problem, the example, the fix, and the verification
 * folded in a <details> block. Only the wrapper tags are ours; a blank line
 * after </summary> lets GitHub render the Markdown inside.
 */
function findingPieces(finding: Finding): Piece[] {
  const problem = normalizeText(finding.problem);
  const { title, rest } = splitTitle(problem);
  const bold = title ? titleLine(title, DISPLAY_LENGTH.problem) : null;
  // Without a title that fits on one line, the whole problem is its text.
  const body = bold ? rest : problem;
  const left = DISPLAY_LENGTH.problem - (bold ? title.length : 0);
  const verification = normalizeText(finding.verification);
  const severity = severityOf(finding);
  return [
    ...(bold
      ? [label(`**${severity ? `${severity}: ` : ""}`), ...bold, label("**")]
      : severity ? [label(`**${severity}**\n\n`)] : []),
    ...(body ? [label(bold ? "\n\n" : ""), ...textPieces(body, left)] : []),
    ...fieldPieces("Example", finding.example, DISPLAY_LENGTH.example),
    ...fixPieces(finding),
    ...(verification
      ? [
        label("\n\n<details><summary>Verification</summary>\n\n", true),
        ...textPieces(verification, DISPLAY_LENGTH.verification),
        label("\n\n</details>", true),
      ]
      : []),
  ];
}

export function formatComment(finding: Finding): string {
  return findingPieces(finding).map((piece) => piece.text).join("").toWellFormed();
}

function plural(count: number, one: string, many = one + "s"): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Label of a severity, from the trusted enum only: never model text. */
const SEVERITY_LABEL: Record<Severity, string> = { critical: "Critical", major: "Major", minor: "Minor" };
const severityOf = (f: Finding): string | undefined =>
  f.severity && Object.hasOwn(SEVERITY_LABEL, f.severity) ? SEVERITY_LABEL[f.severity] : undefined;

/**
 * Whether the review read and settled everything it was given: a model ran,
 * no file was deferred, no candidate was left past the verification cap or
 * unverified, no submission was set aside as invalid (never verified), no
 * verification failed and no planned second pass was skipped.
 * Lock files left out of an oversized diff do not count: no review reads them.
 */
export function reviewedInFull(report: ReviewReport): boolean {
  const review = report.review;
  return (review?.passes?.length ?? 0) > 0 &&
    !(report.diff?.deferred?.length) &&
    !review?.droppedByCap &&
    !(review?.invalid?.length) &&
    !review?.routing?.secondPassSkipped &&
    !(report.verification?.errors?.length) &&
    !(report.verification?.verdicts ?? []).some((v) => v.verdict === "unverified");
}

/** Changed lines up to which a pull request with no confirmed issue is level 1. */
export const SMALL_CHANGE_LINES = 200;

/** Risk of merging, on a scale of 1 to 5, or null when the review was partial. */
export interface Risk {
  level: 1 | 2 | 3 | 4 | 5 | null;
  label: "Minimal" | "Low" | "Moderate" | "High" | "Critical" | "Unknown";
  /** Short justification, from counts only: never model text. */
  why: string;
}

/**
 * Risk of merging, from the confirmed findings still present (new or reported
 * earlier): 5 Critical with a critical one, 4 High with a major one or one of
 * an older report without severity, 3 Moderate with minor ones only. Without a
 * finding, 1 Minimal up to SMALL_CHANGE_LINES changed lines of the whole pull
 * request and 2 Low beyond or with a compatibility risk, but only for a review
 * that settled everything: otherwise it is Unknown. A level from findings of a
 * partial review says so.
 */
export function riskOf(report: ReviewReport, listed: Finding[] = []): Risk {
  const all = [...new Map([...(report.findings ?? []), ...listed].map((f) => [`${f.file}:${f.line}`, f])).values()];
  const count = (severity: Severity) => all.filter((f) => f.severity === severity).length;
  const unrated = all.filter((f) => !f.severity || !Object.hasOwn(SEVERITY_LABEL, f.severity)).length;
  const why = [
    [count("critical"), "critical"],
    [count("major"), "major"],
    [unrated, "without severity"],
    [count("minor"), "minor"],
  ].filter(([n]) => (n as number) > 0).map(([n, name]) => `${n} ${name}`).join(", ");
  const full = reviewedInFull(report);
  const partly = full ? "" : ", partial review";
  if (count("critical")) return { level: 5, label: "Critical", why: why + partly };
  if (count("major") || unrated) return { level: 4, label: "High", why: why + partly };
  if (all.length) return { level: 3, label: "Moderate", why: why + partly };
  if (!full) return { level: null, label: "Unknown", why: "partial review" };
  // The whole pull request, even when only a push was read.
  const lines = report.diff?.changedLines ?? report.review?.routing?.changedLines ?? 0;
  const size = `no confirmed issue in ${plural(lines, "changed line")}`;
  const advisory = report.compatibilityRisks?.length ?? 0;
  if (advisory) return { level: 2, label: "Low", why: `${size}, ${plural(advisory, "compatibility risk")}` };
  return lines <= SMALL_CHANGE_LINES ? { level: 1, label: "Minimal", why: size } : { level: 2, label: "Low", why: size };
}

/** "Risk: 4/5 High (1 major)", or "Risk: Unknown (partial review)". */
export function riskText(risk: Risk): string {
  return risk.level === null ? `Risk: ${risk.label} (${risk.why})` : `Risk: ${risk.level}/5 ${risk.label} (${risk.why})`;
}

/**
 * PR summary section: title, language breakdown, and diff stats.
 * Deterministic — built from the report and the PR title, no LLM call.
 * Returns "" when there is nothing meaningful to summarize.
 */
function summarySection(report: ReviewReport, prTitle?: string): string {
  // Opt-in: only when the caller provides the PR title (production path).
  // Tests calling reviewBody directly without prTitle get the old format.
  if (!prTitle) return "";
  const files = report.diff?.files ?? [];
  if (files.length === 0) return "";

  const parts: string[] = [];

  // PR title as the summary headline.
  if (prTitle) {
    const title = normalizeText(prTitle).slice(0, 200);
    if (title) parts.push(`**${title}**`);
  }

  // Language breakdown from file extensions.
  const EXT_LANG: Record<string, string> = {
    ts: "TypeScript", tsx: "TypeScript", js: "JavaScript", jsx: "JavaScript",
    kt: "Kotlin", kts: "Kotlin", java: "Java", py: "Python",
    go: "Go", rs: "Rust", rb: "Ruby", php: "PHP",
    cs: "C#", cpp: "C++", c: "C", h: "C/C++", hpp: "C++",
    swift: "Swift", scala: "Scala", ex: "Elixir", exs: "Elixir",
    vue: "Vue", svelte: "Svelte", css: "CSS", scss: "SCSS",
    html: "HTML", md: "Markdown", yml: "YAML", yaml: "YAML",
    json: "JSON", toml: "TOML", xml: "XML", sql: "SQL",
    sh: "Shell", bash: "Shell", dockerfile: "Docker",
  };
  const langCount = new Map<string, number>();
  for (const file of files) {
    const ext = file.split(".").pop()?.toLowerCase() ?? "";
    const base = file.split("/").pop()?.toLowerCase() ?? "";
    const lang = EXT_LANG[ext] ?? (base === "dockerfile" ? "Docker" : null);
    if (lang) langCount.set(lang, (langCount.get(lang) ?? 0) + 1);
  }
  if (langCount.size > 0) {
    const langs = [...langCount.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([lang, count]) => `${lang} (${count})`)
      .join(", ");
    parts.push(`Files: ${plural(files.length, "file")} — ${langs}`);
  }

  // Diff stats.
  const added = report.diff?.addedLines ?? 0;
  const changed = report.diff?.changedLines ?? report.review?.routing?.changedLines ?? 0;
  if (changed > 0) {
    parts.push(`${plural(changed, "changed line")} (${added} added)`);
  }

  // OSV scan results.
  if (report.osv && report.osv.scanned.length > 0) {
    const vulnCount = report.osv.scanned.reduce((sum, s) => sum + s.vulnerabilities, 0);
    const depCount = report.osv.scanned.reduce((sum, s) => sum + s.deps, 0);
    if (vulnCount > 0) {
      parts.push(`**OSV: ${plural(vulnCount, "known vulnerability")}** in ${plural(depCount, "dependency")} scanned`);
    } else if (depCount > 0) {
      parts.push(`OSV: ${plural(depCount, "dependency")} scanned, no known vulnerabilities`);
    }
  }

  return parts.length > 0 ? parts.join("\n") : "";
}

/** First line of the body: how many issues this review posts, and the risk. */
function verdictLine(report: ReviewReport, findings: Finding[]): string {  const shown = new Set(findings.map((f) => `${f.file}:${f.line}`));
  const posted = (report.findings ?? []).filter((f) => !shown.has(`${f.file}:${f.line}`)).length;
  const fresh = posted ? "new confirmed issue" : "confirmed issue";
  const count = findings.length ? `**${plural(findings.length, fresh)}**` : `**No ${fresh}**`;
  const risk = riskText(riskOf(report, findings));
  return posted ? `${count} (${posted} reported earlier) · ${risk}` : `${count} · ${risk}`;
}

/** One line per finding, `path:line` linked to the file, then its title. */
function findingList(report: ReviewReport, findings: Finding[], repository?: RepositoryRef): string {
  if (!findings.length) return "";
  const lines = findings.slice(0, MAX_LISTED_FINDINGS).map((f) => {
    const { title } = splitTitle(normalizeText(f.problem));
    const line = title ? titleLine(title, LIST_TITLE_LENGTH) : null;
    const text = line ? line.map((piece) => piece.text).join("") : "";
    const severity = severityOf(f);
    return `- ${severity ? `**${severity}** ` : ""}${locationLink(f.file, f.line, report.head, repository)}${text ? `: ${text}` : ""}`;
  });
  if (findings.length > MAX_LISTED_FINDINGS) lines.push(`- and ${findings.length - MAX_LISTED_FINDINGS} more`);
  return lines.join("\n");
}

/** Candidates that were not posted, by cause, or "" when there are none. */
function notPostedLine(report: ReviewReport): string {
  const unverified = (report.verification?.verdicts ?? []).filter((v) => v.verdict === "unverified").length;
  const parts = [
    [report.verification?.rejected ?? 0, "rejected by verification"],
    [unverified, "left unverified"],
    [report.compatibilityRisks?.length ?? 0, "compatibility risk (advisory)", "compatibility risks (advisory)"],
    [report.review?.invalid?.length ?? 0, "set aside as invalid"],
    [report.review?.droppedByCap ?? 0, "over the verification cap"],
  ] as const;
  const shown = parts.filter(([count]) => count > 0)
    .map(([count, one, many]) => `${count} ${count === 1 || !many ? one : many}`);
  return shown.length ? `Not posted: ${shown.join(", ")}.` : "";
}

/** Last line of the body: what was reviewed, at which commit, by which models. */
function scopeLine(report: ReviewReport, repository?: RepositoryRef): string {
  const files = report.diff?.files?.length ?? 0;
  const incremental = report.incremental?.mode === "incremental" ? report.incremental : undefined;
  const kind = report.review?.routing?.deep ? "Deep review" : incremental ? "Incremental review" : "Full review";
  const reused = incremental?.reusedFiles.length
    ? ` (${incremental.reusedFiles.length} unchanged since ${commitLink(incremental.previousHead, repository)}, ` +
      "not read again)"
    : "";
  const models = [...new Set((report.review?.passes ?? []).map((pass) => pass.model))];
  const reviewers = (models.length ? models : [report.model]).filter(Boolean).map(codeSpan);
  const by = reviewers.length ? `, by ${reviewers.join(" and ")}` : "";
  // Nothing was verified when no candidate was found.
  const checked = report.verifyModel && (report.verification?.attempted ?? 0) > 0;
  const verified = checked ? `, verified by ${codeSpan(report.verifyModel)}` : "";
  const at = report.head ? ` at ${commitLink(report.head, repository)}` : "";
  return `${kind} of ${plural(files, "file")}${reused}${at}${by}${verified}.`;
}

/**
 * Body of the published review: the verdict, the list of findings, what was
 * not posted, the unreviewed files and the scope of the review. With
 * `inline: false`, GitHub refused the inline comments and the findings are
 * written in the body instead. They come last, after the list of unreviewed
 * files, and only they are cut to fit GitHub's limit, never inside a code
 * span.
 */
export function reviewBody(
  report: ReviewReport,
  findings: Finding[],
  options: { inline?: boolean; repository?: RepositoryRef; prTitle?: string } = {},
): string {
  const { inline = true, repository, prTitle } = options;
  const head = [
    summarySection(report, prTitle),
    verdictLine(report, findings),
    findingList(report, findings, repository),
    notPostedLine(report),
    unreviewedSection(report),
    scopeLine(report, repository),
  ].filter((part) => part !== "");
  if (inline || !findings.length) return head.join("\n\n").toWellFormed();
  const pieces = findings.flatMap((f, i): Piece[] => [
    label(`${i ? "\n\n" : ""}#### ${locationLink(f.file, f.line, report.head, repository)}\n\n`, true),
    ...findingPieces(f),
  ]);
  let notice = "GitHub refused the inline comments (HTTP 422), for example because a line is no longer " +
    "part of the diff. The findings follow.";
  let rest = pieces.map((piece) => piece.text).join("");
  if ([...head, notice, rest].join("\n\n").length > MAX_BODY_LENGTH) {
    notice += " They are cut to fit GitHub's limit: the full text is in the NTReview report.";
    rest = cutPieces(pieces, MAX_BODY_LENGTH - [...head, notice, ""].join("\n\n").length);
  }
  return [...head, notice, rest].join("\n\n").toWellFormed();
}
