// Sandboxed execution of the short scripts a verifier writes to reproduce a
// finding, instead of reasoning about it. The code is untrusted twice over: a
// pull request can steer the model that writes it, and it runs against the
// pull request's own files. It never runs in the NTReview process nor in its
// container. A runner on the host starts it in a microVM (Docker Sandboxes,
// `sbx`) or in a gVisor container (Docker with the runsc runtime), with no
// network, no credential, and bounded time, memory and processes. The
// webhook container reaches the runner through a Unix socket and a token.
//
// One sandbox serves one review job (its key): the runs of a verifier read the
// same pull request, and a new job never sees what an earlier one left.
import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

export const RUN_LANGUAGES = ["python", "typescript"] as const;
export type RunLanguage = (typeof RUN_LANGUAGES)[number];

/** Bounds of one run. The verifier is told the first three. */
export const RUN_LIMITS = {
  /** Wall time of the script, in seconds. */
  seconds: 60,
  /** Characters of stdout and of stderr returned to the verifier. */
  outputChars: 4_000,
  /** Runs allowed in one verification session. */
  perSession: 3,
  /** Characters of the script. */
  codeChars: 20_000,
  /** Bytes of the request body: the snapshot files and the script. */
  bodyBytes: 24 * 1024 * 1024,
} as const;

export interface RunRequest {
  /** Review job the run belongs to: one sandbox per key. */
  key: string;
  language: RunLanguage;
  code: string;
  /** Files of the reviewed revision, by repository path. */
  files: Record<string, string>;
}

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export interface SandboxBackend {
  readonly name: string;
  run(request: RunRequest): Promise<RunResult>;
  /** Remove the sandbox of a key, if any. */
  release(key: string): Promise<void>;
  /** Remove sandboxes left by an earlier runner process. */
  cleanStale?(): Promise<void>;
}

/** Extension of the script, written at the root of the copied revision. */
const EXTENSION = { python: "py", typescript: "ts" } as const;

/** Bytes kept of each output stream before it is cut; the rest is drained. */
const KEEP_BYTES = 64 * 1024;

interface Exec {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Run a host command without a shell. Each output keeps its first KEEP_BYTES:
 * a script printing without end cannot fill the runner's memory. Past
 * `timeoutMs` the process is killed and `onTimeout` may stop what it started.
 */
export function execFileCapped(
  command: string,
  args: string[],
  options: { stdin?: NodeJS.ReadableStream; timeoutMs: number; onTimeout?: () => Promise<void> },
): Promise<Exec> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: [options.stdin ? "pipe" : "ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const keep = (into: Buffer[]) => (chunk: Buffer) => {
      const held = into.reduce((n, b) => n + b.length, 0);
      if (held < KEEP_BYTES) into.push(chunk.subarray(0, KEEP_BYTES - held));
    };
    child.stdout!.on("data", keep(out));
    child.stderr!.on("data", keep(err));
    if (options.stdin) {
      // A command that exits before reading all of its input breaks the pipe:
      // an unhandled EPIPE would stop the runner.
      child.stdin!.on("error", () => {});
      options.stdin.on("error", () => child.kill("SIGKILL"));
      options.stdin.pipe(child.stdin!);
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      void options.onTimeout?.().catch(() => {});
    }, options.timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        code: code ?? 137,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut,
      });
    });
  });
}

