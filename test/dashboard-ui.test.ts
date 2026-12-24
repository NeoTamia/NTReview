import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { entryFromReport } from "../src/dashboard/types.ts";
import type { ReviewDetail } from "../src/dashboard/types.ts";
import type { ReviewReport } from "../src/pipeline.ts";

type RenderDetail = (detail: ReviewDetail, quotas: null) => void;

type QueueErrorCell = (job: Record<string, unknown>, openIds?: Set<string>) => string;

async function loadRenderDetail(): Promise<{
  renderDetail: RenderDetail;
  queueErrorLabel: (code: string) => string;
  queueErrorCell: QueueErrorCell;
  renderReviewTable: (reviews: unknown[]) => string;
  queueDetailsHint: (admin: unknown) => string;
  main: { innerHTML: string };
}> {
  const html = await readFile(new URL("../src/dashboard/public/index.html", import.meta.url), "utf8");
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
  const boot = script?.indexOf("// ---------- Boot ----------") ?? -1;
  if (!script || boot < 0) throw new Error("Dashboard script or boot marker not found");

  const main = { innerHTML: "" };
  const documentStub = { getElementById: () => main, addEventListener: () => {} };
  const windowStub = { addEventListener: () => {}, confirm: () => true };
  const factory = new Function(
    "document", "window", "location", "history", "fetch",
    `${script.slice(0, boot)}\nreturn { renderDetail, queueErrorLabel, queueErrorCell, renderReviewTable, queueDetailsHint };`,
  );
  const { renderDetail, queueErrorLabel, queueErrorCell, renderReviewTable, queueDetailsHint } = factory(
    documentStub,
    windowStub,
    { hash: "" },
    { replaceState: () => {} },
    () => { throw new Error("Unexpected fetch"); },
  ) as {
    renderDetail: RenderDetail;
    queueErrorLabel: (code: string) => string;
    queueErrorCell: QueueErrorCell;
    renderReviewTable: (reviews: unknown[]) => string;
    queueDetailsHint: (admin: unknown) => string;
  };
  return { renderDetail, queueErrorLabel, queueErrorCell, renderReviewTable, queueDetailsHint, main };
}

function makeReport(): ReviewReport {
  return {
    status: "ok",
    repo: "NeoTamia/NTNook",
    base: "a".repeat(40),
    head: "b".repeat(40),
    model: "mistral-5-0-flash",
    verifyModel: "zai-glm-5-3",
    diff: { files: ["Cargo.toml"], addedLines: 17, truncated: false, chars: 1865 },
    snapshot: { files: 131, bytes: 2137667, skipped: [] },
    review: {
      routing: { deep: false, changedLines: 4, secondPass: null },
      tests: [],
      passes: [{ model: "mistral-5-0-flash", inspections: 20, submissions: 0 }],
      candidates: [],
      invalid: [],
      inspections: [],
      droppedByCap: 0,
    },
    compatibilityRisks: [],
    verification: { verdicts: [], attempted: 0, confirmed: 0, rejected: 0, errors: [] },
    findings: [],
  };
}

function detailFor(report: ReviewReport): ReviewDetail {
  return {
    entry: entryFromReport(report, {
      source: "github",
      repo: report.repo,
      prNumber: 117,
      reviewedAt: "2026-12-23T23:26:00Z",
    }),
    report,
    annotations: [],
  };
}

