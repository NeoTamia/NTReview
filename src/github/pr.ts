// Pull request review orchestration for the GitHub App entry point. Reads the
// PR through Octokit, checks the head SHA against the webhook payload (stale
// detection), deduplicates on the reviewed head SHA, mirrors the repository
// locally, runs the same local pipeline as the CLI, and publishes inline
// comments ONLY when publish was explicitly enabled at runtime. Dry-run is the
// default. Git operations and the review runner are injectable for offline
// tests; nothing here is ever tested by publishing.
import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Octokit } from "@octokit/rest";
import { gitEnv, survivingLines } from "../git.ts";
import { runReview, type ReviewErrorCode, type ReviewReport, type RunReviewOptions } from "../pipeline.ts";
import { loadSkill } from "../prompt.ts";
import { formatComment, reviewBody, reviewedInFull } from "./review-text.ts";
import type { ReviewStore } from "./store.ts";

const execFileAsync = promisify(execFile);

export interface PullRequestRef {
  owner: string;
  repo: string;
  number: number;
  headSha: string;
  baseSha: string;
}

export interface GitHubReviewDeps {
  octokit: Octokit;
  gitToken?: string;
  mergeBase?: (mirror: string, base: string, head: string) => Promise<string>;
  store: ReviewStore;
  cacheDir: string;
  publish: boolean;
  runReview?: (options: RunReviewOptions) => Promise<ReviewReport>;
  reviewOptions?: Partial<RunReviewOptions>;
  lessons?: (repositoryId: string) => RunReviewOptions["lessons"];
  ensureMirror?: (cacheDir: string, fullName: string) => Promise<string>;
  fetchRefs?: (mirror: string, refspecs: string[], url: string, token?: string) => Promise<void>;
  hasObject?: (mirror: string, sha: string) => Promise<boolean>;
  saveReport?: (report: ReviewReport) => Promise<void>;
  /** Saved report of an earlier head, for an incremental review. Null when absent. */
  loadReport?: (headSha: string) => Promise<ReviewReport | null>;
  /** Client with a new installation token, for the calls after the review. */
  refreshOctokit?: () => Promise<Octokit>;
  /**
   * Called immediately before the GitHub createReview call. The webhook queue
   * uses this to persist a 'publishing' status so a crash mid-publication is
   * never blindly reposted on recovery.
   */
  beforePublish?: (head: string, base: string) => void;
  /** Login of the app's reviews ("ntreview[bot]"), whose requests for changes it dismisses. */
  appLogin?: string;
  /** Request changes while confirmed findings remain; otherwise every review is a comment. */
  requestChanges?: boolean;
  /** Approve a pull request reviewed in full with no confirmed issue left. */
  approve?: boolean;
  /**
   * Throws when the queued job was cancelled meanwhile. Checked after the
   * review and before any publication or dedup-state write.
   */
  assertActive?: () => void;
}

export interface PullRequestResult {
  status: "skipped" | "stale" | "error" | "dry-run" | "ok" | "published";
  reason?: string;
  /** Stable cause of an error found before the review, such as a missing Git object. */
  errorCode?: ReviewErrorCode;
  report?: ReviewReport;
  comments?: string[];
  /** GitHub review ID for the command status link. */
  reviewId?: number;
  /**
   * The createReview call failed. `refused`: GitHub answered with one of the
   * REFUSALS, so nothing was posted. Otherwise the outcome is unknown.
   */
  publication?: { refused: boolean; status?: number; headers: Record<string, string> };
  /** False when GitHub refused the inline comments and the findings went into the body. */
  inline?: boolean;
}

async function defaultEnsureMirror(cacheDir: string, fullName: string): Promise<string> {
  const dir = join(cacheDir, fullName + ".git");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await execFileAsync("git", ["init", "--bare", "--quiet", dir], { env: gitEnv() });
  return dir;
}

async function defaultFetchRefs(mirror: string, refspecs: string[], url: string, token?: string) {
  // Scope the installation credential to this fetch only. Never persist it in a remote URL.
  // gitEnv: English stderr, read by the queue to tell a lost link from a refusal.
  const env = gitEnv({
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "http.https://github.com/.extraHeader",
    GIT_CONFIG_VALUE_1: token
      ? "Authorization: Basic " + Buffer.from("x-access-token:" + token).toString("base64")
      : "",
  });
  await execFileAsync("git", ["-C", mirror, "fetch", "--no-tags", url, ...refspecs], {
    env,
    timeout: 180_000,
  });
}