/** Cut an output to the characters returned to the verifier, saying so. */
export function cutOutput(text: string, max: number = RUN_LIMITS.outputChars): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n[output cut at ${max} characters]`;
}

export interface Staged {
  /** Directory to remove once the run ended; it holds `root`, mode 0700. */
  owner: string;
  /** The copied revision and the script, readable by any user (mode 0755/0644). */
  root: string;
  /** File name of the script, at the root, which no repository file holds. */
  script: string;
}

/**
 * Copy the files and the script into a new host directory. A path that would
 * leave it (absolute, "..", NUL) is skipped: names come from the pull request.
 * The copy is readable by the unprivileged user of a container whatever the
 * umask, inside an owner directory only the runner can enter. A failed copy
 * leaves nothing behind.
 */
export async function stageFiles(request: Pick<RunRequest, "files" | "language" | "code">): Promise<Staged> {
  const owner = await mkdtemp(join(tmpdir(), "ntreview-run-"));
  const root = join(owner, "w");
  try {
    await mkdir(root);
    await chmod(root, 0o755);
    for (const [path, text] of Object.entries(request.files)) {
      if (!path || path.includes("\0") || path.startsWith("/") || path.split(/[\\/]/).includes("..")) continue;
      const target = resolve(root, path);
      if (!target.startsWith(root + sep)) continue;
      await mkdir(dirname(target), { recursive: true });
      for (let dir = dirname(target); dir.startsWith(root + sep); dir = dirname(dir)) await chmod(dir, 0o755);
      await writeFile(target, text);
      await chmod(target, 0o644);
    }
    let script: string;
    do script = `.ntreview-run-${randomBytes(6).toString("hex")}.${EXTENSION[request.language]}`;
    while (Object.hasOwn(request.files, script));
    await writeFile(join(root, script), request.code);
    await chmod(join(root, script), 0o644);
    return { owner, root, script };
  } catch (error) {
    await rm(owner, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Environment of a script in an sbx sandbox: nothing of the sandbox's own,
 * whose credential placeholders (GH_TOKEN and others) a script has no use for.
 */
const SBX_ENV = [
  "env", "-i", "HOME=/home/agent", "LANG=C.UTF-8",
  "PATH=/home/agent/.local/bin:/opt/python/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
];

/** Command that runs the script inside the sandbox, with its own time limit. */
function interpreter(language: RunLanguage, script: string): string[] {
  return language === "python" ? ["python3", script] : ["bun", "run", script];
}

/** Name of the sandbox of a key: a hash, so no key text reaches a command line. */
export function sandboxName(key: string): string {
  return `ntreview-${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}

/**
 * Docker Sandboxes (`sbx`): a microVM per review job, created without a
 * workspace and with every host denied, so the credential proxy of sbx has
 * nowhere to inject a secret. A template adds Bun and common libraries.
 */
export class SbxBackend implements SandboxBackend {
  readonly name = "sbx";
  private readonly ready = new Map<string, Promise<void>>();

  constructor(
    private readonly options: { template?: string; cpus?: number; memory?: string; command?: string } = {},
  ) {}

  private get sbx(): string {
    return this.options.command ?? "sbx";
  }

  private ensure(key: string): Promise<void> {
    let ready = this.ready.get(key);
    if (!ready) {
      const name = sandboxName(key);
      ready = execFileCapped(this.sbx, [
        "create", "shell", "--name", name, "--no-progress",
        "--cpus", String(this.options.cpus ?? 2), "--memory", this.options.memory ?? "2g",
        "--deny-network", "**",
        ...(this.options.template ? ["--template", this.options.template, "--pull", "never"] : []),
      ], { timeoutMs: 180_000 }).then((created) => {
        if (created.code !== 0) throw new Error(`sbx create failed: ${created.stderr.trim().slice(0, 300)}`);
      });
      ready.catch(() => this.ready.delete(key));
      this.ready.set(key, ready);
    }
    return ready;
  }

  async run(request: RunRequest): Promise<RunResult> {
    const started = Date.now();
    await this.ensure(request.key);
    const name = sandboxName(request.key);
    const dir = `/tmp/ntreview/${randomBytes(8).toString("hex")}`;
    const staged = await stageFiles(request);
    try {
      const tar = spawn("tar", ["-C", staged.root, "-cf", "-", "."], { stdio: ["ignore", "pipe", "ignore"] });
      const copied = await execFileCapped(this.sbx, ["exec", "-i", name, "sh", "-c", `mkdir -p ${dir} && tar -xf - -C ${dir}`], {
        stdin: tar.stdout,
        timeoutMs: 120_000,
      });
      if (copied.code !== 0) throw new Error(`copy into the sandbox failed: ${copied.stderr.trim().slice(0, 300)}`);
      const ran = await execFileCapped(this.sbx, [
        "exec", "-w", dir, name, ...SBX_ENV, "timeout", "-k", "5", String(RUN_LIMITS.seconds),
        ...interpreter(request.language, staged.script),
      ], { timeoutMs: (RUN_LIMITS.seconds + 30) * 1000 });
      // Awaited: the runs of a long job must not pile up in the microVM.
      await execFileCapped(this.sbx, ["exec", name, "rm", "-rf", dir], { timeoutMs: 30_000 }).catch(() => {});
      return {
        exitCode: ran.code,
        stdout: ran.stdout,
        stderr: ran.stderr,
        timedOut: ran.timedOut || ran.code === 124 || ran.code === 137,
        durationMs: Date.now() - started,
      };
    } finally {
      await rm(staged.owner, { recursive: true, force: true });
    }
  }

