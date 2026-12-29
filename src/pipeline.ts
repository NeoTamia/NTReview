// Verify candidates individually and retain decisions even when a later session fails.
// Publishable findings and compatibility risks require the whole batch to succeed.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { QuotaExceededError } from "./metering.ts";
import { PlanPausedError } from "./plan.ts";
import { VibeAcpProvider } from "./acp.ts";
import { changedFlagContext, relatedTestExcerpts } from "./evidence.ts";
import {
  DiffTooLargeError,
  diffRevisions,
  isGitFailure,
  parseDiff,
  readSnapshot,
  resolveRevision,
  splitDiff,
  type DiffSection,
} from "./git.ts";
import { isAddedLine, parseFinding, parseVerdict, type Finding, type Verdict } from "./findings.ts";
import { buildReviewPrompt, buildVerifyPrompt, excerptAround, loadSkill, type ReviewLesson } from "./prompt.ts";
import {
  DEFAULT_REVIEW_MODEL,
  DEFAULT_VERIFY_MODEL,
  isTransportFailure,
  SECOND_REVIEW_MODEL,
  type ProviderSessionRequest,
  type ReviewProvider,
  type SessionMode,
} from "./provider.ts";
import { isDocFile, isTestFile, type TraceEntry } from "./snapshot.ts";
import { RUN_LIMITS, type RunnerAccess } from "./sandbox.ts";
import {
  compileIgnore,
  ignorePathspecs,
  loadRepoConfig,
  RepoConfigError,
  type RepoConfig,
} from "./repo-config.ts";
import { contractOf, isLockFile, planBatches, planIncremental } from "./scope.ts";
import { scanDependencies } from "./osv.ts";

export interface RunReviewOptions {
  repo: string;
  base: string;
  head: string;
  goal?: string;
  deep?: boolean;
  model?: string;
  verifyModel?: string;
  reviewTimeoutMs?: number;
  /** Idle timeout for review sessions. Default: REVIEW_IDLE_MS (6 min). */
  reviewIdleMs?: number;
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
   * Throw to abort the review - e.g. QuotaExceededError when a budget is
   * exhausted. The error propagates to the caller unmodified.
   */
  checkQuota?: () => void;
  /**
   * Called once, before the first session, with every session the review is
   * already known to need. Throw to refuse a review that cannot be finished.
   */
  preflight?: (planned: PlannedSession[]) => void;
  /** Called before each session, retries included. Throw PlanPausedError to stop. */
  checkPlan?: () => Promise<void> | void;
  onBudget?: ProviderSessionRequest["onBudget"];
  onMissingUsage?: (sessionId: string, model: string, mode: SessionMode) => void;
  /**
   * The connection of this unmeasured session broke. Called after
   * onMissingUsage threw, so that a replacement session may start.
   */
  onLostSession?: (sessionId: string) => void;
  /**
   * A runner the verifier may run code through (src/sandbox.ts). Used when the
   * repository's .ntreview.yml sets execution: true, or always with `force`
   * (the local CLI). The caller releases the sandbox when the job ends.
   */
  execution?: { access: RunnerAccess; force?: boolean };
  /** Aborts every running and future session (administrative cancellation). */
  signal?: AbortSignal;
  /** Aborted when the whole job has run for too long. Never retried. */
  deadline?: AbortSignal;
  /**
   * Consulted right before every DeepSeek pass, including an explicitly
   * selected primary pass. Returns null to allow it, or a compact reason code
   * to skip it (Vibe plan guard). GLM verification only depends on checkPlan.
   */
  secondPassGate?: (reason: "manual" | "complex") => Promise<string | null> | string | null;
  /**
   * Repository configuration: read .ntreview.yml from this trusted revision
   * (the base side) unless false. Defaults to the resolved base revision.
   * Never read from the head.
   */
  repoConfig?: false | { revision?: string; allowedModels?: readonly string[] };
  /**
   * Successful report of an earlier head of the same pull request. Unchanged
   * files are not sent again when it is compatible (see scope.ts); otherwise
   * the whole diff is reviewed. Ignored for a deep review.
   */
  previousReport?: ReviewReport | null;
  lessons?: ReviewLesson[];
  /** A separate verification of one inline comment. Never a PR review. */
  recheck?: { finding: Finding; reply: string };
  /** Backoff timer between two attempts of a session (tests). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
}

export interface PlannedSession {
  mode: SessionMode;
  /** Length of the diff given to the session. */
  characters: number;
}