async function defaultMergeBase(mirror: string, base: string, head: string) {
  const { stdout } = await execFileAsync("git", ["-C", mirror, "merge-base", base, head], { env: gitEnv() });
  return stdout.trim();
}

async function defaultHasObject(mirror: string, sha: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["-C", mirror, "cat-file", "-e", sha], { env: gitEnv() });
    return true;
  } catch {
    return false;
  }
}

/**
 * Lines commented on an earlier head, renumbered for the new one. A line
 * modified since then is forgotten: a finding on it is a new comment. When Git
 * cannot compare the heads, the old numbers stay, because missing a comment is
 * better than posting it twice.
 */
async function publishedOn(mirror: string, from: string, to: string, lines: string[] = []): Promise<string[]> {
  if (from === to || lines.length === 0) return lines;
  try {
    return [...(await survivingLines(mirror, from, to, lines)).values()];
  } catch {
    return lines;
  }
}

type Target = { owner: string; repo: string; pull_number: number };

/** Ids of the app's requests for changes still in force, or null when GitHub cannot list them. */
async function changeRequests(github: Octokit, target: Target, login: string): Promise<number[] | null> {
  try {
    const reviews = await github.paginate(github.pulls.listReviews, { ...target, per_page: 100 });
    return reviews.filter((r) => r.state === "CHANGES_REQUESTED" && r.user?.login === login).map((r) => r.id);
  } catch {
    return null;
  }
}

/**
 * State of the app's latest approval or request for changes on a pull request
 * (a comment changes neither), "NONE" without one, or null when GitHub cannot
 * list them.
 */
async function latestVerdict(github: Octokit, target: Target, login: string): Promise<string | null> {
  try {
    const reviews = await github.paginate(github.pulls.listReviews, { ...target, per_page: 100 });
    const verdicts = reviews.filter((r) =>
      r.user?.login === login && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)
    );
    return verdicts.at(-1)?.state ?? "NONE";
  } catch {
    return null;
  }
}

/**
 * Withdraw the app's approvals of a pull request: a later head has a confirmed
 * finding or was not settled in full. A failure is left for the next review.
 */
async function dismissApprovals(github: Octokit, target: Target, login: string, head: string, why: string): Promise<void> {
  let ids: number[];
  try {
    const reviews = await github.paginate(github.pulls.listReviews, { ...target, per_page: 100 });
    ids = reviews.filter((r) => r.state === "APPROVED" && r.user?.login === login).map((r) => r.id);
  } catch {
    return;
  }
  for (const review_id of ids) {
    try {
      await github.pulls.dismissReview({ ...target, review_id, message: `Approval withdrawn at ${head}: ${why}.` });
    } catch {
      // Retried by the next review of the pull request.
    }
  }
}

/**
 * Dismiss the requests for changes of the app on a pull request. A failure is
 * left for the next review: it changes nothing posted.
 */
async function dismissChangeRequests(github: Octokit, target: Target, login: string, head: string): Promise<void> {
  for (const review_id of (await changeRequests(github, target, login)) ?? []) {
    try {
      await github.pulls.dismissReview({ ...target, review_id, message: `No confirmed issue remains at ${head}.` });
    } catch {
      // Retried by the next review of the pull request.
    }
  }
}