  /**
   * Throws when sbx could not remove it: the runner tries again later. A
   * sandbox that does not exist (a job that ran nothing) is already released.
   */
  async release(key: string): Promise<void> {
    this.ready.delete(key);
    const name = sandboxName(key);
    const removed = await execFileCapped(this.sbx, ["rm", "-f", name], { timeoutMs: 60_000 });
    // Only this message: "container not found" or "volume not found" are still failures.
    if (!removed.timedOut && removed.code !== 0 && removed.stderr.includes(`sandbox '${name}' not found`)) return;
    if (removed.code !== 0 || removed.timedOut) throw new Error(`sbx rm failed: ${removed.stderr.trim().slice(0, 200)}`);
  }

  async cleanStale(): Promise<void> {
    const listed = await execFileCapped(this.sbx, ["ls"], { timeoutMs: 30_000 }).catch(() => null);
    for (const line of listed?.stdout.split("\n") ?? []) {
      const name = line.trim().split(/\s+/)[0] ?? "";
      if (/^ntreview-[0-9a-f]{16}$/.test(name)) {
        await execFileCapped(this.sbx, ["rm", "-f", name], { timeoutMs: 60_000 }).catch(() => {});
      }
    }
  }
}

/**
 * Docker: a new container per run, from an image per language, with no
 * network, a read-only file system, no capability and an unprivileged user,
 * on the runsc runtime (gVisor) unless another is named: runc would share the
 * host kernel with the script. Without gVisor installed, every run fails.
 */
export class DockerBackend implements SandboxBackend {
  readonly name = "docker";

  constructor(
    private readonly options: {
      runtime?: string;
      images?: Partial<Record<RunLanguage, string>>;
      memory?: string;
      cpus?: number;
      command?: string;
    } = {},
  ) {
    if (options.runtime !== undefined && !/^[a-z0-9][a-z0-9_.-]*$/i.test(options.runtime)) {
      throw new Error("the Docker runtime must be a runtime name, such as runsc");
    }
  }

  async run(request: RunRequest): Promise<RunResult> {
    const started = Date.now();
    const staged = await stageFiles(request);
    const name = `ntreview-run-${randomBytes(8).toString("hex")}`;
    const docker = this.options.command ?? "docker";
    const image = this.options.images?.[request.language] ??
      (request.language === "python" ? "python:3.13-slim" : "oven/bun:1-slim");
    try {
      const ran = await execFileCapped(docker, [
        "run", "--rm", "--name", name, "--network", "none", "--read-only",
        "--tmpfs", "/tmp:rw,exec,size=256m", "--env", "HOME=/tmp",
        "--memory", this.options.memory ?? "1g", "--cpus", String(this.options.cpus ?? 1), "--pids-limit", "256",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "65534:65534",
        "--runtime", this.options.runtime ?? "runsc",
        "-v", `${staged.root}:/work:ro`, "-w", "/work",
        image, "timeout", "-k", "5", String(RUN_LIMITS.seconds), ...interpreter(request.language, staged.script),
      ], {
        timeoutMs: (RUN_LIMITS.seconds + 30) * 1000,
        onTimeout: async () => {
          await execFileCapped(docker, ["rm", "-f", name], { timeoutMs: 30_000 });
        },
      });
      return {
        exitCode: ran.code,
        stdout: ran.stdout,
        stderr: ran.stderr,
        timedOut: ran.timedOut || ran.code === 124 || ran.code === 137,
        durationMs: Date.now() - started,
      };
    } finally {
      await rm(staged.owner, { recursive: true, force: true });
    }
  }

