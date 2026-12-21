// Review pipeline: resolve revisions, build the read-only snapshot and diff,
// run one review session, validate every submission (schema + added-line
// location), then verify each candidate in a SEPARATE session with the verify
// model. Only confirmed findings are retained. Any session or verification
// failure produces status "error" with no findings — an error is never
// reported as an empty review.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VibeAcpProvider } from "./acp.ts";
import { relatedTestExcerpts } from "./evidence.ts";
import { diffRevisions, parseDiff, readSnapshot, resolveRevision } from "./git.ts";
import { isAddedLine, parseFinding, parseVerdict, type Finding } from "./findings.ts";
import { buildReviewPrompt, buildVerifyPrompt, excerptAround, loadSkill } from "./prompt.ts";
import {
  DEFAULT_REVIEW_MODEL,
  DEFAULT_VERIFY_MODEL,
  type ReviewProvider,
  type SessionMode,
} from "./provider.ts";
import type { TraceEntry } from "./snapshot.ts";

export interface RunReviewOptions {
  repo: string;
  base: string;
  head: string;
  goal?: string;
  model?: string;
  verifyModel?: string;
  reviewTimeoutMs?: number;
  verifyTimeoutMs?: number;
  maxFindings?: number;
  /** Provider factory, injectable for tests. Defaults to Vibe ACP. */
  providerFactory?: (mode: SessionMode, model: string) => ReviewProvider;
  /** Skill text override (tests). Defaults to skills/review/SKILL.md. */
  skill?: string;
}

export interface ConfirmedFinding extends Finding {
  verification: string;
}