export async function reviewPullRequest(
  deps: GitHubReviewDeps,
  ref:
    | PullRequestRef
    | (Omit<PullRequestRef, "headSha" | "baseSha"> & { requester: string; deep?: boolean; sast?: boolean; requestedAt?: number }),
): Promise<PullRequestResult> {
  const fullName = `${ref.owner}/${ref.repo}`;
  const runReviewFn = deps.runReview ?? runReview;
  const ensureMirror = deps.ensureMirror ?? defaultEnsureMirror;
  const fetchRefs = deps.fetchRefs ?? defaultFetchRefs;
  const hasObject = deps.hasObject ?? defaultHasObject;

  // A command from a PR comment reviews the current head in full: "deep" with
  // both models, "sast" with the security skill, otherwise again, even a head
  // already reviewed.
  const command = "requester" in ref;
  const sast = command && ref.sast === true;
  const deep = command && !sast && ref.deep !== false;
  const rerun = command && !deep && !sast;
  if (command) {
    const { data } = await deps.octokit.repos.getCollaboratorPermissionLevel({
      owner: ref.owner,
      repo: ref.repo,
      username: ref.requester,
    });
    if (data.permission !== "write" && data.permission !== "admin")
      return { status: "skipped", reason: "a review command requires write access" };
  }

  // Fresh read through Octokit; the webhook payload is only a hint.
  const target = { owner: ref.owner, repo: ref.repo, pull_number: ref.number };
  const pr = await deps.octokit.pulls.get(target);
  const headSha = pr.data.head.sha;
  const baseSha = pr.data.base.sha;
  if (!command && headSha !== ref.headSha) {
    return {
      status: "stale",
      reason: `head moved from ${ref.headSha} to ${headSha}; waiting for the next webhook`,
    };
  }
  if (pr.data.state === "closed") return { status: "skipped", reason: "closed pull request" };
  if (pr.data.draft) return { status: "skipped", reason: "draft pull request" };

  const previous = await deps.store.get(fullName, ref.number);
  const sameRevision = previous?.headSha === headSha && previous.baseSha === baseSha;
  if (!deps.reviewOptions?.recheck && sameRevision && !rerun && (!deep || previous.deep) && (!deps.publish || previous.publish)) {
    return { status: "skipped", reason: `head ${headSha} already reviewed` };
  }
  // A review of this head that ended after the comment was written, and
  // published if this one would, already answers a rerun: a repeated
  // comment, or one written while a review was queued.
  // created_at counts whole seconds: so does the end of the review.
  const written = "requestedAt" in ref ? ref.requestedAt : undefined;
  if (
    rerun && sameRevision && written !== undefined &&
    Math.floor(Date.parse(previous.reviewedAt) / 1000) * 1000 > written &&
    (!deps.publish || previous.publish)
  ) {
    return { status: "skipped", reason: `head ${headSha} reviewed after the command` };
  }
  if (command) {
    // The outcome of an earlier publication is unknown: a new one could repeat it.
    if (await deps.store.pendingPublication(fullName, ref.number)) {
      return { status: "skipped", reason: "an earlier publication is unresolved" };
    }
  }

  const mirror = await ensureMirror(deps.cacheDir, fullName);
  await fetchRefs(
    mirror,
    [
      `+refs/pull/${ref.number}/head:refs/ntreview/pr-${ref.number}-head`,
      `+refs/heads/${pr.data.base.ref}:refs/ntreview/pr-${ref.number}-base`,
    ],
    `https://github.com/${fullName}.git`,
    deps.gitToken,
  );
  for (const [label, sha] of [
    ["head", headSha],
    ["base", baseSha],
  ] as const) {
    if (!(await hasObject(mirror, sha))) {
      return { status: "error", reason: `${label} object ${sha} unavailable in the local mirror`, errorCode: "git" };
    }
  }

  const base = await (deps.mergeBase ?? defaultMergeBase)(mirror, baseSha, headSha);
  // .ntreview.yml is read from the base branch tip fetched above, never from
  // the pull request head.
  const repoConfig = deps.reviewOptions?.repoConfig === false
    ? false
    : { ...deps.reviewOptions?.repoConfig, revision: `refs/ntreview/pr-${ref.number}-base` };
  // The store only records successful reviews, so its head is the reference.
  const previousReport = previous && !command && !sameRevision
    ? await deps.loadReport?.(previous.headSha)
    : undefined;
  // Code from a fork never runs: its author has no write access to the repository.
  const fork = pr.data.head.repo?.full_name?.toLowerCase() !== fullName.toLowerCase();
  const report = await runReviewFn({
    ...deps.reviewOptions,
    ...(deps.lessons && pr.data.base.repo?.node_id ? { lessons: deps.lessons(pr.data.base.repo.node_id) } : {}),
    execution: fork ? undefined : deps.reviewOptions?.execution,
    ...(previousReport ? { previousReport } : {}),
    ...(sast ? { skill: loadSkill("sast") } : {}),
    repoConfig,
    deep,
    repo: mirror,
    base,
    head: headSha,
  });
  // A cancelled job must not overwrite a successful report with an abort error.
  deps.assertActive?.();
  // An isolated check must never replace a report, count as an approval,
  // dismiss a review, or update the incremental review reference.
  if (deps.reviewOptions?.recheck) return report.status === "ok"
    ? { status: "ok", report }
    : { status: "error", reason: report.error ?? "verification failed", report };
  await deps.saveReport?.(report);
  if (report.status !== "ok") {
    return { status: "error", reason: report.error ?? "review failed", report };
  }
  // An installation token lasts one hour, a job up to its time limit: the
  // calls after the review use a fresh one.
  const github = deps.refreshOctokit ? await deps.refreshOctokit() : deps.octokit;
  const { data: current } = await github.pulls.get(target);
  if (
    current.draft ||
    current.state === "closed" ||
    current.head.sha !== headSha ||
    current.base.sha !== baseSha
  ) {
    return { status: "stale", reason: "pull request changed during review" };
  }
  deps.assertActive?.();
  // Neither a deep upgrade nor a new push may repost an inline comment. Lines
  // of a publication with an unknown outcome count as posted.
  const uncertain = await deps.store.pendingPublication(fullName, ref.number);
  const posted = new Set([
    ...(previous ? await publishedOn(mirror, previous.headSha, headSha, previous.publishedLines) : []),
    ...(uncertain ? await publishedOn(mirror, uncertain.headSha, headSha, uncertain.lines) : []),
  ]);
  const anchor = (f: ReviewReport["findings"][number]) => `${f.file}:${f.line}`;
  const fresh = report.findings.filter((f) => !posted.has(anchor(f)));
  // Without a new finding a short review still says what was read: on the
  // first review of the pull request, for a command, or when source files were
  // deferred for lack of verification slots, since silence would then pass for
  // a review of the whole pull request. A later push without a new finding
  // posts nothing: every push would repeat it. Omitted lock files and
  // deletion-only files are listed whenever a review is posted.
  // Not after a publication of unknown outcome, whose findings may be
  // missing, nor when no model read anything (deleted or ignored files only).
  const said = !uncertain && report.review.passes.length > 0 && (command || !previous?.publish);
  const notice = fresh.length === 0 && (said || (report.diff.deferred?.length ?? 0) > 0);
  // Confirmed findings remain, new or reported earlier: changes are requested,
  // except on the app's own pull request, which GitHub refuses to block.
  const own = deps.appLogin !== undefined && current.user?.login === deps.appLogin;
  const blocking = deps.requestChanges !== false && !own && report.findings.length > 0;
  // No new finding, but the app holds no change request any more (dismissed,
  // or an earlier head left the finding unverified): a short review asks again.
  let reissue = false;
  if (deps.publish && blocking && fresh.length === 0 && !notice && !uncertain && deps.appLogin) {
    reissue = (await changeRequests(github, target, deps.appLogin))?.length === 0;
  }
  // Nothing confirmed at a head reviewed in full: the review approves, like a
  // reviewer would. Without anything else to post, a short review approves
  // again when the app's latest verdict is not an approval (changes requested
  // earlier, approval dismissed by a push). Never on the app's own pull request.
  // A compatibility risk is advisory, yet not something to approve.
  const approving = deps.approve !== false && !own && report.findings.length === 0 && reviewedInFull(report) &&
    !(report.compatibilityRisks?.length);
  let reapprove = false;
  if (deps.publish && approving && fresh.length === 0 && !notice && !uncertain && deps.appLogin) {
    const latest = await latestVerdict(github, target, deps.appLogin);
    reapprove = latest !== null && latest !== "APPROVED";
  }
  let reviewId: number | undefined;
  let inline = fresh.length > 0;
  let event: "REQUEST_CHANGES" | "APPROVE" | "COMMENT" = blocking ? "REQUEST_CHANGES" : approving ? "APPROVE" : "COMMENT";
  if (deps.publish && (fresh.length > 0 || notice || reissue || reapprove)) {
    // Persist the intent to publish BEFORE the API call. If the process
    // crashes here, recovery will not blindly repost.
    deps.beforePublish?.(headSha, baseSha);
    // A later push reads these lines if this process never gets to store.set.
    await deps.store.setPendingPublication(fullName, ref.number, {
      headSha,
      lines: [...posted, ...fresh.map(anchor)],
    });
    // The summary links each finding to its line at the reviewed head.
    const repository = { owner: ref.owner, repo: ref.repo };
    const createReview = async () => {
      const response = await github.pulls.createReview({
        ...target,
        commit_id: headSha,
        event,
        body: reviewBody(report, fresh, { inline, repository, prTitle: current.title }),
        ...(inline
          ? {
            comments: fresh.map((f) => ({
              path: f.file,
              line: f.line,
              side: "RIGHT" as const,
              body: formatComment(f),
            })),
          }
          : {}),
      });
      reviewId = response?.data?.id;
    };
    try {
      try {
        await createReview();
      } catch (error) {
        // GitHub validates a review as a whole: after a 422, nothing was
        // posted. The usual cause is an inline comment GitHub cannot place, so
        // the findings are sent once more in the body, without inline comment.
        // GitHub refuses a request for changes or an approval on the app's own
        // pull request: the review is sent once more as a comment, and that is
        // the only case of a third call.
        const own = (e: unknown) =>
          httpStatus(e) === 422 && event !== "COMMENT" && /own pull request/i.test(String((e as Error)?.message));
        if (own(error)) {
          event = "COMMENT";
        } else {
          if (!inline || httpStatus(error) !== 422) throw error;
          inline = false;
        }
        try {
          await createReview();
        } catch (again) {
          if (!own(again)) throw again;
          event = "COMMENT";
          await createReview();
        }
      }
    } catch (error) {
      // GitHub refused the request, so nothing was posted. Any other failure
      // (network, 5xx, unknown) may have happened after the comments were.
      const status = httpStatus(error);
      const refused = status !== undefined && REFUSALS.has(status);
      if (refused) await deps.store.setPendingPublication(fullName, ref.number, uncertain);
      return {
        status: "error",
        reason: "GitHub review failed: " + (error instanceof Error ? error.message : String(error)),
        report,
        publication: { refused, ...(status !== undefined ? { status } : {}), headers: rateLimitHeaders(error) },
      };
    }
    // Create a check run on the reviewed commit so branch protection can
    // require a passing NTReview check before merging. Best-effort: a check
    // run failure must not lose the review that was already published.
    if (reviewId !== undefined) {
      void createCheckRun(github, target, headSha, report, reviewId, repository).catch(() => {});
    }
    // Apply automatic labels based on review results and changed files.
    void applyAutoLabels(github, target, report).catch(() => {});
  }
  if (deps.publish) for (const f of fresh) posted.add(anchor(f));
  await deps.store.set(
    fullName,
    ref.number,
    headSha,
    baseSha,
    // A review no model ran has said nothing yet: the first notice is still due.
    deps.publish && report.review.passes.length > 0,
    // A rerun of a head reviewed deep keeps it deep.
    (sameRevision && previous.deep === true) ||
      (!report.review.routing.secondPassSkipped && (deep || report.review.passes.length > 1)),
    [...posted],
  );
  // No confirmed finding remains at a head reviewed in full: the app's
  // requests for changes no longer hold. Each is dismissed, since GitHub would
  // count an older one again once a newer one is gone. After store.set: a slow
  // call must not hold the pending publication.
  if (deps.publish && deps.appLogin && report.findings.length === 0 && reviewedInFull(report)) {
    await dismissChangeRequests(github, target, deps.appLogin, headSha);
  }
  // An approval of an earlier head no longer holds when this one has a
  // confirmed finding or was not settled in full: GitHub would keep counting
  // it, with or without a request for changes. A head no model read (deleted
  // or ignored files only) says nothing either way.
  const unsettled = report.findings.length > 0 || !reviewedInFull(report) || (report.compatibilityRisks?.length ?? 0) > 0;
  if (deps.publish && deps.appLogin && unsettled && report.review.passes.length > 0) {
    const why = report.findings.length
      ? `${report.findings.length} confirmed issue${report.findings.length === 1 ? "" : "s"}`
      : report.compatibilityRisks?.length ? "compatibility risk to check" : "not reviewed in full";
    await dismissApprovals(github, target, deps.appLogin, headSha, why);
  }
  if (!deps.publish) {
    return { status: "dry-run", report };
  }
  if (notice || reissue || reapprove) {
    return { status: "published", reviewId, reason: "no new confirmed finding", report, comments: [] };
  }
  if (!fresh.length) return { status: "ok", reason: "no confirmed finding to publish", report };
  const comments = fresh.map(anchor);
  if (!inline) {
    return { status: "published", reviewId, reason: "inline comments refused, findings posted in the review body", report, comments, inline };
  }
  return { status: "published", reviewId, report, comments };
}

