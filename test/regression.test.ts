import { expect, test } from "bun:test";
import { buildChildEnv } from "../src/acp.ts";
import { relatedTestExcerpts } from "../src/evidence.ts";
import { diffRevisions, parseDiff, readSnapshot } from "../src/git.ts";
import { runReview } from "../src/pipeline.ts";
import { FakeProvider, LIMITS_BASE, LIMITS_HEAD, makeRepo, VALID_FINDING } from "./helpers.ts";

test("diff anchors preserve UTF-8, tabs and spaces in Git paths", async () => {
  const paths = ["foo bar.ts", "café.ts", 'foo\t"bar.ts'];
  const { dir, base, head } = await makeRepo(
    { old: "a" },
    Object.fromEntries(paths.map((p) => [p, "b\n"])),
  );
  const parsed = parseDiff((await diffRevisions(dir, base, head)).text);
  for (const path of paths) expect(parsed.anchors.has(path + ":1")).toBe(true);
  const small = await readSnapshot(dir, head, { maxTotalBytes: 3 });
  expect(small.files.size).toBe(1);
  expect(small.bytes).toBe(2);
});

test("Rust unit tests are also found in production modules", () => {
  const files = new Map([["src/config.rs", "#[test]\nfn config_test() { assert!(config()); }"]]);
  expect(relatedTestExcerpts(files, "+fn config() { true }", ["src/config.rs"])[0]?.name).toBe(
    "config_test",
  );
});

test("an ambiguous verifier response cannot produce a confirmed finding", async () => {
  const { dir, base, head } = await makeRepo(LIMITS_BASE, LIMITS_HEAD);
  const verdict = { file: VALID_FINDING.file, line: 2, reason: "checked" };
  const provider = new FakeProvider({
    review: () => [VALID_FINDING],
    verify: () => [
      { ...verdict, verdict: "reject" },
      { ...verdict, verdict: "confirm" },
    ],
  });
  const result = await runReview({ repo: dir, base, head, providerFactory: () => provider });
  expect(result.status).toBe("error");
  expect(result.findings).toEqual([]);
});

test("an oversized file is omitted, not marked reviewed, and the review continues", async () => {
  const { dir, base, head } = await makeRepo({ old: "a" }, { large: "a".repeat(400001), ok: "fine\n" });
  const provider = new FakeProvider();
  const result = await runReview({ repo: dir, base, head, providerFactory: () => provider });
  // The oversized file is listed in diff.oversized, not reviewed, but the
  // review continues with the remaining file.
  expect(result.status).toBe("ok");
  expect(result.diff.oversized).toEqual(["large"]);
  expect(result.diff.truncated).toBe(false);
});

test("the Vibe child has no environment credentials or unapproved model", () => {
  const env = buildChildEnv("deepseek-v4-1-flash-1017");
  for (const key of [
    "MISTRAL_API_KEY",
    "GITHUB_TOKEN",
    "NTREVIEW_GITHUB_PRIVATE_KEY",
    "NTREVIEW_WEBHOOK_SECRET",
  ]) {
    expect(env[key]).toBeUndefined();
  }
  expect(env.VIBE_ENABLE_AUTO_APPROVE).toBe("false");
  expect(env.VIBE_ENABLE_SUBAGENTS).toBe("false");
  expect(() => buildChildEnv("other")).toThrow("Unsupported Vibe model");
});

test("changed files remain inspectable when other files fill the budget", async () => {
  const { dir, head } = await makeRepo({ a: "a" }, { a: "a", z: "z" });
  const snapshot = await readSnapshot(dir, head, { maxFiles: 1, prioritize: ["z"] });
  expect([...snapshot.files.keys()]).toEqual(["z"]);
});
