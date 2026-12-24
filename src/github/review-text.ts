// Text of the review published on GitHub: the summary body, the inline
// comments, and the list of files that no model read. File names come from
// the pull request and are untrusted: they are always shown as inline code,
// with control, bidirectional and invisible characters replaced, so that a
// name can neither format the review, nor mention someone, nor break out of
// its line. Text written by models goes through model-text.ts, which leaves
// no mention, reference, link, image or HTML. Every text is cut on whole
// characters and kept well formed.
import type { ReviewReport } from "../pipeline.ts";
import { inertPieces, literalSpan, type Piece } from "./model-text.ts";

type Finding = ReviewReport["findings"][number];

/** Names shown per category before "and N more". */
export const MAX_LISTED_FILES = 10;
/** Longest name shown, in characters, before it is cut. */
const MAX_NAME_LENGTH = 200;
/** GitHub refuses a review body over 65,536 characters. */
export const MAX_BODY_LENGTH = 60_000;
/**
 * Longest field of a finding sent to GitHub, in characters. Models write at
 * most 1,500 (findings.ts); this only bounds what a report could hold.
 */
export const MAX_FIELD_LENGTH = 20_000;

/**
 * Characters replaced in a name: controls, line separators, bidirectional
 * marks and overrides, and invisible characters (zero width, word joiner,
 * byte order mark) that could hide part of a name.
 */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;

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
  return out;
}

export interface UnreviewedGroup {
  label: string;
  files: string[];
}

/** Files of the pull request that no model read in this review, by cause. */
export function unreviewedFiles(report: ReviewReport): UnreviewedGroup[] {
  const groups: UnreviewedGroup[] = [
    { label: "lock file(s) left out of an oversized diff", files: report.diff.omitted ?? [] },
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

export function formatComment(finding: Finding): string {
  return [
    "**NTReview** - finding confirmed by an independent verification session.",
    "",
    findingPieces(finding).map((piece) => piece.text).join(""),
  ].join("\n").toWellFormed();
}

/** The model text of a finding, each field made inert on its own: an open fence ends with its field. */
function findingPieces(finding: Finding): Piece[] {
  const label = (text: string): Piece => ({ text, atomic: false });
  return [
    ...fieldPieces(finding.problem),
    label("\n\nExample: "),
    ...fieldPieces(finding.example),
    label("\n\nSuggested fix: "),
    ...fieldPieces(finding.suggestion),
    label("\n\nVerification: "),
    ...fieldPieces(finding.verification),
  ];
}

/** A field cut to MAX_FIELD_LENGTH before it is made inert, the cut said after it. */
function fieldPieces(text: string): Piece[] {
  if (text.length <= MAX_FIELD_LENGTH) return inertPieces(text);
  return [
    ...inertPieces(cutText(text, MAX_FIELD_LENGTH)),
    { text: "\n\n_(cut: the full text is in the NTReview report)_", atomic: false },
  ];
}

/**
 * Body of the published review: the count, then the unreviewed files. With
 * `inline: false`, GitHub refused the inline comments and the findings are
 * written in the body instead. They come last, after the list of unreviewed
 * files, and only they are cut to fit GitHub's limit, never inside a code
 * span.
 */
export function reviewBody(report: ReviewReport, findings: Finding[], options = { inline: true }): string {
  const header = findings.length
    ? `NTReview · ${findings.length} confirmed finding(s)`
    : "NTReview · no new confirmed finding";
  const unreviewed = unreviewedSection(report);
  const head = [header, ...(unreviewed ? [unreviewed] : [])];
  if (options.inline || !findings.length) return head.join("\n\n").toWellFormed();
  const pieces = findings.flatMap((f, i): Piece[] => [
    { text: `${i ? "\n\n" : ""}#### ${codeSpan(`${f.file}:${f.line}`)}\n\n`, atomic: true },
    ...findingPieces(f),
  ]);
  let notice = "GitHub refused the inline comments (HTTP 422), for example because a line is no longer " +
    "part of the diff. The findings follow.";
  let rest = pieces.map((piece) => piece.text).join("");
  if ([...head, notice, rest].join("\n\n").length > MAX_BODY_LENGTH) {
    notice += " They are cut to fit GitHub's limit: the full text is in the NTReview report.";
    rest = cutPieces(pieces, MAX_BODY_LENGTH - [...head, notice, ""].join("\n\n").length);
  }
  return [...head, notice, rest].join("\n\n");
}
