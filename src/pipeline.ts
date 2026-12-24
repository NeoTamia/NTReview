// Verify candidates individually and retain decisions even when a later session fails.
// Publishable findings and compatibility risks require the whole batch to succeed.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { QuotaExceededError } from "./metering.ts";
import { VibeAcpProvider } from "./acp.ts";
import { changedFlagContext, relatedTestExcerpts } from "./evidence.ts";
import { diffRevisions, parseDiff, readSnapshot, resolveRevision } from "./git.ts";
import { isAddedLine, parseFinding, parseVerdict, type Finding, type Verdict } from "./findings.ts";
import { buildReviewPrompt, buildVerifyPrompt, excerptAround, loadSkill } from "./prompt.ts";
import {
  DEFAULT_REVIEW_MODEL,
  DEFAULT_VERIFY_MODEL,
  isTransportFailure,
  SECOND_REVIEW_MODEL,
  type ProviderSessionRequest,
  type ReviewProvider,
  type SessionMode,
} from "./provider.ts";
import { isTestFile, type TraceEntry } from "./snapshot.ts";
import {
  compileIgnore,
  ignorePathspecs,
  loadRepoConfig,
  RepoConfigError,
  type RepoConfig,
} from "./repo-config.ts";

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
  /** Aborts every running and future session (administrative cancellation). */
  signal?: AbortSignal;
  /**
   * Consulted right before every DeepSeek pass, including an explicitly
   * selected primary pass. Returns null to allow it, or a compact reason code
   * to skip it (Vibe plan guard). GLM verification is never gated here.
   */
  secondPassGate?: (reason: "manual" | "complex") => Promise<string | null> | string | null;
  /**
   * Repository configuration: read .ntreview.yml from this trusted revision
   * (the base side) unless false. Defaults to the resolved base revision.
   * Never read from the head.
   */
  repoConfig?: false | { revision?: string; allowedModels?: readonly string[] };
  /** Backoff timer between two attempts of a session (tests). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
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
  snapshot: {
    files: number;
    bytes: number;
    skipped: { path: string; reason: string }[];
    /** Files left out by the repository ignore list (never sent to a model). */
    ignored?: number;
  };
  review: {
    routing: {
      deep: boolean;
      changedLines: number;
      secondPass: "manual" | "complex" | null;
      /** Size from which an automatic DeepSeek pass runs. */
      threshold?: number;
      /** Reason code when a second pass was requested or due but skipped. */
      secondPassSkipped?: string;
    };
    tests: { file: string; line: number; name: string }[];
    passes: { model: string; inspections: number; submissions: number }[];
    candidates: Finding[];
    invalid: { error: string }[];
    inspections: TraceEntry[];
    droppedByCap: number;
    /** Sessions restarted after a lost provider connection. */
    sessionRetries?: number;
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
  /** Repository configuration applied to this review (.ntreview.yml from the base side). */
  repoConfig?: {
    status: "absent" | "loaded" | "disabled" | "invalid";
    revision?: string;
    models?: { review?: string; verify?: string };
    skills?: string[];
    rules?: number;
    ignore?: number;
    deepseekThreshold?: number;
    maxFindings?: number;
  };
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

export const COMPLEX_CHANGE_LINES = 300;

/** Waits before the second and third attempt of a session. */
export const SESSION_RETRY_DELAYS_MS = [2_000, 10_000];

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
  let model = options.model ?? DEFAULT_REVIEW_MODEL;
  let verifyModel = options.verifyModel ?? DEFAULT_VERIFY_MODEL;
  let maxFindings = options.maxFindings ?? 5;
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
  const sleep = options.sleep ?? ((ms, signal) => wait(ms, undefined, { signal }));
  const seen = new Set<string>();
  const byModel: Record<string, number> = Object.create(null);
  let total = 0;
  let cached = 0;
  let incomplete = false;
  async function runAttempt(req: ProviderSessionRequest) {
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
  /**
   * Run one session, restarting it when the provider connection breaks. Every
   * attempt checks the quota, gets its own time budget and starts in an empty
   * directory, so submissions of a broken attempt are never read twice.
   */
  async function runSession(
    req: Omit<ProviderSessionRequest, "workDir" | "signal">,
    timeoutMs: number,
    snapshotJson: string,
  ) {
    for (let attempt = 0; ; attempt++) {
      options.signal?.throwIfAborted();
      options.checkQuota?.();
      const workDir = await mkdtemp(join(work, `${req.mode}-`));
      await writeFile(join(workDir, "snapshot.json"), snapshotJson, { mode: 0o600 });
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      try {
        return await runAttempt({ ...req, workDir, signal });
      } catch (error) {
        if (!isTransportFailure(error)) throw error;
        // Cancelling or timing out kills the child, which also closes the connection.
        options.signal?.throwIfAborted();
        if (timeout.aborted) throw new Error(`session timeout after ${timeoutMs} ms`);
        const delay = SESSION_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) throw error;
        report.review.sessionRetries = (report.review.sessionRetries ?? 0) + 1;
        // An abort ends the wait early; the next turn of the loop reports it.
        await sleep(delay, options.signal).catch(() => {});
      }
    }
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

    // --- Repository configuration from the trusted base side -----------------
    let repoConfig: RepoConfig | undefined;
    if (options.repoConfig === false) {
      report.repoConfig = { status: "disabled" };
    } else {
      let revision: string;
      try {
        revision = options.repoConfig?.revision
          ? await resolveRevision(options.repo, options.repoConfig.revision)
          : baseSha;
      } catch (error) {
        return fail(report, `Cannot resolve configuration revision: ${message(error)}`);
      }
      try {
        const loaded = await loadRepoConfig(options.repo, revision, {
          allowedModels: options.repoConfig?.allowedModels,
          maxFindings,
        });
        if (loaded.status === "loaded") repoConfig = loaded.config;
        report.repoConfig = { status: loaded.status, revision };
      } catch (error) {
        report.repoConfig = { status: "invalid", revision };
        if (error instanceof RepoConfigError) return fail(report, error.message);
        return fail(report, `Cannot read repository configuration: ${message(error)}`);
      }
    }
    if (repoConfig) {
      // Explicit operator choices (CLI flags, NTREVIEW_MODEL) win over the file.
      if (options.model === undefined && repoConfig.models.review) model = repoConfig.models.review;
      if (options.verifyModel === undefined && repoConfig.models.verify) verifyModel = repoConfig.models.verify;
      if (repoConfig.maxFindings !== undefined) maxFindings = Math.min(maxFindings, repoConfig.maxFindings);
      report.model = model;
      report.verifyModel = verifyModel;
      report.repoConfig = {
        ...report.repoConfig!,
        models: repoConfig.models,
        skills: repoConfig.skills,
        rules: repoConfig.rules.length,
        ignore: repoConfig.ignore.length,
        ...(repoConfig.deepseekThreshold !== undefined ? { deepseekThreshold: repoConfig.deepseekThreshold } : {}),
        ...(repoConfig.maxFindings !== undefined ? { maxFindings } : {}),
      };
    }
    const threshold = repoConfig?.deepseekThreshold ?? COMPLEX_CHANGE_LINES;
    const ignored = compileIgnore(repoConfig?.ignore ?? []);

    const diff = await diffRevisions(
      options.repo,
      baseSha,
      headSha,
      undefined,
      ignorePathspecs(repoConfig?.ignore ?? []),
    );
    const parsed = parseDiff(diff.text);
    // Defense in depth: Git and the local matcher must agree on exclusions.
    if ([...parsed.files, ...parsed.changes.keys()].some(ignored)) {
      return fail(report, "Ignored path present in the diff; review refused");
    }
    report.diff = {
      files: parsed.files,
      addedLines: parsed.addedLines,
      truncated: diff.truncated,
      chars: diff.text.length,
    };
    if (diff.truncated) return fail(report, "Diff exceeds the review size limit");
    const routing = report.review.routing;
    routing.changedLines = reviewSize(parsed.changes);
    routing.threshold = threshold;
    if (parsed.files.length === 0) return report; // empty diff or only deleted files

    const snapshot = await readSnapshot(options.repo, headSha, {
      prioritize: parsed.files,
      ...(repoConfig?.ignore.length ? { exclude: ignored } : {}),
    });
    report.snapshot = {
      files: snapshot.files.size,
      bytes: snapshot.bytes,
      skipped: snapshot.skipped,
      ...(snapshot.ignored ? { ignored: snapshot.ignored } : {}),
    };
    const tests = relatedTestExcerpts(snapshot.files, diff.text, parsed.files);
    report.review.tests = tests.map(({ file, line, name }) => ({ file, line, name }));
    const flagContext = changedFlagContext(snapshot.files, diff.text);
    const skill = options.skill ?? loadSkill();
    const extraSkills = (repoConfig?.skills ?? []).map((name) => loadSkill(name));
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
      extraSkills,
      rules: repoConfig?.rules,
    });
    const seen = new Set<string>();
    const models = model === SECOND_REVIEW_MODEL ? [model] : [model, SECOND_REVIEW_MODEL];
    for (const [index, reviewer] of models.entries()) {
      if (
        index === 1 &&
        !routing.deep &&
        (routing.changedLines < threshold || report.review.candidates.length)
      )
        break;
      if (reviewer === SECOND_REVIEW_MODEL) {
        const reason = index === 0 || routing.deep ? "manual" : "complex";
        const blocked = await options.secondPassGate?.(reason);
        if (blocked) {
          routing.secondPassSkipped = blocked;
          if (index === 0) return fail(report, `DeepSeek pass disabled (${blocked})`);
          break;
        }
        if (index === 1) routing.secondPass = reason;
      }
      let session;
      try {
        session = await runSession(
          { mode: "review", model: reviewer, prompt: reviewPrompt },
          options.reviewTimeoutMs ?? 360_000,
          snapshotJson,
        );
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
    for (const finding of capped) {
      const verifyPrompt = buildVerifyPrompt({
        finding,
        flagContext,
        diff: diff.text,
        excerpt: excerptAround(snapshot.files, finding.file, finding.line),
        tests,
        head: headSha,
        rules: repoConfig?.rules,
      });
      let verifySession;
      try {
        verifySession = await runSession(
          { mode: "verify", model: verifyModel, prompt: verifyPrompt, finding },
          options.verifyTimeoutMs ?? 240_000,
          snapshotJson,
        );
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
      const value: Verdict = verdict.value.verdict === "confirm" && verdict.value.evidence !== "direct"
        ? {
            ...verdict.value,
            verdict: "unverified",
            reason: `Confirmation withheld: central premise not directly verified. ${verdict.value.reason}`,
          }
        : verdict.value;
      report.verification.verdicts.push(value);
      report.verification.attempted++;
      if (value.verdict === "confirm") {
        report.verification.confirmed++;
        findings.push({ ...finding, verification: value.reason });
      } else if (value.verdict === "compatibility") {
        risks.push({ ...finding, verification: value.reason });
      } else if (value.verdict === "reject") {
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