export interface ReviewedFinding extends Finding {
  verification: string;
  /** Earlier head whose report already listed it as a finding or a risk. */
  carriedFrom?: string;
}

export type ConfirmedFinding = ReviewedFinding;

export interface ReviewReport {
  status: "ok" | "error";
  repo: string;
  base: string;
  head: string;
  model: string;
  verifyModel: string;
  diff: {
    files: string[];
    addedLines: number;
    truncated: boolean;
    chars: number;
    /** Sessions per pass, when the diff was split into file batches. */
    batches?: number;
    /** Lock files left out of an oversized diff: no model read them. */
    omitted?: string[];
    /** Single files exceeding the per-session character limit, too large to review. */
    oversized?: string[];
    /** Files of batches not started because every verification slot was taken. */
    deferred?: string[];
    /** Changed lines of the whole pull request, as counted for the routing, even when incremental. */
    changedLines?: number;
  };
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
      /**
       * Reason code when a second pass was requested or due but skipped. With
       * secondPass also set, the pass stopped between two file batches.
       */
      secondPassSkipped?: string;
    };
    tests: { file: string; line: number; name: string }[];
    passes: { model: string; inspections: number; submissions: number }[];
    candidates: Finding[];
    /**
     * Submissions set aside. A well-formed finding without an added line to
     * anchor it keeps its file, line and a shortened problem and suggestion
     * (absent from older reports), so a review that only mis-anchors is visible.
     */
    invalid: InvalidSubmission[];
    inspections: TraceEntry[];
    droppedByCap: number;
    /** "file:line" of the candidates the cap left without a verdict. */
    dropped?: string[];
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
    /** Scripts the verifier ran in the sandbox, when execution was on. */
    runs?: number;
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
  /** What a later incremental review may reuse from this report. */
  coverage?: { contract: string; files: string[] };
  /** Present when an earlier report was offered: what was reused, or why nothing was. */
  incremental?: {
    previousHead: string;
    mode: "incremental" | "full";
    reason?: string;
    /** Unchanged files that were not sent to the review models again. */
    reusedFiles: string[];
    /** Earlier candidates, whatever their verdict, queued for verification at this head. */
    carriedFindings: number;
    /** Changed files not sent because they only delete lines or hold binary data. */
    unanchoredFiles?: string[];
    /**
     * Files that only the base branch changed since the earlier review. Reused
     * files were not read again against them. At most 20 names are kept.
     */
    baseChanges?: { count: number; files: string[] };
  };
  /** OSV.dev dependency vulnerability scan results. Absent when no manifest changed. */
  osv?: {
    scanned: { file: string; deps: number; vulnerabilities: number }[];
    error?: string;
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
  /** Stable machine-readable cause, used by the queue instead of the message. */
  errorCode?: ReviewErrorCode;
  /** Class name and code of the error behind `error`, when one was thrown. Never its message. */
  errorCause?: { name: string; code?: string | number };
}

/** A submission set aside by the review; `finding` only when it was well formed. */
export interface InvalidSubmission {
  error: string;
  finding?: { file: string; line: number; problem: string; suggestion?: string };
}

/** Bounds of the texts kept for a set-aside finding. */
const INVALID_PROBLEM = 300;
const INVALID_SUGGESTION = 200;

function clip(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 3).trimEnd() + "...";
}

