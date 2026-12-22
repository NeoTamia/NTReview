// Import historical review reports into the dashboard store. Two sources are
// supported:
//
// 1. A "results.json" batch file (e.g. .ntreview/selective-20261221/results.json)
//    whose runs[] entries point at report JSON files by absolute path. Every
//    referenced path must resolve (after realpath) inside the import directory;
//    anything else is rejected. Timing sidecars (<name>.timing.json) and a
//    shared usage.json are read when present.
//
// 2. A GitHub App cache directory (<cache>/reports/<org>/<repo>/*.json) produced
//    by the webhook server.
//
// Import is idempotent: re-running it over the same source yields the same
// entries (same ids, same copy names) and does not duplicate data. Original
// files are never modified; reports are copied into the dashboard data
// directory under a name derived from the review id, so imports from different
// batches never overwrite each other.
import { mkdir, readFile, readdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { ReviewReport } from "../pipeline.ts";
import { DashboardStore } from "./store.ts";
import {
  entryFromReport,
  modelFamily,
  reviewId,
  type ImportResult,
  type ReviewEntry,
  type TokenUsage,
} from "./types.ts";

interface TimingSidecar {
  start: number;
  end: number;
  elapsed: number;
  code: number;
}

interface UsageEntry {
  stage: string;
  model: string;
  total: number;
  cached: number;
  steps: number;
  matches: boolean;
}

interface ResultsFile {
  runs?: ResultsRun[];
  excluded?: { id?: string; error?: string; seconds?: number };
}

interface ResultsRun {
  id?: string;
  repo?: string;
  number?: number;
  title?: string;
  url?: string;
  base?: string;
  head?: string;
  deep?: boolean;
  seconds?: number;
  tokens?: number;
  mistral?: number;
  deepseek?: number;
  glm?: number;
  report?: string;
  routing?: { deep?: boolean; changedLines?: number; secondPass?: string | null };
  passes?: { model: string; inspections: number; submissions: number }[];
  confirmed?: number;
  risks?: number;
  rejected?: number;
  candidates?: number;
}

/**
 * Resolve a path and verify (after realpath, so symlinks are followed) that it
 * stays inside `root`. Returns the real path or null if it escapes.
 */
async function resolveInsideRoot(root: string, candidate: string): Promise<string | null> {
  const resolvedRoot = await realpath(resolve(root)).catch(() => null);
  if (!resolvedRoot) return null;
  const resolvedCandidate = await realpath(resolve(candidate)).catch(() => null);
  if (!resolvedCandidate) return null;
  const rel = relative(resolvedRoot, resolvedCandidate);
  if (rel === "") return resolvedCandidate;
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return resolvedCandidate;
}

async function readJsonFile<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function tryReadJson<T>(path: string): Promise<T | null> {
  try {
    return await readJsonFile<T>(path);
  } catch {
    return null;
  }
}

/**
 * Aggregate token usage (outside cache) from a usage.json entries list.
 * Each entry carries its own model ID, so byModel is populated precisely.
 * A zero-token entry (total=cached=0) is a valid measurement, not missing data.
 */
function tokensFromUsage(entries: UsageEntry[] | null): TokenUsage | null {
  if (!entries || entries.length === 0) return null;
  let total = 0;
  let cached = 0;
  let mistral = 0;
  let deepseek = 0;
  let glm = 0;
  const byModel: Record<string, number> = Object.create(null);
  let seen = false;
  for (const e of entries) {
    if (!Number.isSafeInteger(e.total) || !Number.isSafeInteger(e.cached) || e.cached < 0 || e.total < e.cached) continue;
    seen = true;
    const outside = e.total - e.cached;
    total += outside;
    cached += e.cached;
    const modelId = typeof e.model === "string" ? e.model.trim() : "";
    const family = modelFamily(modelId);
    if (family === "deepseek") deepseek += outside;
    else if (family === "glm") glm += outside;
    else if (family === "mistral") mistral += outside;
    if (modelId) {
      byModel[modelId] = (byModel[modelId] ?? 0) + outside;
    }
  }
  if (!seen) return null;
  return {
    total,
    cached,
    mistral,
    deepseek,
    glm,
    byModel,
  };
}

/**
 * Read a timing sidecar next to a report file. Returns both the elapsed
 * seconds and the end timestamp (Unix seconds) when available.
 */
async function readTiming(reportPath: string): Promise<{ elapsed: number; end: number } | null> {
  const timingPath = reportPath.replace(/\.json$/, ".timing.json");
  const timing = await tryReadJson<TimingSidecar>(timingPath);
  if (timing && typeof timing.elapsed === "number") {
    return {
      elapsed: timing.elapsed,
      end: typeof timing.end === "number" ? timing.end : 0,
    };
  }
  return null;
}

/**
 * Determine the review completion timestamp. Priority:
 * 1. timing sidecar `end` (Unix seconds)
 * 2. file mtime of the report
 * 3. fallback ISO string
 */
async function reviewTimestamp(reportPath: string, fallback: string): Promise<string> {
  const timing = await readTiming(reportPath);
  if (timing && timing.end > 0) {
    return new Date(timing.end * 1000).toISOString();
  }
  try {
    const st = await stat(reportPath);
    return st.mtime.toISOString();
  } catch {
    return fallback;
  }
}

/**
 * Copy a report into the dashboard data dir under a stable name derived from
 * the review id. Using the id (not the source basename) means imports from
 * different batches never collide.
 */
async function copyReportById(
  report: ReviewReport,
  store: DashboardStore,
  id: string,
): Promise<string> {
  const reportsDir = join(store.dir, "reports");
  await mkdir(reportsDir, { recursive: true, mode: 0o700 });
  // Short hash of the id keeps filenames compact and filesystem-safe.
  const hash = createHash("sha256").update(id).digest("hex").slice(0, 16);
  const safeName = `${hash}.json`;
  const destPath = join(reportsDir, safeName);
  // A scan must neither overwrite unchanged reports nor expose partial files.
  const content = JSON.stringify(report);
  const existing = await readFile(destPath, "utf8").catch(() => null);
  if (existing !== content) {
    const tmp = destPath + "." + randomUUID();
    await writeFile(tmp, content, { mode: 0o600, flag: "wx" });
    await rename(tmp, destPath);
  }
  return join("reports", safeName);
}

export interface ImportOptions {
  /** Directory that contains results.json and the referenced report files. */
  sourceDir: string;
  /** Dashboard store to write into. */
  store: DashboardStore;
  /** Source label for imported entries. */
  source?: "import" | "github";
  /** ISO timestamp used only when neither timing sidecar nor mtime is available. */
  fallbackReviewedAt?: string;
}

/**
 * Import a results.json batch. Every run's `report` path must resolve (after
 * realpath) inside `sourceDir`; paths escaping it (including via symlinks) are
 * rejected. Report files are copied into `<store.dir>/reports/` under a name
 * derived from the review id; the originals are left untouched.
 */
export async function importResultsFile(options: ImportOptions): Promise<ImportResult> {
  const { sourceDir, store } = options;
  const source = options.source ?? "import";
  const fallback = options.fallbackReviewedAt ?? new Date().toISOString();
  const result: ImportResult = { imported: 0, skipped: [], errors: [] };

  const resolvedSource = resolve(sourceDir);
  const resultsPath = join(resolvedSource, "results.json");
  let results: ResultsFile;
  try {
    results = await readJsonFile<ResultsFile>(resultsPath);
  } catch (error) {
    result.errors.push({
      path: resultsPath,
      reason: `Cannot read results.json: ${error instanceof Error ? error.message : String(error)}`,
    });
    return result;
  }

  // Load shared usage.json once, keyed by run id.
  const usagePath = join(resolvedSource, "usage.json");
  const usageData = await tryReadJson<Record<string, UsageEntry[]>>(usagePath);

  const runs = Array.isArray(results.runs) ? results.runs : [];
  const entries: ReviewEntry[] = [];

  for (const run of runs) {
    const label = run.id ?? run.report ?? "<unknown>";
    if (!run.report || typeof run.report !== "string") {
      result.skipped.push({ path: label, reason: "missing report path" });
      continue;
    }

    // Security: resolve with realpath and verify the report stays inside the
    // import directory (symlinks pointing outside are rejected).
    const candidate = isAbsolute(run.report)
      ? run.report
      : resolve(resolvedSource, run.report);
    const reportPath = await resolveInsideRoot(resolvedSource, candidate);
    if (!reportPath) {
      result.errors.push({
        path: run.report,
        reason: "report path escapes the import directory (or is a broken symlink)",
      });
      continue;
    }

    let report: ReviewReport;
    try {
      const st = await stat(reportPath);
      if (!st.isFile()) throw new Error("not a file");
      report = await readJsonFile<ReviewReport>(reportPath);
    } catch (error) {
      result.errors.push({
        path: reportPath,
        reason: `Cannot read report: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }

    const repo = run.repo ?? report.repo ?? "unknown";
    const routing = report.review?.routing;
    const id = reviewId(source, repo, report.base ?? "", report.head ?? "", {
      prNumber: typeof run.number === "number" ? run.number : undefined,
      deep: run.deep ?? routing?.deep,
      secondPass: routing?.secondPass,
    });

    // Copy under a stable id-derived name.
    let reportPathRelative: string;
    try {
      reportPathRelative = await copyReportById(report, store, id);
    } catch (error) {
      result.errors.push({
        path: reportPath,
        reason: `Cannot copy report: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }

    // Duration: prefer the run's own `seconds`, fall back to the timing sidecar.
    const timing = await readTiming(reportPath);
    let durationSeconds: number | null = null;
    if (typeof run.seconds === "number") durationSeconds = run.seconds;
    else if (timing) durationSeconds = timing.elapsed;

    // Tokens: prefer per-run family aggregates from results.json (the read-time
    // resolution function attributes them to model IDs), fall back to usage.json
    // which carries per-entry model IDs.
    let tokens: TokenUsage | null = null;
    if (typeof run.tokens === "number") {
      tokens = {
        total: run.tokens,
        cached: 0,
        mistral: typeof run.mistral === "number" ? run.mistral : 0,
        deepseek: typeof run.deepseek === "number" ? run.deepseek : 0,
        glm: typeof run.glm === "number" ? run.glm : 0,
      };
    } else if (usageData && run.id && Array.isArray(usageData[run.id])) {
      tokens = tokensFromUsage(usageData[run.id]);
    }

    const reviewedAt = await reviewTimestamp(reportPath, fallback);
    const entry = entryFromReport(report, {
      source,
      repo,
      prNumber: typeof run.number === "number" ? run.number : undefined,
      deep: run.deep,
      title: run.title,
      url: run.url,
      reviewedAt,
      durationSeconds,
      tokens,
      reportPath: reportPathRelative,
    });
    entries.push(entry);
  }

  if (entries.length > 0) {
    await store.upsertReviews(entries);
    result.imported = entries.length;
  }
  return result;
}

/**
 * Import reports from a GitHub App cache directory. Expects the layout
 * `<cacheDir>/reports/<org>/<repo>/<number>-<sha>[-deep].json`. Only files
 * matching that pattern are considered; anything else is skipped.
 */
export async function importGithubCache(options: {
  cacheDir: string;
  store: DashboardStore;
  fallbackReviewedAt?: string;
}): Promise<ImportResult> {
  const { cacheDir, store } = options;
  const fallback = options.fallbackReviewedAt ?? new Date().toISOString();
  const result: ImportResult = { imported: 0, skipped: [], errors: [] };

  const reportsRoot = join(resolve(cacheDir), "reports");
  const entries: ReviewEntry[] = [];

  let orgs: string[];
  try {
    orgs = await readdir(reportsRoot);
  } catch {
    result.skipped.push({ path: reportsRoot, reason: "no reports directory" });
    return result;
  }

  for (const org of orgs) {
    const orgDir = join(reportsRoot, org);
    let repos: string[];
    try {
      const st = await stat(orgDir);
      if (!st.isDirectory()) continue;
      repos = await readdir(orgDir);
    } catch {
      continue;
    }
    for (const repo of repos) {
      const repoDir = join(orgDir, repo);
      let files: string[];
      try {
        const st = await stat(repoDir);
        if (!st.isDirectory()) continue;
        files = await readdir(repoDir);
      } catch {
        continue;
      }
      for (const file of files) {
        // Expected: <number>-<sha>[-deep].json
        if (file.endsWith(".timing.json")) continue;
        const match = file.match(/^(\d+)-([0-9a-f]{40})(-deep)?\.json$/);
        if (!match) {
          result.skipped.push({ path: join(org, repo, file), reason: "unrecognized filename" });
          continue;
        }
        const [, numStr, , deepSuffix] = match;
        const prNumber = Number(numStr);
        const filePath = join(repoDir, file);

        // Resolve with realpath to reject symlinks escaping the cache.
        const resolved = await resolveInsideRoot(reportsRoot, filePath);
        if (!resolved) {
          result.errors.push({ path: filePath, reason: "path escapes cache (symlink?)" });
          continue;
        }

        let report: ReviewReport;
        try {
          report = await readJsonFile<ReviewReport>(resolved);
        } catch (error) {
          result.errors.push({
            path: resolved,
            reason: error instanceof Error ? error.message : String(error),
          });
          continue;
        }

        const fullRepo = `${org}/${repo}`;
        const routing = report.review?.routing;
        const isDeep = Boolean(deepSuffix) || routing?.deep === true || routing?.secondPass === "manual";

        let reportPathRelative: string;
        try {
          reportPathRelative = await copyReportById(report, store,
            reviewId("github", fullRepo, report.base ?? "", report.head ?? "", {
              prNumber,
              deep: isDeep,
              secondPass: routing?.secondPass,
            }),
          );
        } catch (error) {
          result.errors.push({
            path: resolved,
            reason: `copy failed: ${error instanceof Error ? error.message : String(error)}`,
          });
          continue;
        }

        const timing = await readTiming(resolved);
        const reviewedAt = await reviewTimestamp(resolved, fallback);
        const entry = entryFromReport(report, {
          source: "github",
          repo: fullRepo,
          url: `https://github.com/${fullRepo}/pull/${prNumber}`,
          deep: isDeep,
          prNumber,
          reviewedAt,
          durationSeconds: timing?.elapsed ?? null,
          reportPath: reportPathRelative,
        });
        entries.push(entry);
      }
    }
  }

  if (entries.length > 0) {
    await store.upsertReviews(entries);
    result.imported = entries.length;
  }
  return result;
}

/**
 * Import a single report file directly (e.g. one produced by the CLI with
 * --out). The file is copied into the dashboard data dir under an id-derived
 * name.
 */
export async function importSingleReport(options: {
  reportPath: string;
  store: DashboardStore;
  repo?: string;
  source?: "cli" | "import";
  fallbackReviewedAt?: string;
}): Promise<ImportResult> {
  const { reportPath, store } = options;
  const result: ImportResult = { imported: 0, skipped: [], errors: [] };
  const resolved = resolve(reportPath);

  let report: ReviewReport;
  try {
    report = await readJsonFile<ReviewReport>(resolved);
  } catch (error) {
    result.errors.push({
      path: resolved,
      reason: error instanceof Error ? error.message : String(error),
    });
    return result;
  }

  const repo = options.repo ?? report.repo ?? "unknown";
  const routing = report.review?.routing;
  const id = reviewId(options.source ?? "cli", repo, report.base ?? "", report.head ?? "", {
    deep: routing?.deep,
    secondPass: routing?.secondPass,
  });

  let reportPathRelative: string;
  try {
    reportPathRelative = await copyReportById(report, store, id);
  } catch (error) {
    result.errors.push({
      path: resolved,
      reason: `copy failed: ${error instanceof Error ? error.message : String(error)}`,
    });
    return result;
  }

  const timing = await readTiming(resolved);
  const reviewedAt = await reviewTimestamp(resolved, options.fallbackReviewedAt ?? new Date().toISOString());
  const entry = entryFromReport(report, {
    source: options.source ?? "cli",
    repo,
    reviewedAt,
    durationSeconds: timing?.elapsed ?? null,
    reportPath: reportPathRelative,
  });
  await store.upsertReview(entry);
  result.imported = 1;
  return result;
}
