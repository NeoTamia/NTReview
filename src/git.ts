// Read-only Git access. Every function reads objects of pinned revisions
// (rev-parse, diff, ls-tree, cat-file) without checkout, without touching the
// working tree, and without executing any examined code. Revisions are passed
// as separate argv entries (never through a shell) and option-like values are
// rejected before Git sees them.
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Environment of every Git command: the process environment with the C locale,
 * so that stderr stays in English for the queue categories (queue.ts) whatever
 * the host language. Built per call: tests change PATH.
 */
export function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, ...extra, LC_ALL: "C", LANG: "C" };
}

function gitArgs(repo: string, args: string[]): string[] {
  return ["-C", repo, ...args];
}

function assertRevision(rev: string): void {
  if (!rev || rev.startsWith("-") || rev.includes("\n") || rev.includes("\0")) {
    throw new Error(`Invalid revision: ${JSON.stringify(rev)}`);
  }
}

/** Resolve a revision to a full commit SHA, or throw. */
export async function resolveRevision(repo: string, rev: string): Promise<string> {
  assertRevision(rev);
  let stdout: string;
  try {
    const result = await execFileAsync(
      "git",
      gitArgs(repo, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]),
      { maxBuffer: 1024 * 1024, env: gitEnv() },
    );
    stdout = result.stdout;
  } catch {
    throw new Error(`Cannot resolve revision ${JSON.stringify(rev)} in ${repo}`);
  }
  const sha = stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(`Cannot resolve revision ${JSON.stringify(rev)} in ${repo}`);
  }
  return sha;
}

/** The diff cannot be reviewed within the session caps. Never retried. */
export class DiffTooLargeError extends Error {
  readonly code = "diff_too_large";

  constructor(message: string) {
    super(message);
    this.name = "DiffTooLargeError";
  }
}

/**
 * True for a failed Git command: an execFile error ("Command failed: git ...",
 * with the exit code) or a streamed command that exited with an error code.
 */
export function isGitFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const cmd = (error as { cmd?: unknown }).cmd;
  return (typeof cmd === "string" && /^git(\s|$)/.test(cmd)) ||
    /^Command failed: git\b/.test(error.message) ||
    /^git [a-z-]+ exited with code \d+/.test(error.message);
}

export interface DiffResult {
  text: string;
  truncated: boolean;
}

// Only exclusion pathspecs built by repo-config.ts are accepted.
function assertPathspecs(pathspecs: string[]): void {
  for (const spec of pathspecs) {
    if (!/^:\(exclude,glob\)[A-Za-z0-9._@+*?/-]+$/.test(spec)) throw new Error("Invalid pathspec");
  }
}

/** Unified diff between two resolved commits, capped in size. */
export async function diffRevisions(
  repo: string,
  base: string,
  head: string,
  maxChars = 400_000,
  pathspecs: string[] = [],
): Promise<DiffResult> {
  assertRevision(base);
  assertRevision(head);
  assertPathspecs(pathspecs);
  const { stdout } = await execFileAsync(
    "git",
    gitArgs(repo, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      base,
      head,
      "--",
      ...pathspecs,
    ]),
    { maxBuffer: MAX_BUFFER, env: gitEnv() },
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw error;
    throw new DiffTooLargeError(`Diff exceeds the ${MAX_BUFFER} byte read limit`);
  });
  if (stdout.length <= maxChars) return { text: stdout, truncated: false };
  return { text: stdout.slice(0, maxChars), truncated: true };
}

export interface ParsedDiff {
  /** "path:line" for every added line on the new side; the only valid comment anchors. */
  anchors: Set<string>;
  /** New-side paths of the changed files, in diff order. */
  files: string[];
  addedLines: number;
  changes: Map<string, number>;
}

/** Unquote a C-style quoted Git path ("b/pa\\303\\261th"). */
function unquotePath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  // Git octal escapes encode bytes, not Unicode code points.
  const escapes: Record<string, string> = {
    n: "\n",
    t: "\t",
    r: "\r",
    b: "\b",
    a: "\x07",
    f: "\f",
    v: "\v",
  };
  return raw.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\./g, (part) => {
    if (part.length === 2) return escapes[part[1]!] ?? part[1]!;
    return Buffer.from(
      part
        .split("\\")
        .slice(1)
        .map((octal) => parseInt(octal, 8)),
    ).toString("utf8");
  });
}

/**
 * Parse a unified diff and collect the added-line anchors of the new side.
 * Header lines are only recognized outside hunks, so an added line that starts
 * with "++" is not mistaken for a "+++" header.
 */
