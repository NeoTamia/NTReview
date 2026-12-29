// Bot author detection for pull request events.
//
// Known dependency-update bots and CI bots are skipped for automatic reviews
// to save model quota. A comment is posted instead, inviting a human to
// trigger a review manually with /review if desired.

/** Known bot login patterns (lowercase, matched against the PR author login). */
const BOT_PATTERNS = [
  /\[bot\]$/,           // Any GitHub App bot: renovate[bot], dependabot[bot], etc.
  /^renovate$/,
  /^dependabot$/,
  /^github-actions$/,
  /^dependabot-preview$/,
  /^greenkeeper$/,
  /^pyup-bot$/,
  /^snyk-bot$/,
  /^allcontributors$/,
  /^imgbot$/,
  /^codecov$/,
  /^sonarcloud$/,
  /^pull\[bot\]$/,
];

/**
 * Check if a GitHub login belongs to a bot.
 * Matches both the login pattern and the GitHub user type field.
 */
export function isBotAuthor(login: string | undefined, userType: string | undefined): boolean {
  if (userType === "Bot") return true;
  if (!login) return false;
  const lower = login.toLowerCase();
  return BOT_PATTERNS.some((pattern) => pattern.test(lower));
}

/**
 * Extract author info from a pull_request webhook payload.
 * Returns null when the payload doesn't have the expected shape.
 */
export function extractPrAuthor(payload: unknown): { login: string; type: string } | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Record<string, unknown>;
  const pr = record.pull_request as Record<string, unknown> | undefined;
  const user = pr?.user as Record<string, unknown> | undefined;
  const login = user?.login;
  const type = user?.type;
  if (typeof login !== "string") return null;
  return { login, type: typeof type === "string" ? type : "User" };
}

/** Comment posted on bot PRs instead of an automatic review. */
export const BOT_PR_COMMENT = `This PR was opened by a bot, so automatic review is skipped to save quota.

Dependency updates are still checked for known CVEs via OSV.dev when you trigger a review manually.

To review this PR, comment \`/review\` or \`/review deep\`.`;
