// Decides which part of a pull request diff goes to which model session.
//
// Oversized diffs: a diff above the per-session limit is packed into at most
// MAX_DIFF_BATCHES groups of whole files. A file is never split, so hunks keep
// their real line numbers. Dependency lock files are left out first and listed
// in the report. Anything that still does not fit is refused.
//
// Incremental reviews: with a compatible report of an earlier head, files whose
// content did not change since that head are not sent again. Every earlier
// candidate, rejected ones included, is verified again at the new head, because
// a change elsewhere may have fixed it or made it reachable. Any doubt means a
// full review.
import { createHash } from "node:crypto";
import { parseFinding, type Finding } from "./findings.ts";
import {
  changedPaths,
  DiffTooLargeError,
  diffRevisions,
  parseDiff,
  splitDiff,
  survivingLines,
  type DiffSection,
} from "./git.ts";
import type { ReviewReport } from "./pipeline.ts";

/** Diff characters given to one session. */
export const MAX_SESSION_DIFF_CHARS = 400_000;
/** Sessions per review pass, so a pass reads at most 6 M diff characters. */
export const MAX_DIFF_BATCHES = 15;

/** Earlier candidates worth verifying again. Beyond that, a full review is cheaper. */
export const MAX_CARRIED = 20;
/**
 * Part of the report fingerprint. Increase it when batching, coverage or reuse
 * rules change, so that reports written under the old rules are not reused.
 */
export const SCOPE_VERSION = 3;

/** Fingerprint of everything that must match before a report is reused. */
export function contractOf(settings: unknown[], version = SCOPE_VERSION): string {
  return createHash("sha256").update(JSON.stringify([version, ...settings])).digest("hex");
}

/** Generated dependency lock files, by exact name except for "*.lock". */
export function isLockFile(path: string): boolean {
  return /\.lock$|(^|\/)(package-lock\.json|npm-shrinkwrap\.json|packages\.lock\.json|pnpm-lock\.yaml|bun\.lockb|gradle\.lockfile|go\.sum)$/i
    .test(path);
}

const hasAddedLine = (section: DiffSection) => parseDiff(section.text).addedLines > 0;

export interface BatchPlan {
  batches: DiffSection[][];
  /** Lock files of an oversized diff. */
  omitted: string[];
  /** Single files exceeding the per-session limit, too large to review. */
  oversized: string[];
}

/**
 * Group sections into batches. Throws DiffTooLargeError when they cannot fit.
 * An incremental review may end up with no batch: the rest of the pull request
 * is already covered, so skipping a lock file is not an empty review.
 * Single files exceeding the per-session limit are collected in `oversized`
 * and omitted from review, listed in the report and the published review.
 */
export function planBatches(sections: DiffSection[], incremental = false): BatchPlan {
  const size = (list: DiffSection[]) => list.reduce((sum, s) => sum + s.text.length, 0);
  if (sections.length === 0) return { batches: [], omitted: [], oversized: [] };
  if (size(sections) <= MAX_SESSION_DIFF_CHARS) return { batches: [sections], omitted: [], oversized: [] };
  const omitted = sections.filter((s) => isLockFile(s.path)).map((s) => s.path);
  const oversized = sections
    .filter((s) => !isLockFile(s.path) && s.text.length > MAX_SESSION_DIFF_CHARS)
    .map((s) => s.path);
  const rest = sections.filter((s) => !isLockFile(s.path) && s.text.length <= MAX_SESSION_DIFF_CHARS);
  if (!rest.some(hasAddedLine)) {
    if (incremental) return { batches: [], omitted, oversized };
    if (oversized.length > 0 && omitted.length === 0) {
      // Only oversized files: nothing reviewable remains.
      return { batches: [], omitted, oversized };
    }
    throw new DiffTooLargeError("Diff too large: only lock files, nothing to review");
  }
  // First fit, largest first: 150K x3 + 250K x3 fits in three batches.
  const order = new Map(rest.map((section, index) => [section, index]));
  const batches: DiffSection[][] = [];
  for (const section of [...rest].sort((a, b) => b.text.length - a.text.length || order.get(a)! - order.get(b)!)) {
    const batch = batches.find((b) => size(b) + section.text.length <= MAX_SESSION_DIFF_CHARS);
    if (batch) batch.push(section);
    else batches.push([section]);
  }
  if (batches.length > MAX_DIFF_BATCHES) {
    throw new DiffTooLargeError(
      `Diff too large: ${batches.length} sessions needed, at most ${MAX_DIFF_BATCHES} allowed`,
    );
  }
  // Back to the order of the diff, inside and between batches.
  for (const batch of batches) batch.sort((a, b) => order.get(a)! - order.get(b)!);
  batches.sort((a, b) => order.get(a[0]!)! - order.get(b[0]!)!);
  return { batches, omitted, oversized };
}

export type IncrementalPlan =
  | { mode: "full"; reason: string }
  | {
      mode: "incremental";
      pending: DiffSection[];
      reused: string[];
      /** Changed files left unread because none of the pending lines is an added one. */
      unanchored: string[];
      /** Files that only the base branch changed since the earlier review. */
      baseOnly: string[];
      /** Earlier candidates at their new line, the ones to keep first. */
      carried: Finding[];
      /** How many of them were confirmed findings or compatibility risks. */
      retained: number;
    };

