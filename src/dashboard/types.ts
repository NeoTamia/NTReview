// Dashboard data model. A ReviewEntry is the dashboard's normalized view of
// one review run, whether it came from the CLI, the GitHub App, or an explicit
// import of historical reports. Annotations let the user mark a confirmed
// finding as a false positive (or restore it) without modifying the original
// report files.
//
// The review id must distinguish runs that share the same base and head SHAs
// (e.g. an automatic pass and a manual "deep" pass on the same PR). It therefore
// includes the base SHA, the head SHA and the routing mode.
import type { Finding, Verdict } from "../findings.ts";
import type { ReviewReport } from "../pipeline.ts";

export type ReviewSource = "cli" | "github" | "import";

export interface TokenUsage {
  total: number;
  cached: number;
  mistral: number;
  deepseek: number;
  glm: number;
  /**
   * Tokens (hors cache) broken down by exact model ID, when the source data
   * allows precise attribution (e.g. usage.json entries carry their own model
   * field). When absent, resolveTokensByModel() derives a breakdown from the
   * provider-family aggregates and the entry's model/verifyModel/passes.
   */
  byModel?: Record<string, number>;
}

/** Result of resolving token usage to per-model-ID breakdown. */
export interface TokensByModelResult {
  /** Tokens attributed to a specific model ID. */
  byModel: Map<string, number>;
  /** Tokens that could not be attributed to a single model ID. */
  unattributed: number;
  /** True when every token is attributed to exactly one model ID. */
  complete: boolean;
}

/** Classify a model ID into a provider family by its name. */
export function modelFamily(modelId: string): "mistral" | "deepseek" | "glm" | "other" {
  const id = modelId.toLowerCase();
  if (id.includes("deepseek")) return "deepseek";
  if (id.includes("glm") || id.includes("zai")) return "glm";
  if (id.includes("mistral")) return "mistral";
  return "other";
}

/**
 * Resolve a review entry's token usage to a per-model-ID breakdown.
 *
 * When tokens.byModel is present (precise import data), it is used directly.
 * Otherwise the provider-family aggregates (mistral/deepseek/glm) are crossed
 * with the unique model IDs declared by the entry (model, verifyModel, passes):
 * a family's tokens are attributed to a model ID only when exactly one ID of
 * that family exists. Ambiguous or unmatched families count as unattributed.
 *
 * This works on historical index entries that predate the byModel field,
 * without requiring re-import. No assumption is made about which model ran
 * which pass - classification is purely by model ID string.
 */
export function resolveTokensByModel(entry: ReviewEntry): TokensByModelResult {
  const byModel = new Map<string, number>();
  const tokens = entry.tokens;
  if (!tokens) return { byModel, unattributed: 0, complete: true };

  if (tokens.byModel) {
    for (const [id, count] of Object.entries(tokens.byModel)) {
      if (id && Number.isSafeInteger(count) && count >= 0) byModel.set(id, count);
    }
  } else {
    const ids = new Set([entry.model, entry.verifyModel, ...entry.passes.map(p => p.model)]);
    for (const family of ["mistral", "deepseek", "glm"] as const) {
      const count = tokens[family];
      if (!Number.isSafeInteger(count) || count <= 0) continue;
      const matches = [...ids].filter(id => id && modelFamily(id) === family);
      if (matches.length === 1) byModel.set(matches[0]!, count);
    }
  }

  const attributed = [...byModel.values()].reduce((sum, count) => sum + count, 0);
  // Reject inconsistent breakdowns rather than inflating the measured total.
  if (attributed > tokens.total) return { byModel: new Map(), unattributed: tokens.total, complete: false };
  const unattributed = tokens.total - attributed;
  return { byModel, unattributed, complete: unattributed === 0 };
}

export interface ReviewEntry {
  /** Stable identifier, see reviewId(). */
  id: string;
  source: ReviewSource;
  repo: string;
  prNumber?: number;
  title?: string;
  url?: string;
  base: string;
  head: string;
  status: "ok" | "error";
  model: string;
  verifyModel: string;
  /** ISO timestamp of when the review completed (from timing sidecar or mtime). */
  reviewedAt: string;
  /** Wall-clock duration in seconds, when a timing sidecar was available. */
  durationSeconds: number | null;
  /** Token consumption (outside cache), when usage data was available. */
  tokens: TokenUsage | null;
  diff: {
    files: number;
    addedLines: number;
    changedLines: number;
  };
  routing: {
    deep: boolean;
    secondPass: "manual" | "complex" | null;
  };
  passes: { model: string; inspections: number; submissions: number }[];
  summary: {
    candidates: number;
    confirmed: number;
    risks: number;
    rejected: number;
    errors: number;
    /** Submissions set aside (review.invalid). Absent from entries built before it existed. */
    invalid?: number;
    /** Part of confirmed and risks already counted at an earlier head of the PR. */
    carried?: { confirmed: number; risks: number };
  };
  error?: string;
  /** Relative path of the full report JSON inside the dashboard data dir. */
  reportPath: string | null;
}

export interface Annotation {
  /** <reviewId>:<file>:<line> */
  id: string;
  reviewId: string;
  file: string;
  line: number;
  /** "false-positive" hides the finding from default views; "confirmed" restores it. */
  kind: "false-positive" | "confirmed";
  note: string;
  createdAt: string;
  cancelledAt: string | null;
}

export interface DashboardData {
  reviews: ReviewEntry[];
  annotations: Annotation[];
}

export interface ImportResult {
  imported: number;
  skipped: { path: string; reason: string }[];
  errors: { path: string; reason: string }[];
}

