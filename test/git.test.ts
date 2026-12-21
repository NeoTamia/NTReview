import { describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { diffRevisions, listTree, parseDiff, readSnapshot, resolveRevision } from "../src/git.ts";
import { git, makeRepo } from "./helpers.ts";

const BASE = {
  "src/limits.ts":
    "export function canInvite(current: number, limit: number) {\n  return current + 1 <= limit;\n}\n",
  "README.md": "# Demo\n",
  "gone.txt": "removed in head\n",
};

const HEAD = {
  "src/limits.ts":
    "export function canInvite(current: number, limit: number) {\n  return current + 1 < limit;\n}\n",
  "README.md": "# Demo\n",
  "src/new.ts": "export const added = 1;\nexport const two = 2;\n",
};

describe("resolveRevision", () => {
  test("resolves commits and rejects option-like or unknown revisions", async () => {
    const { dir, base, head } = await makeRepo(BASE, HEAD);
    expect(await resolveRevision(dir, "HEAD")).toBe(head);
    expect(await resolveRevision(dir, base.slice(0, 8))).toBe(base);
    expect(await resolveRevision(dir, "main")).toBe(head);
    await expect(resolveRevision(dir, "--help")).rejects.toThrow(/Invalid revision/);
    await expect(resolveRevision(dir, "does-not-exist")).rejects.toThrow(/Cannot resolve/);
  });
});

describe("parseDiff", () => {
  test("anchors only added lines of the new side, across files and hunks", async () => {
    const { dir, base, head } = await makeRepo(BASE, HEAD);
    const diff = await diffRevisions(dir, base, head);
    expect(diff.truncated).toBe(false);
    const parsed = parseDiff(diff.text);
    // gone.txt is deleted: its +++ is /dev/null, so it is not a new-side file.
    expect([...parsed.files].sort()).toEqual(["src/limits.ts", "src/new.ts"]);
    expect(parsed.anchors.has("src/limits.ts:2")).toBe(true);
    expect(parsed.anchors.has("src/limits.ts:1")).toBe(false);
    expect(parsed.anchors.has("src/limits.ts:3")).toBe(false);
    expect(parsed.anchors.has("src/new.ts:1")).toBe(true);
    expect(parsed.anchors.has("src/new.ts:2")).toBe(true);
    expect(parsed.anchors.has("gone.txt:1")).toBe(false);
    expect(parsed.addedLines).toBe(3);
  });

  test("does not mistake an added line starting with ++ for a header", () => {
    const diff = [
      "diff --git a/c.c b/c.c",
      "index 000..111 100644",
      "--- a/c.c",
      "+++ b/c.c",
      "@@ -1,2 +1,3 @@",
      " int a;",
      "+++counter;",
      "+++other;",
      " int b;",
    ].join("\n");
    const parsed = parseDiff(diff);
    expect(parsed.files).toEqual(["c.c"]);
    expect(parsed.anchors.has("c.c:2")).toBe(true);
    expect(parsed.anchors.has("c.c:3")).toBe(true);
    expect(parsed.anchors.has("c.c:1")).toBe(false);
    expect(parsed.addedLines).toBe(2);
  });
});

describe("readSnapshot", () => {
  test("reads the pinned revision, never the working tree", async () => {
    const { dir, head } = await makeRepo(BASE, HEAD);
    await writeFile(join(dir, "src/limits.ts"), "tampered\n");
    await rm(join(dir, "README.md"));
    const snapshot = await readSnapshot(dir, head);
    expect(snapshot.files.get("src/limits.ts")).toContain("current + 1 < limit");
    expect(snapshot.files.get("README.md")).toBe("# Demo\n");
    expect(snapshot.files.has("gone.txt")).toBe(false);
    expect(snapshot.skipped).toEqual([]);
    // The repository itself is untouched.
    expect(git(dir, "status", "--porcelain")).toContain(" M src/limits.ts");
  });

  test("skips binary and oversized files with a reason", async () => {
    const binary = Buffer.concat([Buffer.from("abc"), Buffer.from([0, 1, 2]), Buffer.from("def")]);
    const { dir, head } = await makeRepo(
      { "bin.dat": binary, "big.txt": "x".repeat(100), "ok.txt": "small\n" },
      { "bin.dat": binary, "big.txt": "x".repeat(100), "ok.txt": "small\n" },
    );
    const snapshot = await readSnapshot(dir, head, { maxFileBytes: 50 });
    expect(snapshot.files.get("ok.txt")).toBe("small\n");
    expect(snapshot.files.has("bin.dat")).toBe(false);
    expect(snapshot.files.has("big.txt")).toBe(false);
    const reasons = Object.fromEntries(snapshot.skipped.map((s) => [s.path, s.reason]));
    expect(reasons["bin.dat"]).toBe("binary file");
    expect(reasons["big.txt"]).toContain("larger than 50 bytes");
  });

  test("listTree reports blob sizes without reading contents", async () => {
    const { dir, head } = await makeRepo(BASE, HEAD);
    const entries = await listTree(dir, head);
    const byPath = Object.fromEntries(entries.map((e) => [e.path, e]));
    expect(byPath["README.md"]!.size).toBe(7);
    expect(byPath["src/new.ts"]!.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(entries.every((e) => e.oid.length === 40)).toBe(true);
  });
});