describe("dashboard detail empty state", () => {
  test("says explicitly when a successful review found nothing", async () => {
    const { renderDetail, main } = await loadRenderDetail();
    renderDetail(detailFor(makeReport()), null);
    expect(main.innerHTML).toContain("Aucune alerte détectée lors de cette review.");
    expect(main.innerHTML).toContain("20 inspections");
  });

  test("keeps GLM rejections visible instead of showing the empty state", async () => {
    const report = makeReport();
    report.review.candidates = [{ file: "src/a.ts", line: 3, problem: "p", example: "e", suggestion: "s" }];
    report.review.passes[0]!.submissions = 1;
    report.verification = {
      verdicts: [{ file: "src/a.ts", line: 3, verdict: "reject", reason: "not a bug" }],
      attempted: 1,
      confirmed: 0,
      rejected: 1,
      errors: [],
    };
    const { renderDetail, main } = await loadRenderDetail();
    renderDetail(detailFor(report), null);
    expect(main.innerHTML).not.toContain("Aucune alerte détectée lors de cette review.");
    expect(main.innerHTML).toContain("Rejets GLM (1)");
  });

  test("shows unverified verdicts as neutral instead of confirmed", async () => {
    const report = makeReport();
    report.review.candidates = [{ file: "src/a.ts", line: 3, problem: "p", example: "e", suggestion: "s" }];
    report.review.passes[0]!.submissions = 1;
    report.verification = {
      verdicts: [{ file: "src/a.ts", line: 3, verdict: "unverified", evidence: "unverified", reason: "manifest unavailable" }],
      attempted: 1,
      confirmed: 0,
      rejected: 0,
      errors: [],
    };
    const { renderDetail, main } = await loadRenderDetail();
    renderDetail(detailFor(report), null);
    expect(main.innerHTML).toContain('<span class="badge badge-gray">unverified</span>');
    expect(main.innerHTML).not.toContain("Régressions confirmées");
  });

  test("shows what was left out or reused", async () => {
    const report = makeReport();
    report.diff.batches = 2;
    report.diff.omitted = ["bun.lock"];
    report.incremental = { previousHead: "c".repeat(40), mode: "incremental", reusedFiles: ["a", "b"], carriedFindings: 1 };
    const { renderDetail, main } = await loadRenderDetail();
    renderDetail(detailFor(report), null);
    expect(main.innerHTML).toContain("Diff réparti en 2 lots");
    expect(main.innerHTML).toContain("Fichiers non relus : bun.lock");
    expect(main.innerHTML).toContain("2 fichier(s) inchangé(s) non renvoyé(s), 1 alerte(s) revérifiée(s)");

    report.diff.deferred = ["src/late.ts"];
    report.review.dropped = ["src/a.ts:3"];
    report.incremental.baseChanges = { count: 7, files: ["1", "2", "3", "4", "5", "6", "7"] };
    report.incremental.unanchoredFiles = ["logo.png"];
    renderDetail(detailFor(report), null);
    for (const text of [
      "Fichiers reportés, faute de place en vérification : src/late.ts", "Alertes en attente de vérification : src/a.ts:3",
      "Non relus, sans ligne ajoutée : logo.png",
      "Branche cible : 7 autre(s) fichier(s) modifié(s) depuis cette révision (1, 2, 3, 4, 5, ...)",
    ]) expect(main.innerHTML).toContain(text);
  });
});

describe("set-aside submissions", () => {
  test("a review that only mis-anchors says so, with the rejected findings as escaped text", async () => {
    const { renderDetail, main } = await loadRenderDetail();
    const report = makeReport();
    report.review.passes = [{ model: "mistral-5-0-flash", inspections: 3, submissions: 2 }];
    report.review.invalid = [
      {
        error: "Not an added line of the diff: <b>x.ts</b>:1",
        finding: { file: "<img src=x onerror=alert(1)>.ts", line: 1, problem: "<script>alert(2)</script>", suggestion: "a & b" },
      },
      { error: "finding must be an object" },
    ];
    const detail = detailFor(report);
    expect(detail.entry.summary.invalid).toBe(2);
    renderDetail(detail, null);
    const html = main.innerHTML;
    expect(html).not.toContain("Aucune alerte détectée lors de cette review.");
    expect(html).toContain("2 proposition(s) du modèle ont été écartées");
    expect(html).toContain("Propositions invalides (2)");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;.ts:1");
    expect(html).toContain("&lt;script&gt;alert(2)&lt;/script&gt;");
    expect(html).toContain("Suggestion : a &amp; b");
    expect(html).toContain("finding must be an object");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<b>");
  });

  test("the review list counts them", async () => {
    const { renderReviewTable } = await loadRenderDetail();
    const report = makeReport();
    report.review.invalid = [{ error: "Not an added line of the diff: a.ts:1" }];
    const entry = { ...detailFor(report).entry, falsePositives: 0 };
    expect(renderReviewTable([entry])).toContain("1 invalide(s)</span>");
    const older = { ...entry, summary: { ...entry.summary, invalid: undefined } };
    expect(renderReviewTable([older])).not.toContain("invalide(s)");
  });

  test("an older report without invalid entries still renders", async () => {
    const { renderDetail, main } = await loadRenderDetail();
    const report = makeReport();
    delete (report.review as { invalid?: unknown }).invalid;
    const detail = detailFor(report);
    delete detail.entry.summary.invalid;
    renderDetail(detail, null);
    expect(main.innerHTML).toContain("Aucune alerte détectée lors de cette review.");
    expect(main.innerHTML).not.toContain("Propositions invalides");
  });
});