/**
 * Compute a stable review id. Includes base, head and routing mode so that
 * an automatic pass and a deep pass on the same PR (same SHAs) get distinct
 * ids. An automatic second pass for complexity still belongs to auto mode.
 */
export function reviewId(
  source: ReviewSource,
  repo: string,
  base: string,
  head: string,
  opts: { prNumber?: number; deep?: boolean; secondPass?: string | null } = {},
): string {
  const slug = repo.replace(/[^a-zA-Z0-9_.-]/g, "_");
  const pr = opts.prNumber !== undefined ? `#${opts.prNumber}` : "";
  const mode = opts.deep || opts.secondPass === "manual" ? "deep" : "auto";
  return `${source}:${slug}${pr}-${base.slice(0, 12)}-${head.slice(0, 12)}-${mode}`;
}

/** Anchor key for a finding: file:line */
export function findingKey(file: string, line: number): string {
  return `${file}:${line}`;
}

/**
 * Build a ReviewEntry from a full ReviewReport plus optional sidecar data.
 * Tolerates older reports that lack review.routing or other optional fields.
 */
export function entryFromReport(
  report: ReviewReport,
  options: {
    source: ReviewSource;
    repo: string;
    prNumber?: number;
    deep?: boolean;
    title?: string;
    url?: string;
    reviewedAt: string;
    durationSeconds?: number | null;
    tokens?: TokenUsage | null;
    reportPath?: string | null;
  },
): ReviewEntry {
  // Defensive access: older reports may lack review.routing or review.passes.
  const routing = report.review?.routing ?? { deep: false, changedLines: 0, secondPass: null };
  const deep = options.deep ?? (routing.deep === true || routing.secondPass === "manual");
  const passes = Array.isArray(report.review?.passes) ? report.review.passes : [];
  const candidates = Array.isArray(report.review?.candidates) ? report.review.candidates : [];
  const findings = Array.isArray(report.findings) ? report.findings : [];
  const risks = Array.isArray(report.compatibilityRisks) ? report.compatibilityRisks : [];
  const carried = {
    confirmed: findings.filter((f) => f.carriedFrom).length,
    risks: risks.filter((f) => f.carriedFrom).length,
  };
  const verification = report.verification ?? {
    verdicts: [],
    attempted: 0,
    confirmed: 0,
    rejected: 0,
    errors: [],
  };
  const diff = report.diff ?? { files: [], addedLines: 0, truncated: false, chars: 0 };

  const id = reviewId(options.source, options.repo, report.base ?? "", report.head ?? "", {
    prNumber: options.prNumber,
    deep,
    secondPass: routing.secondPass,
  });

  // Token usage: prefer the report's own measured tokens (live reviews with
  // ACP usage collection), fall back to import sidecar data. When neither is
  // available, tokens stay null (explicitly unknown, not zero).
  let tokens: TokenUsage | null = options.tokens ?? null;
  if (report.tokens && typeof report.tokens.total === "number") {
    const byModel = report.tokens.byModel ?? {};
    // Classify byModel entries into provider families for the legacy fields.
    let mistral = 0;
    let deepseek = 0;
    let glm = 0;
    for (const [modelId, count] of Object.entries(byModel)) {
      const family = modelFamily(modelId);
      if (family === "deepseek") deepseek += count;
      else if (family === "glm") glm += count;
      else if (family === "mistral") mistral += count;
    }
    tokens = {
      total: report.tokens.total,
      cached: report.tokens.cached ?? 0,
      mistral,
      deepseek,
      glm,
      byModel: Object.keys(byModel).length > 0 ? byModel : undefined,
    };
  }

  return {
    id,
    source: options.source,
    repo: options.repo,
    prNumber: options.prNumber,
    title: options.title,
    url: options.url,
    base: report.base ?? "",
    head: report.head ?? "",
    status: report.status === "error" ? "error" : "ok",
    model: report.model ?? "unknown",
    verifyModel: report.verifyModel ?? "unknown",
    reviewedAt: options.reviewedAt,
    durationSeconds: options.durationSeconds ?? null,
    tokens,
    diff: {
      files: Array.isArray(diff.files) ? diff.files.length : 0,
      addedLines: typeof diff.addedLines === "number" ? diff.addedLines : 0,
      changedLines: typeof routing.changedLines === "number" ? routing.changedLines : 0,
    },
    routing: {
      deep,
      secondPass:
        routing.secondPass === "manual" || routing.secondPass === "complex"
          ? routing.secondPass
          : null,
    },
    passes: passes.map((p) => ({
      model: typeof p?.model === "string" ? p.model : "unknown",
      inspections: typeof p?.inspections === "number" ? p.inspections : 0,
      submissions: typeof p?.submissions === "number" ? p.submissions : 0,
    })),
    summary: {
      candidates: candidates.length,
      confirmed: findings.length,
      risks: risks.length,
      rejected: typeof verification.rejected === "number" ? verification.rejected : 0,
      errors: Array.isArray(verification.errors) ? verification.errors.length : 0,
      invalid: Array.isArray(report.review?.invalid) ? report.review.invalid.length : 0,
      ...(carried.confirmed || carried.risks ? { carried } : {}),
    },
    error: typeof report.error === "string" ? report.error : undefined,
    reportPath: options.reportPath ?? null,
  };
}

/** The full detail payload served for one review. */
export interface ReviewDetail {
  entry: ReviewEntry;
  report: ReviewReport | null;
  annotations: Annotation[];
}

export type { Finding, Verdict };
