import { describe, expect, test } from "bun:test";
import { changedFlagContext, relatedTestExcerpts } from "../src/evidence.ts";

const DIFF = [
  "diff --git a/src/limits.ts b/src/limits.ts",
  "--- a/src/limits.ts",
  "+++ b/src/limits.ts",
  "@@ -1,3 +1,3 @@",
  " export function canInvite(current: number, limit: number) {",
  "-  return current + 1 <= limit;",
  "+  return current + 1 < limit;",
  " }",
].join("\n");

describe("relatedTestExcerpts", () => {
  test("selects the test whose name overlaps the added lines", () => {
    const files = new Map([
      [
        "src/limits.ts",
        "export function canInvite(current: number, limit: number) {\n  return current + 1 < limit;\n}\n",
      ],
      [
        "src/limits.test.ts",
        'import { test, expect } from "bun:test";\nimport { canInvite } from "./limits";\n\n' +
          'test("canInvite current at limit minus one is allowed", () => {\n  expect(canInvite(3, 5)).toBe(true);\n});\n\n' +
          'test("unrelated helper", () => {\n  expect(1).toBe(1);\n});\n',
      ],
      ["README.md", "# Demo\n"],
    ]);
    const excerpts = relatedTestExcerpts(files, DIFF, ["src/limits.ts"]);
    expect(excerpts.length).toBeGreaterThan(0);
    expect(excerpts[0]!.file).toBe("src/limits.test.ts");
    expect(excerpts[0]!.name).toContain("current");
    expect(excerpts[0]!.line).toBe(4);
    expect(excerpts[0]!.body).toContain("canInvite(3, 5)");
    // The unrelated test scores zero and is not selected.
    expect(excerpts.some((e) => e.name === "unrelated helper")).toBe(false);
  });

  test("bonuses changed test files and linked symbols", () => {
    const files = new Map([
      ["src/a.ts", "export const alpha = 1;\n"],
      ["src/b.ts", "export const beta = 2;\n"],
      ["tests/a.test.ts", 'test("alpha stays stable", () => {\n  expect(alpha).toBe(1);\n});\n'],
      ["tests/b.test.ts", 'test("beta stays stable", () => {\n  expect(beta).toBe(2);\n});\n'],
    ]);
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1 @@",
      "-export const alpha = 1;",
      "+export const alpha = 2;",
      "diff --git a/tests/b.test.ts b/tests/b.test.ts",
      "--- a/tests/b.test.ts",
      "+++ b/tests/b.test.ts",
      "@@ -1 +1 @@",
      '-test("beta stays stable", () => {',
      '+test("beta stays stable indeed", () => {',
    ].join("\n");
    const excerpts = relatedTestExcerpts(files, diff, ["src/a.ts", "tests/b.test.ts"]);
    expect(excerpts.length).toBeGreaterThan(0);
    // The changed test file wins over the merely linked one.
    expect(excerpts[0]!.file).toBe("tests/b.test.ts");
  });

  test("extracts Rust #[test] functions", () => {
    const files = new Map([
      ["src/config.rs", "pub fn load() -> Config {\n    Config::default()\n}\n"],
      [
        "tests/cli.rs",
        "#[test]\nfn load_returns_default_config() {\n    assert!(load().is_default());\n}\n",
      ],
    ]);
    const diff = [
      "diff --git a/src/config.rs b/src/config.rs",
      "--- a/src/config.rs",
      "+++ b/src/config.rs",
      "@@ -1,3 +1,3 @@",
      " pub fn load() -> Config {",
      "-    Config::default()",
      "+    Config::custom()",
      " }",
    ].join("\n");
    const excerpts = relatedTestExcerpts(files, diff, ["src/config.rs"]);
    expect(excerpts).toHaveLength(1);
    expect(excerpts[0]!.name).toBe("load_returns_default_config");
    expect(excerpts[0]!.body).toContain("#[test]");
  });

  test("returns nothing when no test file exists or the diff adds nothing", () => {
    const files = new Map([["src/a.ts", "export const alpha = 1;\n"]]);
    expect(relatedTestExcerpts(files, DIFF, ["src/a.ts"])).toEqual([]);
    const noAdd =
      "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const alpha = 1;\n+export const alpha = 2;\n";
    expect(
      relatedTestExcerpts(new Map([["src/a.ts", "x"]]), noAdd.replace(/^\+.*$/gm, ""), []),
    ).toEqual([]);
  });
});

test("selects annotated Java and Kotlin tests, including parameterized and backtick names", () => {
  const files = new Map([
    [
      "src/test/java/x/CapacityTests.java",
      "@ParameterizedTest\n@ValueSource(ints = {4,5})\npublic void respectsLimit(int current) { canInvite(current,5); }\n@Test void unrelated() {}",
    ],
    [
      "src/commonTest/kotlin/x/SeatTest.kt",
      "@kotlin.test.Test\nfun `can invite at limit`() { canInvite(4,5) }",
    ],
  ]);
  const result = relatedTestExcerpts(files, DIFF + "\n+canInvite(current, limit)", [
    "src/limits.ts",
  ]);
  expect(result.map((r) => r.name).sort()).toEqual(["can invite at limit", "respectsLimit"]);
  expect(result.find((t) => t.name === "respectsLimit")?.body).not.toContain("unrelated");
});

test("an unchanged caller sharing the diagnostic outranks unrelated changed tests", () => {
  const files = new Map([
    ["src/input.rs", '#[test]\nfn validates_values() { fail("missing required input value"); }'],
    ["tests/app.rs", "#[test]\nfn unrelated() {}"],
  ]);
  const result = relatedTestExcerpts(
    files,
    '+assert_eq!(msg, "missing required input value");',
    ["tests/app.rs"],
    1,
  );
  expect(result[0]?.name).toBe("validates_values");
});

describe("changedFlagContext", () => {
  const files = new Map([
    ["tests/config.rs", "if flags.optional { panic!() }"],
    ["src/config.rs", "if flags.optionalOther { ignore(); }"],
    ["src/feature.rs", "if flags.optional { skip(); }"],
  ]);
  test("finds consumers of a boolean flip in production files only", () => {
    const result = changedFlagContext(files, "-    optional: false,\n+    optional: true,");
    expect(result).toContain("src/feature.rs:1 (optional false → true)");
    expect(result).toContain("skip()");
    expect(result).not.toContain("config.rs");
  });
  test("ignores new flags, renamed fields and unchanged values", () => {
    for (const diff of [
      "+optional: true,",
      "-other: false,\n+optional: true,",
      "-optional: true,\n+optional: true,",
    ]) {
      expect(changedFlagContext(files, diff)).toBe("");
    }
  });
  test("caps references for common fields", () => {
    const files = new Map([["source.js", "if (!opt.enabled) return;\n".repeat(100)]]);
    const result = changedFlagContext(files, "-enabled = true;\n+enabled = false;");
    expect(result.match(/source.js:/g)).toHaveLength(8);
  });
});
