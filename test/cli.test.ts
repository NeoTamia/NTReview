import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { dashboardListenHost, main, summarize } from "../src/cli.ts";
import { runReview } from "../src/pipeline.ts";
import { FakeProvider, LIMITS_BASE, LIMITS_HEAD, makeRepo, VALID_FINDING } from "./helpers.ts";

function io() {
  let out = "";
  let err = "";
  return {
    stdout: (text: string) => {
      out += text;
    },
    stderr: (text: string) => {
      err += text;
    },
    out: () => out,
    err: () => err,
  };
}

describe("CLI review", () => {
  test("prints the JSON report on stdout and exits 0 when ok", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const streams = io();
    const code = await main(["review", "--repo", dir, "--base", base, "--head", head], {
      providerFactory: (mode) =>
        new FakeProvider(
          mode === "review"
            ? {
                review: () => [VALID_FINDING],
              }
            : {
                verify: (req) => [
                  {
                    file: req.finding!.file,
                    line: req.finding!.line,
                    verdict: "confirm",
                    evidence: "direct",
                    reason: "reproduced",
                  },
                ],
              },
        ),
      stdout: streams.stdout,
      stderr: streams.stderr,
    });
    expect(code).toBe(0);
    const report = JSON.parse(streams.out()) as { status: string; findings: unknown[] };
    expect(report.status).toBe("ok");
    expect(report.findings).toHaveLength(1);
    expect(streams.err()).toContain("status: ok");
    expect(streams.err()).toContain("finding: src/limits.ts:2");
  });

  test("exits 1 with an error status when the review fails", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const streams = io();
    const code = await main(["review", "--repo", dir, "--base", base, "--head", head], {
      providerFactory: () => new FakeProvider({ review: () => new Error("boom") }),
      stdout: streams.stdout,
      stderr: streams.stderr,
    });
    expect(code).toBe(1);
    const report = JSON.parse(streams.out()) as {
      status: string;
      error: string;
      findings: unknown[];
    };
    expect(report.status).toBe("error");
    expect(report.error).toContain("boom");
    expect(report.findings).toEqual([]);
    expect(streams.err()).toContain("error:");
  });

  test("writes the report to --out instead of stdout", async () => {
    const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
    const outFile = join(dir, "report.json");
    const streams = io();
    const code = await main(
      ["review", "--repo", dir, "--base", base, "--head", head, "--out", outFile],
      {
        providerFactory: () => new FakeProvider({ review: () => [] }),
        stdout: streams.stdout,
        stderr: streams.stderr,
      },
    );
    expect(code).toBe(0);
    expect(streams.out()).toBe("");
    const report = JSON.parse(await readFile(outFile, "utf8")) as { status: string };
    expect(report.status).toBe("ok");
  });

  test("rejects missing flags and bad numbers with exit 2", async () => {
    const streams = io();
    expect(await main(["review"], { stderr: streams.stderr })).toBe(2);
    expect(streams.err()).toContain("--repo");
    const streams2 = io();
    expect(
      await main(["review", "--repo", "x", "--base", "a", "--head", "b", "--max-findings", "0"], {
        stderr: streams2.stderr,
      }),
    ).toBe(2);
    expect(streams2.err()).toContain("positive integer");
  });

  test("prints usage with exit 0 for --help", async () => {
    const streams = io();
    expect(await main(["--help"], { stderr: streams.stderr })).toBe(0);
    expect(streams.err()).toContain("Usage:");
  });
});

test("--deep requests both reviewers and accepts no value", async () => {
  const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
  const streams = io();
  const provider = new FakeProvider();
  const deps = { ...streams, providerFactory: () => provider };
  const args = ["review", "--repo", dir, "--base", base, "--head", head];
  expect(await main([...args, "--deep=false"], deps)).toBe(2);
  expect(await main([...args, "--deep"], deps)).toBe(0);
  expect(provider.requests.map((r) => r.model)).toEqual([
    "mistral-5-0-flash",
    "deepseek-v4-1-flash-1017",
  ]);
  expect(JSON.parse(streams.out()).review.routing.secondPass).toBe("manual");
});

test("the summary says that the base branch moved, and whether that was reviewed", async () => {
  const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
  const report = await runReview({ repo: dir, base, head, providerFactory: () => new FakeProvider() });
  expect(summarize(report)).not.toContain("base branch");
  const incremental = {
    previousHead: "a".repeat(40), reusedFiles: [], carriedFindings: 0, baseChanges: { count: 3, files: ["x"] },
  };
  expect(summarize({ ...report, incremental: { ...incremental, mode: "incremental" } }))
    .toContain("base branch: 3 other file(s) changed since aaaaaaaaaaaa, reused files not read again against them");
  expect(summarize({ ...report, incremental: { ...incremental, mode: "full", reason: "base_moved" } }))
    .toContain("base branch: 3 other file(s) changed since aaaaaaaaaaaa, full review");
});

describe("dashboard listen address", () => {
  test("stays on loopback outside a container", () => {
    expect(dashboardListenHost({}, {})).toEqual({ host: "127.0.0.1" });
    expect(dashboardListenHost({ host: "::1" }, {})).toEqual({ host: "::1" });
  });

  test("refuses a non-loopback host, even in a container", () => {
    expect(dashboardListenHost({ host: "0.0.0.0" }, {})).toHaveProperty("error");
    expect(dashboardListenHost({ host: "0.0.0.0" }, { NTREVIEW_CONTAINER: "1" })).toHaveProperty("error");
  });

  test("listens on every interface of the container network namespace only when NTREVIEW_CONTAINER=1", () => {
    expect(dashboardListenHost({}, { NTREVIEW_CONTAINER: "1" })).toEqual({ host: "0.0.0.0" });
    expect(dashboardListenHost({}, { NTREVIEW_CONTAINER: "true" })).toEqual({ host: "127.0.0.1" });
  });
});
