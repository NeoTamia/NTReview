import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { entryFromReport } from "../src/dashboard/types.ts";
import type { ReviewDetail } from "../src/dashboard/types.ts";
import type { ReviewReport } from "../src/pipeline.ts";

type RenderDetail = (detail: ReviewDetail, quotas: null) => void;

async function loadRenderDetail(): Promise<{
  renderDetail: RenderDetail;
  queueErrorLabel: (code: string) => string;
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
    `${script.slice(0, boot)}\nreturn { renderDetail, queueErrorLabel };`,
  );
  const { renderDetail, queueErrorLabel } = factory(
    documentStub,
    windowStub,
    { hash: "" },
    { replaceState: () => {} },
    () => { throw new Error("Unexpected fetch"); },
  ) as { renderDetail: RenderDetail; queueErrorLabel: (code: string) => string };
  return { renderDetail, queueErrorLabel, main };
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
