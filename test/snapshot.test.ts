import { describe, expect, test } from "bun:test";
import { createSnapshot, DEFAULT_LIMITS, type InspectLimits } from "../src/snapshot.ts";

// POC budget values, used to port the POC inspection tests.
const limits: InspectLimits = { ...DEFAULT_LIMITS, maxInspections: 12, maxChars: 36_000 };

describe("inspect_repo snapshot", () => {
  test("search is literal and scoped, reads are numbered and confined to known paths", () => {
    const repo = createSnapshot(
      new Map([
        ["a.rs", "Alpha\nBeta\nGamma"],
        ["tests/b.rs", "alpha [a]"],
      ]),
      [],
      limits,
    );
    expect(repo.inspect({})).toMatch(/^a.rs\ntests\/b.rs/);
    expect(repo.inspect({ query: "ALPHA", path: "tests/" })).toMatch(
      /\[1 matches\]\ntests\/b.rs:1: alpha/,
    );
    expect(repo.inspect({ query: "[a]" })).toMatch(/\[1 matches\]\ntests\/b.rs:1:/);
    expect(repo.inspect({ path: "a.rs", start: 2, end: 2 })).toMatch(/^2: Beta\n+\[/);
    for (const path of ["../a.rs", "/etc/passwd", ".git/config", "__proto__"]) {
      expect(repo.inspect({ path })).toContain("unavailable");
    }
    // Explicitly unsafe paths are rejected without consuming the budget;
    // unknown paths go through the normal (traced) flow and match nothing.
    expect(repo.trace.length).toBe(5);
    expect(repo.trace[1]!.files).toEqual(["tests/b.rs"]);
    expect(repo.trace[4]!.files).toEqual([]);
  });

  test("invalid requests are refused without consuming budget", () => {
    const repo = createSnapshot(new Map([["a.rs", "text"]]), [], limits);
    expect(repo.inspect({ query: "x".repeat(500) })).toBe("Invalid inspection request.");
    expect(repo.inspect({ offset: -1 })).toBe("Invalid inspection request.");
    expect(repo.inspect({ start: 0 })).toBe("Invalid inspection request.");
    expect(repo.inspect({ start: 5, end: 2 })).toBe("Invalid inspection request.");
    expect(repo.trace.length).toBe(0);
  });

  test("inspections enforce both limits even with repeated calls", () => {
    const repo = createSnapshot(new Map([["a.rs", "text"]]), [], limits);
    for (let i = 0; i < 12; i++) repo.inspect({});
    expect(repo.inspect({ path: "a.rs" })).toMatch(/limit reached/);
    expect(repo.trace.length).toBe(12);
    const large = createSnapshot(new Map([["a.rs", "x".repeat(10_000)]]), [], limits);
    for (let i = 0; i < 8; i++) large.inspect({ path: "a.rs" });
    expect(large.trace.reduce((n, entry) => n + entry.chars, 0)).toBe(36_000);
    expect(large.inspect({ query: "x" })).toMatch(/limit reached/);
  });

  test("search prioritizes changed references and exposes a usable next offset", () => {
    const files = new Map(
      Array.from({ length: 24 }, (_, index) => [
        `src/file-${String(index).padStart(2, "0")}.rs`,
        `${"x".repeat(220)} observation ${"y".repeat(220)}`,
      ]),
    );
    files.set("src/changed.rs", `${"x".repeat(220)} .observation ${"y".repeat(220)}`);
    const repo = createSnapshot(files, ["src/changed.rs"], limits);
    const first = repo.inspect({ query: "observation" });
    const next = repo.trace[0]!.next ?? 0;
    expect(next).toBeGreaterThan(0);
    expect(repo.trace[0]!.files[0]).toBe("src/changed.rs");
    expect(first).toMatch(/next offset=\d+/);
    const second = repo.inspect({ query: "observation", offset: next });
    expect(repo.trace[1]!.request.offset).toBe(next);
    expect(second).not.toContain("src/changed.rs:1:");
  });

  test("reads are capped at 100 lines and point to the next start", () => {
    const text = Array.from({ length: 250 }, (_, i) => `line ${i + 1}`).join("\n");
    const repo = createSnapshot(new Map([["big.ts", text]]), [], limits);
    const first = repo.inspect({ path: "big.ts", start: 1, end: 250 });
    expect(first).toContain("[Truncated, next start=101]");
    expect(first).toContain("100: line 100");
    expect(first).not.toContain("101: line 101");
    const second = repo.inspect({ path: "big.ts", start: 101, end: 250 });
    expect(second).toContain("101: line 101");
  });
});