/** Create a check run on the reviewed commit for branch protection. */
async function createCheckRun(
  github: Octokit,
  target: { owner: string; repo: string; pull_number: number },
  headSha: string,
  report: ReviewReport,
  reviewId: number,
  repository: { owner: string; repo: string },
): Promise<void> {
  const critical = (report.findings ?? []).filter(
    (f) => (f as { severity?: string }).severity === "critical",
  ).length;
  const total = report.findings?.length ?? 0;
  const conclusion = critical > 0 ? "failure" : total > 0 ? "neutral" : "success";
  const title = critical > 0
    ? `${critical} critical issue${critical === 1 ? "" : "s"}`
    : total > 0
      ? `${total} confirmed issue${total === 1 ? "" : "s"}`
      : "No confirmed issue";
  const reviewUrl = `https://github.com/${repository.owner}/${repository.repo}/pull/${target.pull_number}#pullrequestreview-${reviewId}`;

  await github.checks.create({
    owner: target.owner,
    repo: target.repo,
    name: "NTReview",
    head_sha: headSha,
    status: "completed",
    conclusion: conclusion as "success" | "failure" | "neutral",
    completed_at: new Date().toISOString(),
    output: {
      title,
      summary: `[View review](${reviewUrl})`,
    },
  });
}

/**
 * Apply automatic labels to the PR based on review results and changed files.
 * Only adds labels that already exist on the repository. Best-effort.
 */