describe("hidden failure details", () => {
  test("say how to enable them when no administrator secret is configured", async () => {
    const { queueDetailsHint } = await loadRenderDetail();
    expect(queueDetailsHint({ mode: "local", tokenConfigured: false })).toContain("NTREVIEW_DASHBOARD_ADMIN_TOKEN_FILE");
    expect(queueDetailsHint({ mode: "local", tokenConfigured: false })).toContain("Docker Compose");
    expect(queueDetailsHint({ mode: "token", tokenConfigured: true, tokenLogin: true })).toContain("secret administrateur ci-dessus");
    expect(queueDetailsHint({ mode: "token", tokenConfigured: true, tokenLogin: false })).toContain("HTTPS");
    expect(queueDetailsHint({ mode: "off", tokenConfigured: true })).toContain("NTREVIEW_DASHBOARD_ADMIN=off");
  });
});

describe("queue error labels", () => {
  test("a refused publication says that nothing was posted, unlike an uncertain one", async () => {
    const { queueErrorLabel } = await loadRenderDetail();
    expect(queueErrorLabel("publication_refused:http_4xx:422"))
      .toBe("publication refusée par GitHub, rien n’a été publié (requête refusée)");
    expect(queueErrorLabel("publication_refused:rate_limit:403"))
      .toBe("publication refusée par GitHub, rien n’a été publié (limitation de débit)");
    expect(queueErrorLabel("publishing_uncertain:http_5xx:502")).toBe("publication incertaine (erreur serveur)");
  });
});

describe("queue error detail", () => {
  test("names the new categories", async () => {
    const { queueErrorLabel } = await loadRenderDetail();
    expect(queueErrorLabel("invalid_submission")).toBe("propositions du modèle invalides");
    expect(queueErrorLabel("git")).toBe("erreur Git");
    expect(queueErrorLabel("review_failed")).toBe("review en échec (voir le rapport)");
    expect(queueErrorLabel("publication_refused:acp_protocol")).toContain("erreur du protocole Vibe");
  });

  test("shows the detail of the last failure as escaped text only", async () => {
    const { queueErrorCell } = await loadRenderDetail();
    const html = queueErrorCell({
      id: 9,
      status: "dead",
      error: "review_failed",
      errorDetail: {
        name: "ReviewFailedError",
        message: '<img src=x onerror="alert(1)"> & </details><script>alert(2)</script>',
        code: "x\"><b>",
        status: 502,
        cause: "RequestError (-32603)",
      },
    });
    expect(html).toContain("review en échec (voir le rapport)");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &lt;/details&gt;&lt;script&gt;");
    expect(html).toContain("code x&quot;&gt;&lt;b&gt;, HTTP 502");
    expect(html).toContain("cause : RequestError (-32603)");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<b>");
    expect(html.match(/<\/details>/g)).toHaveLength(1);
    expect(html).not.toContain(" open>");
    expect(queueErrorCell({ id: 9, status: "pending", error: "git", errorDetail: { name: "Error", message: "m" } }, new Set(["9"])))
      .toContain('data-job-id="9" open>');
    // Only a failed, retrying or uncertain row shows it: elsewhere it would be stale.
    const detail = { name: "Error", message: "socket hang up" };
    expect(queueErrorCell({ id: 3, status: "publishing", error: "publishing_uncertain:http_5xx:502", errorDetail: detail }))
      .toContain("socket hang up");
    for (const status of ["done", "cancelled", "quota_wait", "running"]) {
      expect(queueErrorCell({ id: 4, status, error: "quota:day", errorDetail: detail })).not.toContain("<details");
    }
    // Nothing to show: the category alone, no empty disclosure.
    expect(queueErrorCell({ id: 1, error: "unknown", errorDetail: null })).toBe("erreur inconnue");
    expect(queueErrorCell({ id: 2, error: null, result: "dry-run" })).toBe("résultat : dry-run");
  });
});