  async release(): Promise<void> {
    // Every run had its own container, removed when it ended.
  }
}

/** Validate a run request read from the socket. Returns an error message or null. */
export function checkRunRequest(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return "the body must be an object";
  const { key, language, code, files } = body as Record<string, unknown>;
  if (typeof key !== "string" || !key || key.length > 300) return "key must be a string of 1 to 300 characters";
  if (!RUN_LANGUAGES.includes(language as RunLanguage)) return `language must be one of ${RUN_LANGUAGES.join(", ")}`;
  if (typeof code !== "string" || !code.trim()) return "code must be a non-empty string";
  if (code.length > RUN_LIMITS.codeChars) return `code exceeds ${RUN_LIMITS.codeChars} characters`;
  if (typeof files !== "object" || files === null || Array.isArray(files)) return "files must be an object";
  if (Object.values(files).some((text) => typeof text !== "string")) return "every file must be a string";
  return null;
}

export interface RunnerOptions {
  socket: string;
  token: string;
  backend: SandboxBackend;
  /** Review jobs holding a sandbox at once; a run for one more is refused. */
  maxKeys?: number;
  /** Runs at the same time, across keys. */
  concurrency?: number;
  /** A key unused for this long loses its sandbox. */
  idleMs?: number;
  log?: (line: string) => void;
}

/**
 * Serve runs on a Unix socket (mode 0660): POST /run with a RunRequest, and
 * DELETE /sandbox with { key } once a review job ends. Every request carries
 * the token as a bearer. Runs of one key go one after the other.
 */