export function parseDiff(diff: string): ParsedDiff {
  const anchors = new Set<string>();
  const files: string[] = [];
  let file = "";
  let newLine = 0;
  let inHunk = false;
  let addedLines = 0;
  const changes = new Map<string, number>();
  let oldFile = "";
  for (const row of diff.split("\n")) {
    if (row.startsWith("diff --git ")) {
      inHunk = false;
      file = "";
      oldFile = "";
      continue;
    }
    const hunk = row.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLine = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk && row.startsWith("--- ")) {
      oldFile = unquotePath(row.slice(4).replace(/\t$/, "")).replace(/^a\//, "");
      continue;
    }
    if (!inHunk && row.startsWith("+++ ")) {
      const path = unquotePath(row.slice(4).replace(/\t$/, ""));
      file = path === "/dev/null" ? "" : path.replace(/^b\//, "");
      if (file && !files.includes(file)) files.push(file);
      continue;
    }
    if (!inHunk) continue;
    const path = file || oldFile;
    if (path && (row.startsWith("+") || row.startsWith("-")))
      changes.set(path, (changes.get(path) ?? 0) + 1);
    if (!file) continue;
    if (row.startsWith("+")) {
      anchors.add(`${file}:${newLine}`);
      newLine++;
      addedLines++;
    } else if (row.startsWith(" ")) {
      newLine++;
    } else if (row.startsWith("-") || row.startsWith("\\")) {
      // Old-side line or "\ No newline at end of file": no new-side line.
    } else {
      inHunk = false;
    }
  }
  return { anchors, files, addedLines, changes };
}

export interface DiffSection {
  /** New-side path, old-side path of a deletion, "" when the section has no text hunk. */
  path: string;
  text: string;
}

/**
 * Split a unified diff into its file sections. Joining the texts restores the
 * diff exactly. Hunk rows always start with " ", "+", "-" or "\\", so a row
 * starting with "diff --git " is always a header. Only "\n" ends a row: the
 * "m" flag would also stop at a carriage return inside the reviewed code.
 */
export function splitDiff(diff: string): DiffSection[] {
  return diff
    .split(/(?<![^\n])(?=diff --git )/)
    .filter(Boolean)
    .map((text) => {
      const { files, changes } = parseDiff(text);
      return { path: files[0] ?? [...changes.keys()][0] ?? "", text };
    });
}

/** Every path that differs between two commits; a rename lists both names. */
export async function changedPaths(
  repo: string,
  from: string,
  to: string,
  pathspecs: string[] = [],
): Promise<Set<string>> {
  assertRevision(from);
  assertRevision(to);
  assertPathspecs(pathspecs);
  const { stdout } = await execFileAsync(
    "git",
    gitArgs(repo, ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", from, to, "--", ...pathspecs]),
    { maxBuffer: MAX_BUFFER, env: gitEnv() },
  );
  return new Set(stdout.split("\0").filter(Boolean));
}

/**
 * Follow "path:line" anchors from one commit to another. Lines left untouched
 * map to their new number; modified or deleted lines are absent from the map.
 */
export async function survivingLines(
  repo: string,
  from: string,
  to: string,
  anchors: string[],
): Promise<Map<string, string>> {
  assertRevision(from);
  assertRevision(to);
  const byFile = new Map<string, number[]>();
  for (const anchor of anchors) {
    const colon = anchor.lastIndexOf(":");
    const file = anchor.slice(0, colon);
    byFile.set(file, [...(byFile.get(file) ?? []), Number(anchor.slice(colon + 1))]);
  }
  const out = new Map<string, string>();
  for (const [file, lines] of byFile) {
    const { stdout } = await execFileAsync(
      "git",
      ["--literal-pathspecs", ...gitArgs(repo, [
        "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "-U0", from, to, "--", file,
      ])],
      { maxBuffer: MAX_BUFFER, env: gitEnv() },
    );
    const hunks = [...stdout.matchAll(/(?<![^\n])@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/g)].map((m) => ({
      start: Number(m[1]),
      removed: Number(m[2] ?? 1),
      added: Number(m[3] ?? 1),
    }));
    for (const line of lines) {
      if (hunks.some((h) => line >= h.start && line < h.start + h.removed)) continue;
      // A pure insertion (removed = 0) sits after line "start".
      const shift = hunks
        .filter((h) => line > h.start)
        .reduce((sum, h) => sum + h.added - h.removed, 0);
      out.set(`${file}:${line}`, `${file}:${line + shift}`);
    }
  }
  return out;
}

export interface TreeEntry {
  path: string;
  oid: string;
  size: number;
}

/** List blob entries of a commit tree, with sizes, without reading contents. */
export async function listTree(repo: string, sha: string): Promise<TreeEntry[]> {
  assertRevision(sha);
  const { stdout } = await execFileAsync("git", gitArgs(repo, ["ls-tree", "-r", "-l", "-z", sha]), {
    encoding: "buffer",
    maxBuffer: MAX_BUFFER,
    env: gitEnv(),
  });
  const entries: TreeEntry[] = [];
  for (const record of stdout.toString("utf8").split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    // `ls-tree -l` right-aligns the size field with spaces.
    const meta = record.slice(0, tab).split(" ").filter(Boolean);
    if (meta[1] !== "blob" || !meta[2]) continue;
    entries.push({ path: record.slice(tab + 1), oid: meta[2], size: Number(meta[3]) || 0 });
  }
  return entries;
}

export interface SnapshotRead {
  files: Map<string, string>;
  skipped: { path: string; reason: string }[];
  bytes: number;
  /** Number of files left out by the repository ignore list. */
  ignored?: number;
}

export interface SnapshotOptions {
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxFiles?: number;
  prioritize?: string[];
  /** Paths excluded by the repository configuration; never read. */
  exclude?: (path: string) => boolean;
}

/** Minimal buffered reader over a child stdout stream. */
function createReader(stream: NodeJS.ReadableStream) {
  let buffer = Buffer.alloc(0);
  let ended = false;
  let failure: Error | null = null;
  let waiter: (() => void) | null = null;
  const wake = () => {
    const w = waiter;
    waiter = null;
    w?.();
  };
  stream.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    wake();
  });
  stream.on("end", () => {
    ended = true;
    wake();
  });
  stream.on("error", (error: Error) => {
    failure = error;
    ended = true;
    wake();
  });
  async function waitFor(cond: () => boolean): Promise<void> {
    while (!cond()) {
      if (failure) throw failure;
      if (ended) throw new Error("unexpected end of git cat-file output");
      await new Promise<void>((resolve) => {
        waiter = resolve;
      });
    }
  }
  return {
    async readLine(): Promise<string> {
      for (;;) {
        const index = buffer.indexOf(0x0a);
        if (index >= 0) {
          const line = buffer.subarray(0, index).toString("utf8");
          buffer = buffer.subarray(index + 1);
          return line;
        }
        await waitFor(() => buffer.includes(0x0a));
      }
    },
    async readBytes(count: number): Promise<Buffer> {
      await waitFor(() => buffer.length >= count);
      const out = buffer.subarray(0, count);
      buffer = buffer.subarray(count);
      return out;
    },
  };
}