async function applyAutoLabels(
  github: Octokit,
  target: { owner: string; repo: string; pull_number: number },
  report: ReviewReport,
): Promise<void> {
  const labels: string[] = [];
  const files = report.diff?.files ?? [];

  // Security: OSV vulnerabilities or critical findings.
  const hasCritical = (report.findings ?? []).some(
    (f) => (f as { severity?: string }).severity === "critical",
  );
  const hasOsvVulns = (report.osv?.scanned ?? []).some((s) => s.vulnerabilities > 0);
  if (hasCritical || hasOsvVulns) labels.push("security");

  // Bug: confirmed non-critical findings.
  const hasNonCritical = (report.findings ?? []).some(
    (f) => (f as { severity?: string }).severity !== "critical",
  );
  if (hasNonCritical) labels.push("bug");

  // Dependencies: manifest files changed.
  const MANIFEST_RE = /(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|Cargo\.toml|go\.mod|build\.gradle|build\.gradle\.kts|Gemfile|Pipfile)$/;
  if (files.some((f) => MANIFEST_RE.test(f))) labels.push("dependencies");

  // Documentation: only doc files changed.
  const DOC_RE = /\.(md|mdx|rst|adoc|txt)$|(^|\/)(docs?|documentation)\//i;
  if (files.length > 0 && files.every((f) => DOC_RE.test(f))) labels.push("documentation");

  // Tests: test files changed.
  const TEST_RE = /\.(test|spec)\.[a-z]+$|(^|\/)(__tests__|tests?|specs?)\//i;
  if (files.some((f) => TEST_RE.test(f))) labels.push("tests");

  // Breaking change: compatibility risks.
  if ((report.compatibilityRisks?.length ?? 0) > 0) labels.push("breaking-change");

  // Partial review: not all files were read.
  const unreviewed = (report.diff?.omitted?.length ?? 0)
    + (report.diff?.oversized?.length ?? 0)
    + (report.diff?.deferred?.length ?? 0)
    + (report.incremental?.unanchoredFiles?.length ?? 0);
  if (unreviewed > 0) labels.push("partial-review");

  if (labels.length === 0) return;

  // Only add labels that exist on the repository.
  const { data: existing } = await github.issues.listLabelsForRepo({
    owner: target.owner,
    repo: target.repo,
    per_page: 100,
  });
  const existingNames = new Set(existing.map((l) => l.name.toLowerCase()));
  const toAdd = labels.filter((l) => existingNames.has(l.toLowerCase()));
  if (toAdd.length === 0) return;

  await github.issues.addLabels({
    owner: target.owner,
    repo: target.repo,
    issue_number: target.pull_number,
    labels: toAdd,
  });
}

/**
 * Answers proving that GitHub did not create the review: malformed request,
 * missing permission or rate limit (401, 403, 429), unknown pull request,
 * invalid review (422). A 408 can come from a proxy after GitHub received the
 * request, a 409 reports a conflict with a concurrent change: neither proves
 * that nothing was posted, so they count as unknown outcomes, like other 4xx.
 */
export const REFUSALS: ReadonlySet<number> = new Set([400, 401, 403, 404, 422, 429]);

function httpStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

/** Only the headers the queue reads to schedule a retry, never the others. */
export function rateLimitHeaders(error: unknown): Record<string, string> {
  const headers = (error as { response?: { headers?: Record<string, unknown> } } | null)?.response?.headers ?? {};
  const kept: Record<string, string> = {};
  for (const name of ["retry-after", "x-ratelimit-remaining", "x-ratelimit-reset"]) {
    const value = headers[name];
    if (typeof value === "string" || typeof value === "number") kept[name] = String(value);
  }
  return kept;
}