/**
 * Causes the queue must never retry by itself: a new attempt would start again
 * from the first session and most likely stop at the same point.
 * - diff_too_large: the diff does not fit in the session caps.
 * - session_timeout, review_deadline: a session or the whole job ran out of time.
 * - invalid_submission: a review session submitted only invalid findings, at
 *   least one of them malformed, or its submissions contradicted each other. A
 *   well-formed finding outside the added lines is only recorded as invalid.
 * - missing_submission: a review session ended without any submission.
 * - invalid_verdict: a verification returned no verdict or an invalid one.
 * - model_stopped: the model stopped for another reason than the end of its
 *   turn (refusal, token limit). A cancelled turn stays a transient vibe_acp.
 * - repo_config: the .ntreview.yml of the base branch is invalid or ignored
 *   paths reached the diff.
 * - git: a local Git command failed or a revision cannot be resolved.
 */
export const REVIEW_ERROR_CODES = [
  "diff_too_large",
  "session_timeout",
  "review_deadline",
  "invalid_submission",
  "missing_submission",
  "invalid_verdict",
  "model_stopped",
  "repo_config",
  "git",
] as const;
export type ReviewErrorCode = (typeof REVIEW_ERROR_CODES)[number];

function isReviewErrorCode(value: unknown): value is ReviewErrorCode {
  return REVIEW_ERROR_CODES.some((c) => c === value);
}

class ReviewStoppedError extends Error {
  constructor(readonly code: ReviewErrorCode, message: string) {
    super(message);
    this.name = "ReviewStoppedError";
  }
}