/**
 * Read the text files of a commit into memory through a single
 * `git cat-file --batch` process. Binary blobs, oversized files and files
 * beyond the budget are skipped and reported. Nothing is written to disk and
 * the repository is never modified.
 */
export async function readSnapshot(
  repo: string,
  sha: string,
  options: SnapshotOptions = {},
): Promise<SnapshotRead> {
  const maxFileBytes = options.maxFileBytes ?? 200_000;
  const maxTotalBytes = options.maxTotalBytes ?? 8_000_000;
  const maxFiles = options.maxFiles ?? 3000;
  const listed = await listTree(repo, sha);
  const entries = options.exclude ? listed.filter((e) => !options.exclude!(e.path)) : listed;
  const ignored = listed.length - entries.length;
  const preferred = new Set(options.prioritize);
  if (preferred.size)
    entries.sort((a, b) => Number(preferred.has(b.path)) - Number(preferred.has(a.path)));
  const skipped: { path: string; reason: string }[] = [];
  const candidates: TreeEntry[] = [];
  let budget = maxTotalBytes;
  for (const entry of entries) {
    if (candidates.length >= maxFiles) {
      skipped.push({ path: entry.path, reason: "file limit reached" });
      continue;
    }
    if (entry.size > maxFileBytes) {
      skipped.push({ path: entry.path, reason: `larger than ${maxFileBytes} bytes` });
      continue;
    }
    if (entry.size > budget) {
      skipped.push({ path: entry.path, reason: "snapshot byte budget exhausted" });
      continue;
    }
    candidates.push(entry);
    budget -= entry.size;
  }
  const files = new Map<string, string>();
  if (candidates.length === 0) return { files, skipped, bytes: maxTotalBytes - budget, ignored };

  const child = spawn("git", gitArgs(repo, ["cat-file", "--batch"]), {
    stdio: ["pipe", "pipe", "inherit"],
    env: gitEnv(),
  });
  const reader = createReader(child.stdout!);
  const stdin = child.stdin!;
  const exited = new Promise<never>((_, reject) => {
    child.on("error", (error) => reject(error));
    child.on("exit", (code) => {
      if (code !== 0 && code !== null) reject(new Error(`git cat-file exited with code ${code}`));
    });
  });
  try {
    for (const entry of candidates) {
      stdin.write(entry.oid + "\n");
      const header = await Promise.race([reader.readLine(), exited]);
      const parts = header.split(" ");
      if (parts[1] === "missing" || parts.length < 3) {
        skipped.push({ path: entry.path, reason: "object missing" });
        continue;
      }
      const size = Number(parts[2]);
      if (size !== entry.size) throw new Error("Unexpected Git blob size");
      const content = await Promise.race([reader.readBytes(size + 1), exited]);
      const body = content.subarray(0, size);
      if (body.subarray(0, 8000).includes(0)) {
        skipped.push({ path: entry.path, reason: "binary file" });
        continue;
      }
      files.set(entry.path, body.toString("utf8"));
    }
  } finally {
    stdin.end();
    child.kill();
  }
  return { files, skipped, bytes: maxTotalBytes - budget, ignored };
}
