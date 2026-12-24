// Decides which part of a pull request diff goes to which model session.
//
// Oversized diffs: a diff above the per-session limit is packed into at most
// MAX_DIFF_BATCHES groups of whole files. A file is never split, so hunks keep
// their real line numbers. Dependency lock files are left out first and listed
// in the report. Anything that still does not fit is refused.
//
// Incremental reviews: with a compatible report of an earlier head, files whose
// content did not change since that head are not sent again. Their earlier
// findings come back as candidates and are verified again at the new head,
// because a change elsewhere may have fixed them. Any doubt means a full review.
import { parseFinding, type Finding } from "./findings.ts";
import {
  changedPaths,
  DiffTooLargeError,
  parseDiff,
  survivingLines,
  type DiffSection,
} from "./git.ts";
import type { ReviewReport } from "./pipeline.ts";

/** Diff characters given to one session. */
export const MAX_SESSION_DIFF_CHARS = 400_000;
/** Sessions per review pass, so a pass reads at most 1.2 M diff characters. */
export const MAX_DIFF_BATCHES = 3;

const LOCK_FILE = /\.lock$|(^|\/)(package-lock\.json|pnpm-lock\.yaml|bun\.lockb)$/i;

/** Group sections into batches. Throws DiffTooLargeError when they cannot fit. */
export function planBatches(sections: DiffSection[]): { batches: DiffSection[][]; omitted: string[] } {
  const size = (list: DiffSection[]) => list.reduce((sum, s) => sum + s.text.length, 0);
  if (sections.length === 0) return { batches: [], omitted: [] };
  if (size(sections) <= MAX_SESSION_DIFF_CHARS) return { batches: [sections], omitted: [] };
  const omitted = sections.filter((s) => LOCK_FILE.test(s.path)).map((s) => s.path);
  const batches: DiffSection[][] = [];
  for (const section of sections) {
    if (LOCK_FILE.test(section.path)) continue;
    if (section.text.length > MAX_SESSION_DIFF_CHARS) {
      throw new DiffTooLargeError(
        `Diff too large: ${JSON.stringify(section.path)} alone exceeds ${MAX_SESSION_DIFF_CHARS} characters`,
      );
    }
    const batch = batches.find((b) => size(b) + section.text.length <= MAX_SESSION_DIFF_CHARS);
    if (batch) batch.push(section);
    else batches.push([section]);
  }
  if (batches.length === 0) throw new DiffTooLargeError("Diff too large: only lock files, nothing to review");
  if (batches.length > MAX_DIFF_BATCHES) {
    throw new DiffTooLargeError(
      `Diff too large: ${batches.length} sessions needed, at most ${MAX_DIFF_BATCHES} allowed`,
    );
  }
  return { batches, omitted };
}

export type IncrementalPlan =
  | { mode: "full"; reason: string }
  | { mode: "incremental"; pending: DiffSection[]; reused: string[]; carried: Finding[] };

/** Compare the pull request with an earlier report. Never throws on a bad report. */
export async function planIncremental(input: {
  repo: string;
  base: string;
  head: string;
  /** Fingerprint of models, prompts and repository settings of this review. */
  contract: string;
  previous: ReviewReport;
  sections: DiffSection[];
  anchors: Set<string>;
  pathspecs: string[];
}): Promise<IncrementalPlan> {
  const { repo, base, head, previous, sections, anchors, pathspecs } = input;
  const full = (reason: string): IncrementalPlan => ({ mode: "full", reason });
  if (previous.status !== "ok") return full("previous_failed");
  if (!previous.coverage || previous.coverage.contract !== input.contract) return full("settings_changed");
  // With the same base, an unchanged blob gives the same diff and anchors.
  if (previous.base !== base) return full("base_changed");
  // Candidates dropped by the cap were never verified: read their files again.
  if (previous.review.droppedByCap > 0) return full("candidates_dropped");

  const prior: Finding[] = [];
  for (const { file, line, problem, example, suggestion } of [
    ...previous.findings,
    ...previous.compatibilityRisks,
  ]) {
    const parsed = parseFinding({ file, line, problem, example, suggestion });
    if (!parsed.ok) return full("invalid_report");
    prior.push(parsed.value);
  }

  let changed: Set<string>;
  let survivors: Map<string, string>;
  try {
    changed = await changedPaths(repo, previous.head, head, pathspecs);
    survivors = await survivingLines(repo, previous.head, head, prior.map((f) => `${f.file}:${f.line}`));
  } catch {
    return full("previous_head_unavailable");
  }
  // A file restored to its base content has left the diff, so no session would
  // see that change although it may break the files that relied on it.
  const touched = await changedPaths(repo, base, head, pathspecs);
  if ([...changed].some((path) => !touched.has(path))) return full("change_reverted");

  const covered = new Set(previous.coverage.files);
  const reusable = (s: DiffSection) => s.path !== "" && covered.has(s.path) && !changed.has(s.path);
  let pending = sections.filter((s) => !reusable(s));
  if (!pending.some((s) => parseDiff(s.text).addedLines > 0)) {
    // Something changed but no line of it can carry a finding.
    if (changed.size > 0) return full("no_added_line");
    pending = [];
  }
  const carried = prior.flatMap((finding) => {
    const anchor = survivors.get(`${finding.file}:${finding.line}`);
    if (!anchor || !anchors.has(anchor)) return [];
    return [{ ...finding, line: Number(anchor.slice(anchor.lastIndexOf(":") + 1)) }];
  });
  return {
    mode: "incremental",
    pending,
    reused: sections.filter(reusable).map((s) => s.path),
    carried,
  };
}