export async function startRunner(options: RunnerOptions): Promise<{ stop(): Promise<void> }> {
  const log = options.log ?? (() => {});
  const expected = Buffer.from(`Bearer ${options.token}`);
  const authorized = (req: Request) => {
    const given = Buffer.from(req.headers.get("authorization") ?? "");
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
  const lastUsed = new Map<string, number>();
  const queues = new Map<string, Promise<unknown>>();
  let running = 0;
  const waiting: (() => void)[] = [];
  const limit = options.concurrency ?? 2;
  const slot = async () => {
    if (running >= limit) await new Promise<void>((go) => waiting.push(go));
    running++;
  };
  const free = () => {
    running--;
    waiting.shift()?.();
  };

  await options.backend.cleanStale?.();
  // Copies left by a runner that stopped mid-run.
  for (const entry of await readdir(tmpdir()).catch(() => [] as string[])) {
    if (entry.startsWith("ntreview-run-")) await rm(join(tmpdir(), entry), { recursive: true, force: true });
  }
  /** Keys being released, or released: their runs are refused, by time of release. */
  const closed = new Map<string, number>();
  /** Keys whose removal failed, tried again by the reaper and at stop. */
  const failedRelease = new Set<string>();
  /**
   * Release a key once its accepted runs ended, so that none creates a
   * sandbox after its removal. A failed removal is kept for a new attempt.
   */
  const release = async (key: string) => {
    closed.set(key, Date.now());
    lastUsed.delete(key);
    await queues.get(key)?.catch(() => {});
    try {
      await options.backend.release(key);
      failedRelease.delete(key);
      return true;
    } catch (failure) {
      failedRelease.add(key);
      log(`release ${sandboxName(key)} failed: ${failure instanceof Error ? failure.message : String(failure)}`);
      return false;
    }
  };

  await mkdir(dirname(options.socket), { recursive: true, mode: 0o700 });
  await rm(options.socket, { force: true });
  const server = Bun.serve({
    unix: options.socket,
    maxRequestBodySize: RUN_LIMITS.bodyBytes,
    // A run holds its request open for up to a few minutes: no idle cut-off.
    idleTimeout: 0,
    async fetch(req) {
      if (!authorized(req)) return new Response("unauthorized", { status: 401 });
      const url = new URL(req.url);
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return new Response("invalid JSON", { status: 400 });
      }
      if (req.method === "DELETE" && url.pathname === "/sandbox") {
        const key = (body as { key?: unknown })?.key;
        if (typeof key !== "string" || !key) return new Response("key required", { status: 400 });
        const released = await release(key);
        return Response.json({ released }, { status: released ? 200 : 502 });
      }
      if (req.method !== "POST" || url.pathname !== "/run") return new Response("not found", { status: 404 });
      const error = checkRunRequest(body);
      if (error) return new Response(error, { status: 400 });
      const request = body as RunRequest;
      if (closed.has(request.key)) return new Response("this review job has ended", { status: 409 });
      if (!lastUsed.has(request.key) && lastUsed.size >= (options.maxKeys ?? 4)) {
        return new Response("too many review jobs hold a sandbox, try again later", { status: 503 });
      }
      lastUsed.set(request.key, Date.now());
      const previous = queues.get(request.key) ?? Promise.resolve();
      const result = previous.catch(() => {}).then(async () => {
        await slot();
        try {
          return await options.backend.run(request);
        } finally {
          free();
          lastUsed.set(request.key, Date.now());
        }
      });
      queues.set(request.key, result);
      // A settled run is forgotten, unless another one queued behind it.
      void result.catch(() => {}).finally(() => {
        if (queues.get(request.key) === result) queues.delete(request.key);
      });
      try {
        const done = await result;
        log(`run ${sandboxName(request.key)} ${request.language}: exit ${done.exitCode}${done.timedOut ? " (timed out)" : ""} in ${done.durationMs} ms`);
        return Response.json(done);
      } catch (failure) {
        log(`run ${sandboxName(request.key)} failed: ${failure instanceof Error ? failure.message : String(failure)}`);
        return new Response("the run could not start", { status: 502 });
      }
    },
  });
  await chmod(options.socket, 0o660);
  const reaper = setInterval(() => {
    const idle = options.idleMs ?? 15 * 60_000;
    for (const [key, at] of lastUsed) if (Date.now() - at >= idle && !queues.has(key)) void release(key);
    for (const key of failedRelease) void release(key);
    // A released key is refused for a day, then forgotten.
    for (const [key, at] of closed) if (Date.now() - at > 24 * 3_600_000 && !failedRelease.has(key)) closed.delete(key);
  }, 60_000);
  log(`runner listening on ${options.socket} with ${options.backend.name}`);
  return {
    async stop() {
      clearInterval(reaper);
      server.stop(true);
      for (const key of new Set([...lastUsed.keys(), ...failedRelease])) await release(key);
    },
  };
}

/** Where a session reaches the runner, written in its work directory as execution.json. */
export interface RunnerAccess {
  socket: string;
  token: string;
  key: string;
}

/** Ask the runner for one run. Throws when it cannot be reached or refuses. */
export async function runRemote(access: RunnerAccess, request: Omit<RunRequest, "key">): Promise<RunResult> {
  const response = await fetch("http://runner/run", {
    unix: access.socket,
    method: "POST",
    headers: { authorization: `Bearer ${access.token}`, "content-type": "application/json" },
    body: JSON.stringify({ ...request, key: access.key }),
    signal: AbortSignal.timeout((RUN_LIMITS.seconds + 240) * 1000),
  } as RequestInit);
  if (!response.ok) throw new Error(`runner answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  return (await response.json()) as RunResult;
}

/** Remove the sandbox of a finished review job. Never throws. */
export async function releaseRemote(access: RunnerAccess): Promise<void> {
  try {
    await fetch("http://runner/sandbox", {
      unix: access.socket,
      method: "DELETE",
      headers: { authorization: `Bearer ${access.token}`, "content-type": "application/json" },
      body: JSON.stringify({ key: access.key }),
      signal: AbortSignal.timeout(90_000),
    } as RequestInit);
  } catch {
    // The runner removes idle sandboxes itself.
  }
}
