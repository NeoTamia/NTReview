import { describe, expect, test } from "bun:test";
import { BOT_PR_COMMENT, extractPrAuthor, isBotAuthor } from "../src/github/bot-detector.ts";

describe("isBotAuthor", () => {
  test("detects GitHub App bots by [bot] suffix", () => {
    expect(isBotAuthor("renovate[bot]", "User")).toBe(true);
    expect(isBotAuthor("dependabot[bot]", "User")).toBe(true);
    expect(isBotAuthor("github-actions[bot]", "User")).toBe(true);
    expect(isBotAuthor("any-app[bot]", "User")).toBe(true);
  });

  test("detects bots by user type", () => {
    expect(isBotAuthor("some-bot", "Bot")).toBe(true);
    expect(isBotAuthor("renovate", "Bot")).toBe(true);
  });

  test("detects known bot logins without [bot] suffix", () => {
    expect(isBotAuthor("renovate", "User")).toBe(true);
    expect(isBotAuthor("dependabot", "User")).toBe(true);
    expect(isBotAuthor("github-actions", "User")).toBe(true);
    expect(isBotAuthor("greenkeeper", "User")).toBe(true);
    expect(isBotAuthor("snyk-bot", "User")).toBe(true);
    expect(isBotAuthor("allcontributors", "User")).toBe(true);
    expect(isBotAuthor("imgbot", "User")).toBe(true);
    expect(isBotAuthor("codecov", "User")).toBe(true);
    expect(isBotAuthor("sonarcloud", "User")).toBe(true);
  });

  test("is case-insensitive", () => {
    expect(isBotAuthor("Renovate[Bot]", "User")).toBe(true);
    expect(isBotAuthor("DEPENDABOT", "User")).toBe(true);
  });

  test("does not flag human users", () => {
    expect(isBotAuthor("alwyn974", "User")).toBe(false);
    expect(isBotAuthor("octocat", "User")).toBe(false);
    expect(isBotAuthor("john-doe", "User")).toBe(false);
    expect(isBotAuthor(undefined, "User")).toBe(false);
    expect(isBotAuthor(undefined, undefined)).toBe(false);
  });

  test("does not flag humans with bot-like names", () => {
    expect(isBotAuthor("robot-framework", "User")).toBe(false);
    expect(isBotAuthor("botany-enthusiast", "User")).toBe(false);
  });
});

describe("extractPrAuthor", () => {
  test("extracts login and type from a PR payload", () => {
    const payload = {
      pull_request: {
        user: { login: "renovate[bot]", type: "Bot" },
      },
    };
    const author = extractPrAuthor(payload);
    expect(author).toEqual({ login: "renovate[bot]", type: "Bot" });
  });

  test("defaults type to User when missing", () => {
    const payload = {
      pull_request: {
        user: { login: "alwyn974" },
      },
    };
    const author = extractPrAuthor(payload);
    expect(author).toEqual({ login: "alwyn974", type: "User" });
  });

  test("returns null for malformed payloads", () => {
    expect(extractPrAuthor(null)).toBeNull();
    expect(extractPrAuthor({})).toBeNull();
    expect(extractPrAuthor({ pull_request: {} })).toBeNull();
    expect(extractPrAuthor({ pull_request: { user: {} } })).toBeNull();
    expect(extractPrAuthor("string")).toBeNull();
  });
});

describe("BOT_PR_COMMENT", () => {
  test("mentions the manual trigger command", () => {
    expect(BOT_PR_COMMENT).toContain("/review");
  });

  test("explains why auto-review was skipped", () => {
    expect(BOT_PR_COMMENT.toLowerCase()).toContain("bot");
    expect(BOT_PR_COMMENT.toLowerCase()).toContain("skip");
  });
});
