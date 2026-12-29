import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  errorCommentBody,
  SqliteErrorCommentStore,
} from "../src/github/error-comment.ts";

let tmpDir: string;
let db: Database;
let store: SqliteErrorCommentStore;

function setup() {
  tmpDir = mkdtempSync(join(tmpdir(), "ntreview-error-test-"));
  db = new Database(join(tmpDir, "test.db"));
  store = new SqliteErrorCommentStore(db);
}

afterEach(() => {
  db?.close();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe("errorCommentBody", () => {
  test("includes the category label and code", () => {
    const body = errorCommentBody("diff_too_large", "a".repeat(40));
    expect(body).toContain("NTReview");
    expect(body).toContain("diff_too_large");
    expect(body).toContain("too large");
  });

  test("includes a shortened head SHA", () => {
    const sha = "f0bd258b8d2e92a47d453281742af8891dc8dce8";
    const body = errorCommentBody("session_timeout", sha);
    expect(body).toContain("f0bd258");
    expect(body).not.toContain(sha);
  });

  test("handles invalid SHA gracefully", () => {
    const body = errorCommentBody("unknown", "not-a-sha");
    expect(body).toContain("unknown");
  });

  test("includes dashboard link when provided", () => {
    const body = errorCommentBody("network", "a".repeat(40), "https://ntreview.localhost");
    expect(body).toContain("https://ntreview.localhost");
    expect(body).toContain("dashboard");
  });

  test("omits dashboard link when not provided", () => {
    const body = errorCommentBody("network", "a".repeat(40));
    expect(body).not.toContain("dashboard");
  });

  test("falls back to unknown label for unrecognized categories", () => {
    const body = errorCommentBody("some_new_error", "a".repeat(40));
    expect(body).toContain("some_new_error");
    expect(body).toContain("unknown");
  });

  test("mentions manual retry", () => {
    const body = errorCommentBody("diff_too_large", "a".repeat(40));
    expect(body).toContain("/review");
  });

  test("has labels for all known categories", () => {
    const categories = [
      "diff_too_large", "session_timeout", "review_deadline",
      "invalid_submission", "missing_submission", "invalid_verdict",
      "model_stopped", "repo_config", "vibe_acp", "acp_protocol",
      "terminal", "quota_exhausted", "git", "filesystem", "parse_error",
      "network", "http_5xx", "http_4xx", "github_auth", "github_not_found",
      "rate_limit", "timeout", "review_failed", "unknown",
    ];
    for (const cat of categories) {
      const body = errorCommentBody(cat, "a".repeat(40));
      expect(body).toContain(cat);
      // Should not fall back to "unknown" for known categories
      if (cat !== "unknown") {
        expect(body).not.toContain("An unknown error occurred");
      }
    }
  });
});

describe("SqliteErrorCommentStore", () => {
  test("stores and retrieves comment IDs", () => {
    setup();
    expect(store.get("owner/repo", 1)).toBeNull();
    store.set("owner/repo", 1, 12345);
    expect(store.get("owner/repo", 1)).toBe(12345);
  });

  test("updates existing entries on conflict", () => {
    setup();
    store.set("owner/repo", 1, 111);
    store.set("owner/repo", 1, 222);
    expect(store.get("owner/repo", 1)).toBe(222);
  });

  test("separates entries by repo and PR number", () => {
    setup();
    store.set("owner/repo-a", 1, 111);
    store.set("owner/repo-b", 1, 222);
    store.set("owner/repo-a", 2, 333);
    expect(store.get("owner/repo-a", 1)).toBe(111);
    expect(store.get("owner/repo-b", 1)).toBe(222);
    expect(store.get("owner/repo-a", 2)).toBe(333);
  });

  test("deletes entries", () => {
    setup();
    store.set("owner/repo", 1, 12345);
    store.delete("owner/repo", 1);
    expect(store.get("owner/repo", 1)).toBeNull();
  });

  test("delete is a no-op for missing entries", () => {
    setup();
    store.delete("owner/repo", 99);
    expect(store.get("owner/repo", 99)).toBeNull();
  });

  test("persists across store instances (same database)", () => {
    setup();
    store.set("owner/repo", 1, 12345);
    const store2 = new SqliteErrorCommentStore(db);
    expect(store2.get("owner/repo", 1)).toBe(12345);
  });
});