/** Quota and plan stops reach the caller unmodified: the job waits instead of failing. */
function isPause(error: unknown): boolean {
  return error instanceof QuotaExceededError || error instanceof PlanPausedError;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Mark the report as failed. The code comes from `code`, else from the cause
 * (its own known code, or "git" for a failed Git command). Only the class name
 * and the code of the cause are recorded, never its message.
 */
function fail(report: ReviewReport, error: string, cause?: unknown, code?: ReviewErrorCode): ReviewReport {
  const own = (cause as { code?: unknown } | undefined)?.code;
  const known = code ?? (isReviewErrorCode(own) ? own : isGitFailure(cause) ? "git" : undefined);
  if (known) report.errorCode = known;
  if (cause instanceof Error) {
    const name = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(cause.name) ? cause.name : "Error";
    const causeCode = typeof own === "number" && Number.isFinite(own)
      ? own
      : typeof own === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(own) ? own : undefined;
    report.errorCause = { name, ...(causeCode !== undefined ? { code: causeCode } : {}) };
  }
  report.status = "error";
  report.error = error;
  report.findings = [];
  return report;
}

export const COMPLEX_CHANGE_LINES = 300;

export const REVIEW_IDLE_MS = 6 * 60_000;
export const DEFAULT_REVIEW_TIMEOUT_MS = 10 * 60_000;

/** Waits before the second and third attempt of a session. */
export const SESSION_RETRY_DELAYS_MS = [2_000, 10_000];

// Count churn outside common test, documentation and dependency lock files.
function reviewSize(changes: Map<string, number>): number {
  const counted = [...changes].filter(([file]) => !isTestFile(file) && !isLockFile(file));
  const code = counted.filter(([file]) => !isDocFile(file) && !/(^|\/)docs?\//i.test(file));
  // A pull request of documentation only is sized by its documentation.
  return (code.length ? code : counted).reduce((lines, [, count]) => lines + count, 0);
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
  let started = false;
  /** The runner of this review, once .ntreview.yml allows it. */
  let execution: RunnerAccess | undefined;
  async function runAttempt(req: ProviderSessionRequest) {
    const { model, mode } = req;
    let accounted = false;
    let unmeasured: { id: string; error: unknown } | undefined;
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
      try {
        options.onMissingUsage?.(id, model, mode);
      } catch (error) {
        // Thrown below: inside the provider it would hide the session error.
        unmeasured = { id, error };
      }
    };
    let result;
    try {
      result = await factory(mode, model).runSession({ ...req, onUsage, onMissingUsage, onBudget: options.onBudget });
    } catch (error) {
      if (!accounted) report.tokens = null;
      if (unmeasured) {
        if (!isTransportFailure(error)) throw unmeasured.error;
        options.onLostSession?.(unmeasured.id);
      }
      throw error;
    }
    if (!accounted && result.usage && result.sessionId) onUsage(result.sessionId, result.usage);
    if (!accounted) onMissingUsage(result.sessionId ?? crypto.randomUUID());
    if (unmeasured) throw unmeasured.error;
    return result;
  }
  function assertOpen() {
    options.signal?.throwIfAborted();
    if (options.deadline?.aborted) {
      throw new ReviewStoppedError("review_deadline", "review stopped: job time limit reached");
    }
  }
  /**
   * Run one session, restarting it when the provider connection breaks. Every
   * attempt checks the quota and the plan, gets its own time budget and starts
   * in an empty directory, so submissions of a broken attempt are never read
   * twice.
   */
  async function runSession(
    req: Omit<ProviderSessionRequest, "workDir" | "signal">,
    timeoutMs: number,
    snapshotJson: string,
  ) {
    // The run budget is one verification's, across its attempts.
    let runsLeft: number = RUN_LIMITS.perSession;
    for (let attempt = 0; ; attempt++) {
      assertOpen();
      options.checkQuota?.();
      await options.checkPlan?.();
      const workDir = await mkdtemp(join(work, `${req.mode}-`));
      await writeFile(join(workDir, "snapshot.json"), snapshotJson, { mode: 0o600 });
      const executes = req.mode === "verify" && execution !== undefined;
      if (executes) {
        await writeFile(join(workDir, "execution.json"), JSON.stringify({ ...execution, maxRuns: runsLeft }), { mode: 0o600 });
      }
      /** Runs of this attempt, whatever its outcome, counted once it ended. */
      const countRuns = async () => {
        if (!executes) return;
        const text = await readFile(join(workDir, "runs.jsonl"), "utf8").catch(() => "");
        const runs = text.split("\n").filter((line: string) => line.trim()).length;
        report.verification.runs = (report.verification.runs ?? 0) + runs;
        runsLeft = Math.max(0, runsLeft - runs);
      };
      const timeout = AbortSignal.timeout(timeoutMs);
      // An explicit CLI time budget remains a fixed limit. Only default
      // review sessions can earn extra time by making progress.
      const idleMs = options.reviewIdleMs ?? REVIEW_IDLE_MS;
      const idle = new AbortController();
      const timer = req.mode === "review" && options.reviewTimeoutMs === undefined
        ? setTimeout(() => idle.abort(), idleMs)
        : undefined;
      const stops = [options.signal, options.deadline].filter((s) => s !== undefined);
      const signal = AbortSignal.any([...stops, timeout, idle.signal]);
      started = true;
      try {
        const result = await runAttempt({
          ...req, workDir, signal,
          onProgress: timer ? () => timer.refresh() : undefined,
        });
        // The provider may finish reading its result after the abort.
        signal.throwIfAborted();
        await countRuns();
        return result;
      } catch (error) {
        await countRuns();
        // Our own signals first: they kill the child, and the provider may then
        // report anything, a closed connection most of the time.
        assertOpen();
        if (idle.signal.aborted) throw new ReviewStoppedError("session_timeout", `session idle timeout after ${idleMs} ms`);
        if (timeout.aborted) throw new ReviewStoppedError("session_timeout", `session timeout after ${timeoutMs} ms`);
        if (!isTransportFailure(error)) throw error;
        const delay = SESSION_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) throw error;
        report.review.sessionRetries = (report.review.sessionRetries ?? 0) + 1;
        // An abort ends the wait early; the next turn of the loop reports it.
        await sleep(delay, AbortSignal.any(stops)).catch(() => {});
      } finally {
        clearTimeout(timer);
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
      return fail(report, `Cannot resolve revisions: ${message(error)}`, error, "git");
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
        return fail(report, `Cannot resolve configuration revision: ${message(error)}`, error, "git");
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
        if (error instanceof RepoConfigError) return fail(report, error.message, error, "repo_config");
        return fail(report, `Cannot read repository configuration: ${message(error)}`, error);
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
    if (options.execution && (options.execution.force || repoConfig?.execution)) {
      execution = options.execution.access;
      report.verification.runs = 0;
    }
    const threshold = repoConfig?.deepseekThreshold ?? COMPLEX_CHANGE_LINES;
    const ignored = compileIgnore(repoConfig?.ignore ?? []);

    const pathspecs = ignorePathspecs(repoConfig?.ignore ?? []);
    // Read in full: the session limit applies to file batches, not to the diff.
    const diff = await diffRevisions(options.repo, baseSha, headSha, Infinity, pathspecs);
    const parsed = parseDiff(diff.text);
    // Defense in depth: Git and the local matcher must agree on exclusions.
    if ([...parsed.files, ...parsed.changes.keys()].some(ignored)) {
      return fail(report, "Ignored path present in the diff; review refused", undefined, "repo_config");
    }
    report.diff = {
      files: parsed.files,
      addedLines: parsed.addedLines,
      truncated: diff.truncated,
      chars: diff.text.length,
    };
    const routing = report.review.routing;
    routing.changedLines = reviewSize(parsed.changes);
    report.diff.changedLines = routing.changedLines;
    routing.threshold = threshold;
    const recheck = options.recheck;
    if (recheck && ignored(recheck.finding.file)) return report;
    if (!recheck && parsed.files.length === 0) return report; // empty diff or only deleted files

    // --- Scope: files to send, and how many sessions they need ---------------
    const skill = options.skill ?? loadSkill();
    const guidance = {
      skill,
      extraSkills: [
        ...(repoConfig?.skills ?? []).map((name) => loadSkill(name)),
        // Documentation and specifications get their own checklist.
        ...(parsed.files.some(isDocFile) ? [loadSkill("docs")] : []),
      ],
      docs: parsed.files.some(isDocFile),
      rules: repoConfig?.rules,
      goal: options.goal,
      maxFindings,
    };
    // Any change of model, prompt or repository setting invalidates reuse.
    const blank = { diff: "", tests: [], base: "", head: "", otherFiles: [""] };
    const contract = contractOf([
      model,
      SECOND_REVIEW_MODEL,
      verifyModel,
      threshold,
      repoConfig?.ignore ?? [],
      buildReviewPrompt({ ...guidance, ...blank, diffTruncated: false }),
      // The rules of a documentation finding differ: both prompts count.
      ...["", "a.md"].map((file) =>
        buildVerifyPrompt({
          ...blank,
          finding: { file, line: 1, problem: "", example: "", suggestion: "" },
          excerpt: "",
          rules: guidance.rules,
        })
      ),
    ]);
    const sections = splitDiff(diff.text);

    // OSV.dev dependency vulnerability scan: deterministic, no LLM quota.
    // Runs on the full diff (not just pending) so dependency changes are
    // always checked, even in incremental reviews.
    if (!recheck) {
      try {
        const osvResult = await scanDependencies(sections);
        if (osvResult.findings.length > 0) {
          // OSV findings are deterministic: pre-confirmed, bypass GLM verification.
          for (const f of osvResult.findings) {
            report.findings.push({
              ...f,
              verification: `OSV.dev advisory: ${f.example}`,
            });
            report.verification.verdicts.push({
              file: f.file,
              line: f.line,
              verdict: "confirm",
              reason: `OSV.dev: ${f.example}`,
              evidence: "direct",
              severity: f.severity,
            });
            report.verification.attempted++;
            report.verification.confirmed++;
          }
          report.osv = {
            scanned: osvResult.scanned,
            ...(osvResult.error ? { error: osvResult.error } : {}),
          };
        }
      } catch (error) {
        // OSV scan failure is non-fatal: the LLM review continues.
        report.osv = { scanned: [], error: error instanceof Error ? error.message : String(error) };
      }
    }

    let pending = recheck ? sections.filter(s => s.path === recheck.finding.file) : sections;
    let carried: Finding[] = recheck ? [recheck.finding] : [];
    let retained = 0;
    let baseOnly = 0;
    const uncovered = new Set<string>();
    if (!recheck && options.previousReport && !routing.deep) {
      const plan = await planIncremental({
        repo: options.repo,
        base: baseSha,
        head: headSha,
        contract,
        previous: options.previousReport,
        sections,
        anchors: parsed.anchors,
        pathspecs,
      });
      report.incremental = {
        previousHead: options.previousReport.head,
        mode: plan.mode,
        ...(plan.mode === "full" ? { reason: plan.reason } : {}),
        reusedFiles: plan.mode === "full" ? [] : plan.reused,
        carriedFindings: 0,
      };
      if (plan.mode === "incremental") {
        ({ pending, carried, retained } = plan);
        baseOnly = plan.baseOnly.length;
        if (baseOnly) report.incremental.baseChanges = { count: baseOnly, files: plan.baseOnly.slice(0, 20) };
        if (plan.unanchored.length) report.incremental.unanchoredFiles = plan.unanchored;
        for (const path of plan.unanchored) uncovered.add(path);
      }
    }
    let incremental = report.incremental?.mode === "incremental";
    let { batches, omitted, oversized } = planBatches(pending, incremental);
    if (incremental && batches.length === 0 && baseOnly > 0) {
      // Without any session nobody would check the pull request against the new
      // base, for example a changed signature: read it again in full.
      const { previousHead, baseChanges } = report.incremental!;
      report.incremental = {
        previousHead, mode: "full", reason: "base_moved", reusedFiles: [], carriedFindings: 0, baseChanges,
      };
      incremental = false;
      carried = [];
      retained = 0;
      uncovered.clear();
      ({ batches, omitted, oversized } = planBatches(sections));
    }
    if (batches.length > 1) report.diff.batches = batches.length;
    if (omitted.length) report.diff.omitted = omitted;
    if (oversized.length) report.diff.oversized = oversized;
    const unread = new Set([...omitted, ...oversized]);
    if (incremental) {
      // Only the lines sent to the models count for the automatic second pass.
      const sent = new Set(batches.flat().map((s) => s.path));
      routing.changedLines = reviewSize(new Map([...parsed.changes].filter(([path]) => sent.has(path))));
      // Pending files left without a batch were not read, whatever the reason.
      for (const { path } of pending) if (!sent.has(path)) uncovered.add(path);
      // Besides omitted lock files, these are deletions or binary files of an
      // oversized diff whose only added lines are in lock files: name them.
      const unsent = pending.map((s) => s.path).filter((path) => path !== "" && !sent.has(path) && !unread.has(path));
      if (unsent.length) {
        const known = report.incremental!.unanchoredFiles ?? [];
        report.incremental!.unanchoredFiles = [...new Set([...known, ...unsent])];
      }
      report.incremental!.carriedFindings = carried.length;
    }
    for (const path of omitted) uncovered.add(path);

    const snapshot = await readSnapshot(options.repo, headSha, {
      prioritize: parsed.files,
      ...(repoConfig?.ignore.length ? { exclude: ignored } : {}),
    });
    if (recheck && !snapshot.files.has(recheck.finding.file)) return report;
    report.snapshot = {
      files: snapshot.files.size,
      bytes: snapshot.bytes,
      skipped: snapshot.skipped,
      ...(snapshot.ignored ? { ignored: snapshot.ignored } : {}),
    };
    const snapshotJson = JSON.stringify({
      files: Object.fromEntries(snapshot.files),
      changed: parsed.files,
    });
    /** Diff and matching context of one group of files. */
    const evidence = (group: DiffSection[]) => {
      const text = group.map((s) => s.text).join("");
      const paths = new Set(group.map((s) => s.path));
      return {
        paths,
        diff: text,
        tests: relatedTestExcerpts(snapshot.files, text, parsed.files.filter((f) => paths.has(f))),
        flagContext: changedFlagContext(snapshot.files, text),
        ...(group.length < sections.length
          ? { otherFiles: sections.map((s) => s.path).filter((path) => path !== "" && !paths.has(path)) }
          : {}),
      };
    };
    const parts = batches.map(evidence);
    for (const { tests } of parts) {
      for (const { file, line, name } of tests) {
        if (!report.review.tests.some((t) => t.file === file && t.line === line)) {
          report.review.tests.push({ file, line, name });
        }
      }
    }

    const anchorOf = (f: Finding) => `${f.file}:${f.line}`;
    const partOf = (f: Finding) => parts.find(({ paths }) => paths.has(f.file)) ??
      evidence(sections.filter((s) => s.path === f.file));
    // maxFindings bounds the verifications of the whole review. Earlier findings
    // come first but leave slots to new ones; the slots nobody needs go back to
    // the other earlier candidates.
    const reserved = Math.max(1, Math.floor(maxFindings / 2));
    const freshSlots = maxFindings - Math.min(retained, maxFindings - reserved);
    const fresh: Finding[] = [];
    const submitted = new Set(carried.map(anchorOf));
    const models = recheck ? [] : model === SECOND_REVIEW_MODEL ? [model] : [model, SECOND_REVIEW_MODEL];
    const planned: PlannedSession[] = [
      ...models
        .filter((_, index) => index === 0 || routing.deep || routing.changedLines >= threshold)
        .flatMap(() => parts.map((part) => ({ mode: "review" as const, characters: part.diff.length }))),
      ...carried
        .slice(0, maxFindings)
        .map((f) => ({ mode: "verify" as const, characters: partOf(f).diff.length })),
    ];
    if (planned.length) options.preflight?.(planned);
    review: for (const [index, reviewer] of models.entries()) {
      if (
        index === 1 &&
        !routing.deep &&
        (routing.changedLines < threshold || fresh.length > 0)
      )
        break;
      // One entry per model, whatever the number of batches.
      let pass: ReviewReport["review"]["passes"][number] | undefined;
      for (const [batch, { paths, ...part }] of parts.entries()) {
        if (!routing.deep && fresh.length >= freshSlots) {
          // A further session could only submit candidates that nobody verifies.
          // Only the first pass gets here: the second one needs an empty first
          // pass, and an explicit deep review always reads everything twice.
          const deferred = parts.slice(batch).flatMap((p) => [...p.paths]).filter(Boolean);
          report.diff.deferred = deferred;
          for (const path of deferred) uncovered.add(path);
          break review;
        }
        if (reviewer === SECOND_REVIEW_MODEL) {
          const reason = index === 0 || routing.deep ? "manual" : "complex";
          const blocked = await options.secondPassGate?.(reason);
          if (blocked) {
            routing.secondPassSkipped = blocked;
            if (index === 0) return fail(report, `DeepSeek pass disabled (${blocked})`);
            break review;
          }
          if (index === 1) routing.secondPass = reason;
        }
        let session;
        try {
          session = await runSession(
            {
              mode: "review",
              model: reviewer,
              prompt: buildReviewPrompt({
                ...guidance,
                ...part,
                maxFindings: routing.deep ? maxFindings : freshSlots - fresh.length,
                diffTruncated: diff.truncated,
                lessons: options.lessons?.filter(l => paths.has(l.file)),
                known: carried.filter((f) => paths.has(f.file)),
                base: baseSha,
                head: headSha,
              }),
            },
            options.reviewTimeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS,
            snapshotJson,
          );
        } catch (error) {
          if (isPause(error)) throw error;
          return fail(report, `Review session failed (${reviewer}): ${message(error)}`, error);
        }
        if (!pass) {
          pass = { model: reviewer, inspections: 0, submissions: 0 };
          report.review.passes.push(pass);
        }
        pass.inspections += session.trace.length;
        pass.submissions += session.submissions.length;
        report.review.inspections.push(...session.trace);
        if (!session.submissions.length) continue;
        let valid = false;
        let malformed = false;
        for (const raw of session.submissions) {
          const parsedFinding = parseFinding(raw);
          if (!parsedFinding.ok) {
            malformed = true;
            report.review.invalid.push({ error: parsedFinding.error });
            continue;
          }
          const finding = parsedFinding.value;
          // Any added line of the pull request is a valid anchor, even from
          // another batch, except in a file that no session was shown.
          if (!isAddedLine(parsed.anchors, finding.file, finding.line) || unread.has(finding.file)) {
            report.review.invalid.push({
              error: `Not an added line of the diff: ${anchorOf(finding)}`,
              finding: {
                file: finding.file,
                line: finding.line,
                problem: clip(finding.problem, INVALID_PROBLEM),
                ...(finding.suggestion ? { suggestion: clip(finding.suggestion, INVALID_SUGGESTION) } : {}),
              },
            });
            continue;
          }
          valid = true;
          if (submitted.has(anchorOf(finding))) continue;
          submitted.add(anchorOf(finding));
          fresh.push(finding);
        }
        report.review.candidates = [...carried, ...fresh];
        // A malformed answer means the session did not follow the protocol. A
        // well-formed finding with no added line to anchor it (a renamed file)
        // is recorded as invalid and the session counts as finding nothing.
        if (!valid && malformed) {
          return fail(report, "No valid finding submitted", undefined, "invalid_submission");
        }
      }
    }
    const kept = fresh.slice(0, freshSlots);
    // A lock file omitted from an oversized diff cannot be shown to the verifier.
    const verifiable = carried.filter((f) => !unread.has(f.file));
    const capped = [...verifiable.slice(0, maxFindings - kept.length), ...kept];
    report.review.candidates = [...carried, ...fresh];
    const dropped = report.review.candidates.filter((f) => !capped.includes(f)).map(anchorOf);
    report.review.droppedByCap = dropped.length;
    if (dropped.length) report.review.dropped = dropped;
    if (!recheck) report.coverage = {
      contract,
      files: sections.map((s) => s.path).filter((path) => path !== "" && !uncovered.has(path)),
    };

    // --- Independent verification, one separate session per candidate --------
    // Only earlier findings were already counted: a candidate rejected before
    // and confirmed now is new.
    const known = new Set(carried.slice(0, retained));
    const findings: ReviewedFinding[] = [];
    const risks: ReviewedFinding[] = [];
    for (const finding of capped) {
      // A finding on an unchanged file is checked against the diff of that file.
      const { paths: _, ...part } = partOf(finding);
      const verifyPrompt = buildVerifyPrompt({
        ...part,
        finding,
        excerpt: excerptAround(snapshot.files, finding.file, finding.line),
        reply: recheck?.reply,
        lessons: options.lessons?.filter(l => l.file === finding.file),
        head: headSha,
        rules: repoConfig?.rules,
        execution: execution !== undefined,
      });
      let verifySession;
      try {
        verifySession = await runSession(
          { mode: "verify", model: verifyModel, prompt: verifyPrompt, finding },
          options.verifyTimeoutMs ?? 240_000,
          snapshotJson,
        );
      } catch (error) {
        if (isPause(error)) throw error;
        report.verification.errors.push(`${finding.file}:${finding.line}: ${message(error)}`);
        return fail(
          report,
          `Verification session failed for ${finding.file}:${finding.line}: ${message(error)}. No finding retained.`,
          error,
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
          undefined,
          "invalid_verdict",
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
      const reviewed: ReviewedFinding = {
        ...finding,
        // The verifier, who reproduced the defect, has the last word on its severity.
        ...(value.severity ? { severity: value.severity } : {}),
        verification: value.reason,
        ...(known.has(finding) ? { carriedFrom: report.incremental!.previousHead } : {}),
      };
      if (value.verdict === "confirm") {
        report.verification.confirmed++;
        findings.push(reviewed);
      } else if (value.verdict === "compatibility") {
        risks.push(reviewed);
      } else if (value.verdict === "reject") {
        report.verification.rejected++;
      }
    }
    report.compatibilityRisks = risks;
    report.findings = findings;
    return report;
  } catch (error) {
    // The worker must tell these from a failure, to park the job until the
    // daily reset or the plan renewal.
    if (error instanceof PlanPausedError) error.consumed = started;
    if (isPause(error)) throw error;
    if (error instanceof DiffTooLargeError) report.diff.truncated = true;
    return fail(report, message(error), error);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
