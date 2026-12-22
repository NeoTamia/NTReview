// Verify candidates individually and retain decisions even when a later session fails.
// Publishable findings and compatibility risks require the whole batch to succeed.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QuotaExceededError } from "./metering.ts";
import { VibeAcpProvider } from "./acp.ts";
import { changedFlagContext, relatedTestExcerpts } from "./evidence.ts";
import { diffRevisions, parseDiff, readSnapshot, resolveRevision } from "./git.ts";
import { isAddedLine, parseFinding, parseVerdict, type Finding, type Verdict } from "./findings.ts";
import { buildReviewPrompt, buildVerifyPrompt, excerptAround, loadSkill } from "./prompt.ts";
import {
  DEFAULT_REVIEW_MODEL,
  DEFAULT_VERIFY_MODEL,
  SECOND_REVIEW_MODEL,
  type ProviderSessionRequest,
  type ReviewProvider,
  type SessionMode,
} from "./provider.ts";
import { isTestFile, type TraceEntry } from "./snapshot.ts";

export interface RunReviewOptions {
  repo: string;
  base: string;
  head: string;
  goal?: string;
  deep?: boolean;
  model?: string;
  verifyModel?: string;
  reviewTimeoutMs?: number;
  verifyTimeoutMs?: number;
  maxFindings?: number;
  /** Provider factory, injectable for tests. Defaults to Vibe ACP. */
  providerFactory?: (mode: SessionMode, model: string) => ReviewProvider;
  /** Skill text override (tests). Defaults to skills/review/SKILL.md. */
  skill?: string;
  /**
   * Called with each ACP session's ID and measured token usage after the
   * session completes. Used for quota accounting. Sessions that fail after
   * consuming tokens still report usage (the tokens were spent).
   */
  onUsage?: (sessionId: string, usage: import("./usage.ts").SessionUsage, model: string, mode: SessionMode) => void;
  /**
   * Called BEFORE each provider session (review passes and verification).
   * Throw to abort the review — e.g. QuotaExceededError when a budget is
   * exhausted. The error propagates to the caller unmodified.
   */
  checkQuota?: () => void;
  onBudget?: ProviderSessionRequest["onBudget"];
  onMissingUsage?: (sessionId: string, model: string, mode: SessionMode) => void;
}

export interface ReviewedFinding extends Finding {
  verification: string;
}

export type ConfirmedFinding = ReviewedFinding;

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
    routing: { deep: boolean; changedLines: number; secondPass: "manual" | "complex" | null };
    tests: { file: string; line: number; name: string }[];
    passes: { model: string; inspections: number; submissions: number }[];
    candidates: Finding[];
    invalid: { error: string }[];
    inspections: TraceEntry[];
    droppedByCap: number;
  };
  compatibilityRisks: ReviewedFinding[];
  verification: {
    verdicts: Verdict[];
    attempted: number;
    confirmed: number;
    rejected: number;
    errors: string[];
  };
  findings: ConfirmedFinding[];
  /**
   * Measured token usage aggregated from all ACP sessions in this review.
   * Absent in older reports or when no session reported usage (explicitly
   * unknown, not zero). Tokens are outside cache (totalTokens - cachedReadTokens
   * per session).
   */
  tokens?: {
    total: number;
    cached?: number;
    byModel: Record<string, number>;
  } | null;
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

const COMPLEX_CHANGE_LINES = 300;