export interface ReviewReport {
  status: "ok" | "error";
  repo: string;
  base: string;
  head: string;
  model: string;
  verifyModel: string;
  diff: { files: string[]; addedLines: number; truncated: boolean; chars: number };
  snapshot: { files: number; bytes: number; skipped: { path: string; reason: string }[] };
  review: {
    candidates: Finding[];
    invalid: { error: string }[];
    inspections: TraceEntry[];
    droppedByCap: number;
  };
  verification: { attempted: number; confirmed: number; rejected: number; errors: string[] };
  findings: ConfirmedFinding[];
  error?: string;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fail(report: ReviewReport, error: string): ReviewReport {
  report.status = "error";
  report.error = error;
  report.findings = [];
  return report;
}

export async function runReview(options: RunReviewOptions): Promise<ReviewReport> {
  const model = options.model ?? DEFAULT_REVIEW_MODEL;
  const verifyModel = options.verifyModel ?? DEFAULT_VERIFY_MODEL;
  const maxFindings = options.maxFindings ?? 5;
  const factory = options.providerFactory ?? (() => new VibeAcpProvider());
  const report: ReviewReport = {
    status: "ok",
    repo: options.repo,
    base: "",
    head: "",
    model,
    verifyModel,
    diff: { files: [], addedLines: 0, truncated: false, chars: 0 },
    snapshot: { files: 0, bytes: 0, skipped: [] },
    review: { candidates: [], invalid: [], inspections: [], droppedByCap: 0 },
    verification: { attempted: 0, confirmed: 0, rejected: 0, errors: [] },
    findings: [],
  };
  const work = await mkdtemp(join(tmpdir(), "ntreview-"));
  try {
    let baseSha: string;
    let headSha: string;
    try {
      baseSha = await resolveRevision(options.repo, options.base);
      headSha = await resolveRevision(options.repo, options.head);
    } catch (error) {
      return fail(report, `Cannot resolve revisions: ${message(error)}`);
    }
    report.base = baseSha;
    report.head = headSha;

    const diff = await diffRevisions(options.repo, baseSha, headSha);
    const parsed = parseDiff(diff.text);
    report.diff = {
      files: parsed.files,
      addedLines: parsed.addedLines,
      truncated: diff.truncated,
      chars: diff.text.length,
    };
    if (diff.truncated) return fail(report, "Diff exceeds the review size limit");
    if (parsed.files.length === 0) return report; // empty diff: nothing to review

    const snapshot = await readSnapshot(options.repo, headSha, { prioritize: parsed.files });
    report.snapshot = {
      files: snapshot.files.size,
      bytes: snapshot.bytes,
      skipped: snapshot.skipped,
    };
    const tests = relatedTestExcerpts(snapshot.files, diff.text, parsed.files);
    const skill = options.skill ?? loadSkill();
    const snapshotJson = JSON.stringify({
      files: Object.fromEntries(snapshot.files),
      changed: parsed.files,
    });

    // --- Review session -----------------------------------------------------
    const reviewDir = join(work, "review");
    await mkdir(reviewDir);
    await writeFile(join(reviewDir, "snapshot.json"), snapshotJson, { mode: 0o600 });
    const reviewPrompt = buildReviewPrompt({
      skill,
      diff: diff.text,
      diffTruncated: diff.truncated,
      tests,
      goal: options.goal,
      base: baseSha,
      head: headSha,
      maxFindings,
    });
    let reviewSession;
    try {
      reviewSession = await factory("review", model).runSession({
        mode: "review",
        model,
        prompt: reviewPrompt,
        workDir: reviewDir,
        signal: AbortSignal.timeout(options.reviewTimeoutMs ?? 360_000),
      });
    } catch (error) {
      return fail(report, `Review session failed: ${message(error)}`);
    }
    report.review.inspections = reviewSession.trace;

    const candidates: Finding[] = [];
    const seen = new Set<string>();
    for (const raw of reviewSession.submissions) {
      const parsedFinding = parseFinding(raw);
      if (!parsedFinding.ok) {
        report.review.invalid.push({ error: parsedFinding.error });
        continue;
      }
      const finding = parsedFinding.value;
      if (!isAddedLine(parsed.anchors, finding.file, finding.line)) {
        report.review.invalid.push({
          error: `Not an added line of the diff: ${finding.file}:${finding.line}`,
        });
        continue;
      }
      const key = `${finding.file}:${finding.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(finding);
    }
    report.review.candidates = candidates;
    if (candidates.length === 0) {
      return report.review.invalid.length ? fail(report, "No valid finding submitted") : report;
    }
    const capped = candidates.slice(0, maxFindings);
    report.review.droppedByCap = candidates.length - capped.length;

    // --- Independent verification, one separate session per candidate --------
    const findings: ConfirmedFinding[] = [];
    for (const [index, finding] of capped.entries()) {
      const verifyDir = join(work, `verify-${index}`);
      await mkdir(verifyDir);
      await writeFile(join(verifyDir, "snapshot.json"), snapshotJson, { mode: 0o600 });
      const verifyPrompt = buildVerifyPrompt({
        finding,
        diff: diff.text,
        excerpt: excerptAround(snapshot.files, finding.file, finding.line),
        tests,
        head: headSha,
      });
      let verifySession;
      try {
        verifySession = await factory("verify", verifyModel).runSession({
          mode: "verify",
          model: verifyModel,
          prompt: verifyPrompt,
          workDir: verifyDir,
          signal: AbortSignal.timeout(options.verifyTimeoutMs ?? 240_000),
          finding,
        });
      } catch (error) {
        report.verification.errors.push(`${finding.file}:${finding.line}: ${message(error)}`);
        return fail(
          report,
          `Verification session failed for ${finding.file}:${finding.line}: ${message(error)}. No finding retained.`,
        );
      }
      const verdictRaw =
        verifySession.submissions.length === 1 ? verifySession.submissions[0] : undefined;
      const verdict = parseVerdict(verdictRaw);
      if (
        !verdict.ok ||
        verdict.value.file !== finding.file ||
        verdict.value.line !== finding.line
      ) {
        const reason = verdict.ok
          ? `verdict targets ${verdict.value.file}:${verdict.value.line}`
          : verdict.error;
        report.verification.errors.push(
          `${finding.file}:${finding.line}: invalid verdict (${reason})`,
        );
        return fail(
          report,
          `Verification returned an invalid verdict for ${finding.file}:${finding.line}. No finding retained.`,
        );
      }
      report.verification.attempted++;
      if (verdict.value.verdict === "confirm") {
        report.verification.confirmed++;
        findings.push({ ...finding, verification: verdict.value.reason });
      } else {
        report.verification.rejected++;
      }
    }
    report.findings = findings;
    return report;
  } catch (error) {
    return fail(report, message(error));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