export interface IncrementalInput {
  repo: string;
  base: string;
  head: string;
  /** Fingerprint of models, prompts and repository settings of this review. */
  contract: string;
  previous: ReviewReport;
  sections: DiffSection[];
  anchors: Set<string>;
  pathspecs: string[];
}

const full = (reason: string): IncrementalPlan => ({ mode: "full", reason });

/** Compare the pull request with an earlier report. Any failure means a full review. */
export async function planIncremental(input: IncrementalInput): Promise<IncrementalPlan> {
  try {
    return await compare(input);
  } catch {
    return full("invalid_report");
  }
}

async function compare(input: IncrementalInput): Promise<IncrementalPlan> {
  const { repo, base, head, previous, sections, anchors, pathspecs } = input;
  if (previous.status !== "ok") return full("previous_failed");
  if (previous.coverage?.contract !== input.contract) return full("settings_changed");
  // Let the second model read what it was due to read.
  if (previous.review.routing.secondPassSkipped) return full("second_pass_skipped");

  const verdicts = new Map(previous.verification.verdicts.map((v) => [`${v.file}:${v.line}`, v.verdict]));
  // Findings first, then candidates the cap left without a verdict.
  const rank = (f: Finding) => {
    const verdict = verdicts.get(`${f.file}:${f.line}`);
    if (verdict === "confirm" || verdict === "compatibility") return 0;
    return verdict === undefined ? 1 : verdict === "unverified" ? 2 : 3;
  };
  // The verifier's severity of a confirmed finding replaces the reviewer's.
  const verified = new Map(previous.findings.map((f) => [`${f.file}:${f.line}`, f.severity]));
  const prior: Finding[] = [];
  for (const { file, line, problem, example, suggestion, fix_code, severity } of previous.review.candidates) {
    const kept = verified.get(`${file}:${line}`) ?? severity;
    const parsed = parseFinding({
      file, line, problem, example, suggestion,
      ...(fix_code !== undefined ? { fix_code } : {}),
      ...(kept !== undefined ? { severity: kept } : {}),
    });
    if (!parsed.ok) return full("invalid_report");
    prior.push(parsed.value);
  }
  prior.sort((a, b) => rank(a) - rank(b));

  let changed: Set<string>;
  let changedBase: Set<string>;
  let before: Set<string>;
  let seen: Map<string, string>;
  let survivors: Map<string, string>;
  try {
    changed = await changedPaths(repo, previous.head, head, pathspecs);
    changedBase = await changedPaths(repo, previous.base, base, pathspecs);
    before = await changedPaths(repo, previous.base, previous.head, pathspecs);
    const { text } = await diffRevisions(repo, previous.base, previous.head, Infinity, pathspecs);
    seen = new Map(splitDiff(text).map((s) => [s.path, hunks(s)]));
    survivors = await survivingLines(repo, previous.head, head, prior.map((f) => `${f.file}:${f.line}`));
  } catch {
    return full("previous_revision_unavailable");
  }
  // A file the pull request no longer changes has left the diff, so no session
  // would see that, although it may break the files that relied on it. A file
  // that only the base branch changed was never part of the diff.
  const touched = await changedPaths(repo, base, head, pathspecs);
  if ([...changed].some((path) => !touched.has(path) && before.has(path))) return full("change_reverted");

  // Same content on both sides, and the same hunks shown to the models: the
  // second condition covers renames, whose diff also depends on other files.
  const covered = new Set(previous.coverage.files);
  const reusable = (s: DiffSection) =>
    s.path !== "" && covered.has(s.path) && !changed.has(s.path) && !changedBase.has(s.path) &&
    seen.get(s.path) === hunks(s);
  let pending = sections.filter((s) => !reusable(s));
  let unanchored: string[] = [];
  if (!pending.some(hasAddedLine)) {
    // Deletions and binary files alone cannot carry a finding. Read everything
    // again only when they touch a file with an earlier candidate.
    if (prior.some((f) => changed.has(f.file))) return full("finding_affected");
    unanchored = [...new Set([
      ...pending.map((s) => s.path).filter(Boolean),
      ...[...changed].filter((path) => touched.has(path)),
    ])];
    pending = [];
  }
  const kept = prior.flatMap((finding) => {
    const anchor = survivors.get(`${finding.file}:${finding.line}`);
    if (!anchor || !anchors.has(anchor)) return [];
    const line = Number(anchor.slice(anchor.lastIndexOf(":") + 1));
    return [{ finding: { ...finding, line }, retained: rank(finding) === 0 }];
  });
  if (kept.length > MAX_CARRIED) return full("too_many_candidates");
  return {
    mode: "incremental",
    pending,
    reused: sections.filter(reusable).map((s) => s.path),
    unanchored,
    baseOnly: [...changed].filter((path) => !touched.has(path)),
    carried: kept.map((k) => k.finding),
    retained: kept.filter((k) => k.retained).length,
  };
}

/** Section text without the "index" row, whose abbreviated hashes vary in length. */
function hunks(section: DiffSection): string {
  return section.text.replace(/\nindex [0-9a-f]+\.\.[0-9a-f]+[^\n]*/, "");
}