// Count churn outside common test, documentation and dependency lock files.
function reviewSize(changes: Map<string, number>): number {
  let lines = 0;
  for (const [file, count] of changes) {
    if (
      isTestFile(file) ||
      /(^|\/)docs?\/|\.(mdx?|rst|lock)$|(^|\/)(package-lock\.json|pnpm-lock\.yaml|bun\.lockb)$/i.test(
        file,
      )
    )
      continue;
    lines += count;
  }
  return lines;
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
    review: {
      routing: { deep: options.deep ?? false, changedLines: 0, secondPass: null },
      tests: [],
      passes: [],
      candidates: [],
      invalid: [],
      inspections: [],
      droppedByCap: 0,
    },
    compatibilityRisks: [],
    verification: { verdicts: [], attempted: 0, confirmed: 0, rejected: 0, errors: [] },
    findings: [],
  };
  const seen = new Set<string>();
  const byModel: Record<string, number> = Object.create(null);
  let total = 0;
  let cached = 0;
  let incomplete = false;
  async function runSession(req: ProviderSessionRequest) {
    options.checkQuota?.();
    const { model, mode } = req;
    let accounted = false;
    const onUsage: NonNullable<ProviderSessionRequest["onUsage"]> = (id, usage) => {
      accounted = true;
      if (seen.has(id)) return;
      seen.add(id);
      options.onUsage?.(id, usage, model, mode);
      total += usage.outsideCacheTokens;
      cached += usage.cachedReadTokens;
      byModel[model] = (byModel[model] ?? 0) + usage.outsideCacheTokens;
      if (!incomplete) report.tokens = { total, cached, byModel };
    };
    const onMissingUsage = (id: string) => {
      if (accounted) return;
      accounted = true;
      incomplete = true;
      report.tokens = null;
      options.onMissingUsage?.(id, model, mode);
    };
    let result;
    try {
      result = await factory(mode, model).runSession({ ...req, onUsage, onMissingUsage, onBudget: options.onBudget });
    } catch (error) {
      if (!accounted) report.tokens = null;
      throw error;
    }
    if (!accounted && result.usage && result.sessionId) onUsage(result.sessionId, result.usage);
    if (!accounted) onMissingUsage(result.sessionId ?? crypto.randomUUID());
    return result;
  }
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
    const routing = report.review.routing;
    routing.changedLines = reviewSize(parsed.changes);
    if (parsed.files.length === 0) return report; // empty diff or only deleted files

    const snapshot = await readSnapshot(options.repo, headSha, { prioritize: parsed.files });
    report.snapshot = {
      files: snapshot.files.size,
      bytes: snapshot.bytes,
      skipped: snapshot.skipped,
    };
    const tests = relatedTestExcerpts(snapshot.files, diff.text, parsed.files);
    report.review.tests = tests.map(({ file, line, name }) => ({ file, line, name }));
    const flagContext = changedFlagContext(snapshot.files, diff.text);
    const skill = options.skill ?? loadSkill();
    const snapshotJson = JSON.stringify({
      files: Object.fromEntries(snapshot.files),
      changed: parsed.files,
    });

    const reviewPrompt = buildReviewPrompt({
      skill,
      flagContext,
      diff: diff.text,
      diffTruncated: diff.truncated,
      tests,
      goal: options.goal,
      base: baseSha,
      head: headSha,
      maxFindings,
    });
    const seen = new Set<string>();
    const models = model === SECOND_REVIEW_MODEL ? [model] : [model, SECOND_REVIEW_MODEL];
    for (const [index, reviewer] of models.entries()) {
      if (index === 1) {
        if (
          !routing.deep &&
          (routing.changedLines < COMPLEX_CHANGE_LINES || report.review.candidates.length)
        )
          break;
        routing.secondPass = routing.deep ? "manual" : "complex";
      }
      const workDir = join(work, index === 0 ? "review" : "review-second");
      await mkdir(workDir);
      await writeFile(join(workDir, "snapshot.json"), snapshotJson, { mode: 0o600 });
      let session;
      try {
        session = await runSession({
          mode: "review",
          model: reviewer,
          prompt: reviewPrompt,
          workDir,
          signal: AbortSignal.timeout(options.reviewTimeoutMs ?? 360_000),
        });
      } catch (error) {
        // Quota errors propagate to the caller unmodified.
        if (error instanceof QuotaExceededError) throw error;
        return fail(report, `Review session failed (${reviewer}): ${message(error)}`);
      }
      report.review.passes.push({
        model: reviewer,
        inspections: session.trace.length,
        submissions: session.submissions.length,
      });
      report.review.inspections.push(...session.trace);
      if (!session.submissions.length) continue;
      const candidates = report.review.candidates;
      let valid = false;
      for (const raw of session.submissions) {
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
        valid = true;
        const key = `${finding.file}:${finding.line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        candidates.push(finding);
      }
      if (!valid) return fail(report, "No valid finding submitted");
    }
    const candidates = report.review.candidates;
    const capped = candidates.slice(0, maxFindings);
    report.review.droppedByCap = candidates.length - capped.length;

    // --- Independent verification, one separate session per candidate --------
    const findings: ReviewedFinding[] = [];
    const risks: ReviewedFinding[] = [];
    for (const [index, finding] of capped.entries()) {
      const verifyDir = join(work, `verify-${index}`);
      await mkdir(verifyDir);
      await writeFile(join(verifyDir, "snapshot.json"), snapshotJson, { mode: 0o600 });
      const verifyPrompt = buildVerifyPrompt({
        finding,
        flagContext,
        diff: diff.text,
        excerpt: excerptAround(snapshot.files, finding.file, finding.line),
        tests,
        head: headSha,
      });
      let verifySession;
      try {
        verifySession = await runSession({
          mode: "verify",
          model: verifyModel,
          prompt: verifyPrompt,
          workDir: verifyDir,
          signal: AbortSignal.timeout(options.verifyTimeoutMs ?? 240_000),
          finding,
        });
      } catch (error) {
        // Quota errors propagate to the caller unmodified.
        if (error instanceof QuotaExceededError) throw error;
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
      report.verification.verdicts.push(verdict.value);
      report.verification.attempted++;
      if (verdict.value.verdict === "confirm") {
        report.verification.confirmed++;
        findings.push({ ...finding, verification: verdict.value.reason });
      } else if (verdict.value.verdict === "compatibility") {
        risks.push({ ...finding, verification: verdict.value.reason });
      } else {
        report.verification.rejected++;
      }
    }
    report.compatibilityRisks = risks;
    report.findings = findings;
    return report;
  } catch (error) {
    // Quota errors propagate to the caller unmodified — the worker needs to
    // distinguish them from review failures to park until the daily reset.
    if (error instanceof QuotaExceededError) throw error;
    return fail(report, message(error));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
