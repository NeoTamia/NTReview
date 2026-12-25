import { afterAll } from "bun:test";
// Shared test helpers: a real temporary Git repository and a fake provider.
// Everything runs offline; no live model is ever called from the tests.
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
  ProviderSessionRequest,
  ProviderSessionResult,
  ReviewProvider,
} from "../src/provider.ts";

const repos: string[] = [];
afterAll(async () => {
  for (const dir of repos) await rm(dir, { recursive: true, force: true });
});

export function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
}

/**
 * Build a real Git repository with two commits: `base` files then `head`
 * files (files absent from `head` are deleted). Returns the directory and
 * both commit SHAs.
 */
export async function makeRepo(
  base: Record<string, string | Buffer>,
  head: Record<string, string | Buffer>,
): Promise<{ dir: string; base: string; head: string }> {
  const dir = await mkdtemp(join(tmpdir(), "ntreview-repo-"));
  repos.push(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "ntreview@example.com");
  git(dir, "config", "user.name", "NTReview Test");
  const write = async (files: Record<string, string | Buffer>) => {
    for (const entry of await readdir(dir)) {
      if (entry !== ".git") await rm(join(dir, entry), { recursive: true, force: true });
    }
    for (const [path, content] of Object.entries(files)) {
      const full = join(dir, path);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, content);
    }
  };
  await write(base);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", "base");
  const baseSha = git(dir, "rev-parse", "HEAD").trim();
  await write(head);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", "head");
  const headSha = git(dir, "rev-parse", "HEAD").trim();
  return { dir, base: baseSha, head: headSha };
}

/** Commit changes on top of the current head; null deletes a file. */
export async function commit(dir: string, files: Record<string, string | null>): Promise<string> {
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    if (content === null) await rm(full, { force: true });
    else {
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, content);
    }
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", "change");
  return git(dir, "rev-parse", "HEAD").trim();
}

export interface FakeBehavior {
  review?: (req: ProviderSessionRequest) => unknown[] | Error;
  verify?: (req: ProviderSessionRequest) => unknown[] | Error;
  onSession?: (req: ProviderSessionRequest) => void | Promise<void>;
  /** Sandboxed runs the session reports (verify mode). */
  runs?: (req: ProviderSessionRequest) => unknown[];
}

/** Offline provider: returns canned submissions or throws a canned error. */
export class FakeProvider implements ReviewProvider {
  readonly id = "fake";
  readonly requests: ProviderSessionRequest[] = [];

  constructor(private readonly behavior: FakeBehavior = {}) {}

  async runSession(req: ProviderSessionRequest): Promise<ProviderSessionResult> {
    this.requests.push(req);
    await this.behavior.onSession?.(req);
    if (req.signal.aborted) throw new Error("session aborted");
    const out = req.mode === "review" ? this.behavior.review?.(req) : this.behavior.verify?.(req);
    // Like the MCP server, the runs are recorded in the session directory.
    const runs = this.behavior.runs?.(req);
    if (runs?.length) await appendFile(join(req.workDir, "runs.jsonl"), runs.map((r) => JSON.stringify(r) + "\n").join(""));
    if (out instanceof Error) throw out;
    return { model: req.model, submissions: out ?? [], trace: [], ...(runs ? { runs } : {}) };
  }
}

/** The classic off-by-one fixture: head rejects the last available seat. */
export const LIMITS_BASE = {
  "src/limits.ts":
    "export function canInvite(current: number, limit: number) {\n  return current + 1 <= limit;\n}\n",
  "src/limits.test.ts":
    'import { test, expect } from "bun:test";\nimport { canInvite } from "./limits";\n\ntest("canInvite current at limit minus one is allowed", () => {\n  expect(canInvite(3, 5)).toBe(true);\n});\n',
  "README.md": "# Demo\n",
};

export const LIMITS_HEAD = {
  ...LIMITS_BASE,
  "src/limits.ts":
    "export function canInvite(current: number, limit: number) {\n  return current + 1 < limit;\n}\n",
};

export const VALID_FINDING = {
  file: "src/limits.ts",
  line: 2,
  problem: "Rejects the last available seat",
  example: "canInvite(4, 5) returns false although one seat is free",
  suggestion: "Restore current + 1 <= limit",
};
