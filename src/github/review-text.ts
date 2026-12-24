// Text of the review published on GitHub: the summary body, the inline
// comments, and the list of files that no model read. File names come from
// the pull request and are untrusted: they are always shown as inline code,
// with control and bidirectional characters replaced, so that a name can
// neither format the review, nor mention someone, nor break out of its line.
import type { ReviewReport } from "../pipeline.ts";

type Finding = ReviewReport["findings"][number];

/** Names shown per category before "and N more". */
export const MAX_LISTED_FILES = 10;
/** Longest name shown, in characters, before it is cut. */
const MAX_NAME_LENGTH = 200;
/** GitHub refuses a review body over 65,536 characters. */
export const MAX_BODY_LENGTH = 60_000;

/**
 * Untrusted text as a Markdown code span. Line breaks, other control
 * characters and bidirectional overrides become U+FFFD; the fence is longer
 * than any run of backticks inside. Mentions, links and HTML stay inert.
 */
export function codeSpan(text: string): string {
  let safe = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "\ufffd");
  if (safe.length > MAX_NAME_LENGTH) safe = safe.slice(0, MAX_NAME_LENGTH) + "...";
  if (safe === "") safe = "\ufffd";
  const longest = Math.max(0, ...(safe.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = /^[` ]|[` ]$/.test(safe) ? " " : "";
  return fence + pad + safe + pad + fence;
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
    findingText(finding),
  ].join("\n");
}

function findingText(finding: Finding): string {
  return [
    finding.problem,
    "",
    `Example: ${finding.example}`,
    "",
    `Suggested fix: ${finding.suggestion}`,
    "",
    `Verification: ${finding.verification}`,
  ].join("\n");
}

/**
 * Body of the published review: the count, then the unreviewed files. With
 * `inline: false`, GitHub refused the inline comments and the findings are
 * written in the body instead, cut to fit GitHub's limit.
 */
export function reviewBody(report: ReviewReport, findings: Finding[], options = { inline: true }): string {
  const parts = [
    findings.length
      ? `NTReview · ${findings.length} confirmed finding(s)`
      : "NTReview · no new confirmed finding",
  ];
  if (!options.inline && findings.length) {
    parts.push(
      "GitHub refused the inline comments (HTTP 422), for example because a line is no longer " +
        "part of the diff. The findings follow.",
    );
    for (const finding of findings) {
      parts.push(`#### ${codeSpan(`${finding.file}:${finding.line}`)}\n\n${findingText(finding)}`);
    }
  }
  const unreviewed = unreviewedSection(report);
  let body = parts.join("\n\n");
  // The list of unreviewed files is short and always kept whole, at the end.
  const tail = unreviewed ? "\n\n" + unreviewed : "";
  if (body.length + tail.length > MAX_BODY_LENGTH) {
    const cut = "\n\n_(cut: the full text is in the NTReview report)_";
    body = body.slice(0, MAX_BODY_LENGTH - cut.length - tail.length) + cut;
  }
  return body + tail;
}
