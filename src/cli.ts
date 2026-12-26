#!/usr/bin/env bun
// NTReview command line entry point.
//   review    - local review of a Git repository between two revisions
//   serve     - GitHub App webhook server (see README for the required env)
//   dashboard - local dashboard: review history, webhook queue administration
//   import    - import historical reports into the dashboard store
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { configFromEnv, createWebhookServer } from "./github/server.ts";
import { metering } from "./metering.ts";
import { quotaConfigFromEnv, UsageMonitor } from "./usage.ts";
import { DEFAULT_REVIEW_TIMEOUT_MS, REVIEW_IDLE_MS, runReview, type ReviewReport, type RunReviewOptions } from "./pipeline.ts";
import type { ReviewProvider, SessionMode } from "./provider.ts";
import { createDashboardServer } from "./dashboard/server.ts";
import { defaultDataDir, DashboardStore } from "./dashboard/store.ts";
import { importGithubCache, importResultsFile, importSingleReport } from "./dashboard/import.ts";
import { adminConfigFromEnv } from "./dashboard/admin.ts";
import { PlanGate, planHooks } from "./plan.ts";
import { readBudgetWithoutPrompt } from "./acp.ts";
import { allowedModelsFromEnv } from "./repo-config.ts";
import type { AccountBudget } from "./usage.ts";
import { DockerBackend, releaseRemote, SbxBackend, startRunner, type RunnerAccess } from "./sandbox.ts";

export interface CliDeps {
  providerFactory?: (mode: SessionMode, model: string) => ReviewProvider;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  /** Tests: usage database to meter against even with a fake provider. */
  usagePath?: string;
  /** Tests: no-prompt budget reader for the plan guard. */
  readBudget?: () => Promise<AccountBudget | null>;
  env?: NodeJS.ProcessEnv;
}

const USAGE = `NTReview - self-hosted pull request reviewer (models via your Vibe subscription)

Usage:
  ntreview review --repo PATH --base REV --head REV [options]
  ntreview serve [--port N] [--host H]
  ntreview dashboard [--port N] [--host H] [--data DIR] [--github-cache DIR]
  ntreview import (--from DIR | --github-cache DIR | --report FILE) [--data DIR]
  ntreview runner [--socket PATH] [--backend sbx|docker]

Review options:
  --goal TEXT           goal of the change, given to the reviewer
  --model ALIAS         primary model (default: mistral-5-0-flash)
  --deep                request an independent DeepSeek pass even on small changes
  --verify-model ALIAS  verification model (default: zai-glm-5-3)
  --review-timeout MS   fixed review limit (default: ${REVIEW_IDLE_MS} idle, ${DEFAULT_REVIEW_TIMEOUT_MS} max)
  --verify-timeout MS   per-finding verification budget (default: 240000)
  --max-findings N      maximum candidates to verify (default: 5)
  --config-rev REV      trusted revision holding .ntreview.yml (default: --base)
  --no-repo-config      ignore the repository .ntreview.yml
  --out FILE            write the JSON report to FILE instead of stdout
  --execute             let the verifier run scripts through the runner (NTREVIEW_RUNNER_SOCKET)

Dashboard options:
  --port N              listen port (default: 8788)
  --host H              listen address (default: 127.0.0.1)
  --data DIR            dashboard data directory (default: ./.ntreview/dashboard)
  --github-cache DIR    GitHub cache dir to scan for new reports

Import options:
  --from DIR            directory containing results.json + report files
  --github-cache DIR    import from a GitHub App cache directory
  --report FILE         import a single report JSON file
  --data DIR            dashboard data directory (default: ./.ntreview/dashboard)

Runner options (host side of sandboxed execution):
  ntreview runner [--socket PATH] [--token-file FILE] [--backend sbx|docker] [--template IMAGE] [--runtime RUNTIME]
  --socket PATH         Unix socket (default ./.ntreview/runner/runner.sock, or NTREVIEW_RUNNER_SOCKET)
  --token-file FILE     bearer token, created when missing (default ./.ntreview/runner/token)
  --backend sbx|docker  Docker Sandboxes microVMs (default), or Docker containers
  --template IMAGE      sbx template with Bun and libraries (NTREVIEW_RUNNER_TEMPLATE)
  --runtime RUNTIME     Docker runtime, runsc (gVisor) by default (NTREVIEW_RUNNER_RUNTIME)

Serve environment:
  NTREVIEW_WEBHOOK_SECRET            HMAC secret of the GitHub webhook (required)
  NTREVIEW_GITHUB_APP_ID             GitHub App id (required)
  NTREVIEW_GITHUB_PRIVATE_KEY_PATH   PEM private key file (or NTREVIEW_GITHUB_PRIVATE_KEY)
  NTREVIEW_CACHE_DIR                 local mirror cache (default ./.ntreview/cache)
  NTREVIEW_STATE_PATH                dedup state file (default ./.ntreview/reviewed.json)
  NTREVIEW_PUBLISH=1                 enable inline comment publication (default: dry-run)
  NTREVIEW_PUBLISH_REPOS=o/r,o/r2    required with NTREVIEW_PUBLISH=1: repositories that publish, or *
  NTREVIEW_PORT / NTREVIEW_HOST      listen address (default 127.0.0.1:8787)
  NTREVIEW_MODEL / NTREVIEW_VERIFY_MODEL
  NTREVIEW_ALLOWED_MODELS            models a .ntreview.yml may select (comma list)
  NTREVIEW_PLAN_RESERVE_PERCENT      Vibe plan reserve, pause above 100 - N % (off by default)
  NTREVIEW_PLAN_DEEP_CUTOFF_PERCENT  disable DeepSeek passes from N % of the plan
  NTREVIEW_RUNNER_SOCKET / NTREVIEW_RUNNER_TOKEN_FILE  runner of sandboxed scripts (execution: true repos)

Dashboard environment:
  NTREVIEW_DASHBOARD_PORT            listen port (default: 8788)
  NTREVIEW_DASHBOARD_DATA            data directory (default: ./.ntreview/dashboard)
  NTREVIEW_DASHBOARD_GITHUB_CACHE    GitHub cache dir to auto-scan
  NTREVIEW_DASHBOARD_ADMIN           queue administration: local (default) or off
  NTREVIEW_DASHBOARD_ADMIN_TOKEN_FILE  dedicated admin secret for HTTPS remote access
`;

function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    if (arg === "--deep" || arg === "--no-repo-config" || arg === "--execute") {
      flags[arg.slice(2)] = "true";
      continue;
    }
    if (arg.startsWith("--deep=") || arg.startsWith("--no-repo-config=") || arg.startsWith("--execute=")) {
      throw new Error(`${arg.split("=")[0]} takes no value`);
    }
    const eq = arg.indexOf("=");
    if (eq > 2) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const value = args[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for --${key}`);
    }
    flags[key] = value;
    i++;
  }
  return flags;
}

function intFlag(flags: Record<string, string>, key: string): number | undefined {
  const raw = flags[key];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0)
    throw new Error(`--${key} expects a positive integer`);
  return value;
}

function short(sha: string): string {
  return sha.slice(0, 12);
}

/** Text summary of a report. Exported for tests. */
export function summarize(report: ReviewReport): string {
  const unverified = report.verification.verdicts.filter((v) => v.verdict === "unverified").length;
  const lines = [
    `status: ${report.status}`,
    `revisions: ${short(report.base)}..${short(report.head)}`,
    `diff: ${report.diff.files.length} file(s), ${report.diff.addedLines} added line(s)${report.diff.truncated ? " (truncated)" : ""}`,
    ...(report.diff.batches ? [`batches: ${report.diff.batches} session(s) per pass`] : []),
    ...(report.diff.omitted ? [`not reviewed (oversized diff): ${report.diff.omitted.join(", ")}`] : []),
    ...(report.diff.deferred ? [`not reviewed (no verification slot left): ${report.diff.deferred.join(", ")}`] : []),
    ...(report.incremental?.baseChanges
      ? [`base branch: ${report.incremental.baseChanges.count} other file(s) changed since ${short(report.incremental.previousHead)}` +
          (report.incremental.mode === "incremental" ? ", reused files not read again against them" : ", full review")]
      : []),
    `routing: ${report.review.routing.changedLines} changed line(s), second pass: ${report.review.routing.secondPass ?? "none"}` +
      (report.review.routing.secondPassSkipped ? ` (skipped: ${report.review.routing.secondPassSkipped})` : ""),
    `repository config: ${report.repoConfig?.status ?? "n/a"}`,
    `snapshot: ${report.snapshot.files} file(s), ${report.snapshot.skipped.length} skipped`,
    `review (${report.review.passes.map((p) => p.model).join(" → ") || report.model}): ${report.review.candidates.length} candidate(s), ${report.review.invalid.length} invalid submission(s), ${report.review.inspections.length} inspection(s)`,
    `verification (${report.verifyModel}): ${report.verification.confirmed} confirmed, ${report.compatibilityRisks.length} compatibility risk(s), ${report.verification.rejected} rejected, ${unverified} unverified, ${report.verification.errors.length} error(s)`,
  ];
  for (const finding of report.findings) {
    lines.push(`finding: ${finding.file}:${finding.line} - ${finding.problem}`);
  }
  for (const risk of report.compatibilityRisks)
    lines.push(`compatibility: ${risk.file}:${risk.line} - ${risk.verification}`);
  if (report.error) lines.push(`error: ${report.error}`);
  return lines.join("\n") + "\n";
}

async function reviewCommand(args: string[], deps: CliDeps): Promise<number> {
  const env = deps.env ?? process.env;
  const out = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const err = deps.stderr ?? ((text: string) => process.stderr.write(text));
  let flags: Record<string, string>;
  try {
    flags = parseFlags(args);
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }
  const { repo, base, head } = flags;
  if (!repo || !base || !head) {
    err(`review requires --repo, --base and --head\n\n${USAGE}`);
    return 2;
  }
  let options: RunReviewOptions;
  let access: RunnerAccess | undefined;
  try {
    if (flags.execute === "true") {
      const runner = await runnerAccessFromEnv(env);
      if (!runner) throw new Error("--execute needs NTREVIEW_RUNNER_SOCKET and NTREVIEW_RUNNER_TOKEN_FILE");
      access = { ...runner, key: `cli:${randomUUID()}` };
    }
    options = {
      ...(access ? { execution: { access, force: true } } : {}),
      repo,
      base,
      head,
      goal: flags.goal,
      deep: flags.deep === "true",
      model: flags.model,
      verifyModel: flags["verify-model"],
      reviewTimeoutMs: intFlag(flags, "review-timeout"),
      verifyTimeoutMs: intFlag(flags, "verify-timeout"),
      maxFindings: intFlag(flags, "max-findings"),
      providerFactory: deps.providerFactory,
      repoConfig: flags["no-repo-config"] === "true"
        ? false
        : { revision: flags["config-rev"] ?? base, allowedModels: allowedModelsFromEnv(env) },
    };
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  let report: ReviewReport;
  let usage: UsageMonitor | undefined;
  try {
    if (!deps.providerFactory || deps.usagePath) {
      const path = deps.usagePath ?? env.NTREVIEW_USAGE_PATH ??
        resolve(env.NTREVIEW_CACHE_DIR ?? ".ntreview/cache", "usage.db");
      usage = new UsageMonitor(path, quotaConfigFromEnv(env), { local: true });
      Object.assign(options, metering(usage));
      const plan = new PlanGate(
        usage.planPolicy,
        usage,
        "cli",
        deps.readBudget ?? (() => readBudgetWithoutPrompt(options.model)),
      );
      if (plan.enabled) {
        const decision = await plan.evaluate();
        if (decision.action === "pause") {
          err(`plan guard: review paused (${decision.reason}); no model was called\n`);
          return 1;
        }
        if (decision.action === "no_deep" && options.deep) {
          err(`plan guard: deep pass disabled (${decision.reason}); GLM verification still runs\n`);
        }
        Object.assign(options, planHooks(plan));
      }
    }
    report = await runReview(options);
  } catch (error) {
    err((error instanceof Error ? error.message : String(error)) + "\n");
    return 1;
  } finally {
    usage?.close();
    if (access) await releaseRemote(access);
  }
  const json = JSON.stringify(report, null, 2) + "\n";
  if (flags.out) await writeFile(flags.out, json, { mode: 0o600 });
  else out(json);
  err(summarize(report));
  return report.status === "ok" ? 0 : 1;
}

async function serveCommand(args: string[], deps: CliDeps): Promise<number> {
  const err = deps.stderr ?? ((text: string) => process.stderr.write(text));
  let flags: Record<string, string>;
  try {
    flags = parseFlags(args);
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }
  let config;
  try {
    config = await configFromEnv(process.env);
    if (flags.port !== undefined) config.port = intFlag(flags, "port") ?? config.port;
    if (flags.host !== undefined) config.host = flags.host;
    if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535)
      throw new Error("Invalid port");
  } catch (error) {
    err(`serve: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const server = createWebhookServer(config);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      err(
        `ntreview webhook listening on http://${config.host}:${config.port}/webhook ` +
          `(publish=${!config.publish ? "off, dry-run" : config.publishRepos ? `ON for ${[...config.publishRepos].join(", ")}, dry-run elsewhere` : "ON for ALL repositories"})\n`,
      );
    });
    server.once("drained", resolve);
    process.once("SIGINT", () => server.close());
    process.once("SIGTERM", () => server.close());
  });
  return 0;
}

/**
 * Address the dashboard listens on. It has no authentication for reading, so
 * it stays on loopback. In the container image (NTREVIEW_CONTAINER=1, set by
 * the Dockerfile) loopback is unreachable from the host: it then listens on the
 * container's own network namespace, and the Compose port publication on
 * 127.0.0.1 is what keeps it off the network. Remote addresses are then never
 * loopback, so "local" queue administration is off and only the secret works.
 */
export function dashboardListenHost(
  flags: Record<string, string>,
  env: NodeJS.ProcessEnv,
): { host: string } | { error: string } {
  if (flags.host && flags.host !== "127.0.0.1" && flags.host !== "localhost" && flags.host !== "::1") {
    return { error: "refusing non-loopback host (the dashboard has no authentication)" };
  }
  if (env.NTREVIEW_CONTAINER === "1") return { host: "0.0.0.0" };
  return { host: flags.host ?? "127.0.0.1" };
}

async function dashboardCommand(args: string[], deps: CliDeps): Promise<number> {
  const err = deps.stderr ?? ((text: string) => process.stderr.write(text));
  let flags: Record<string, string>;
  try {
    flags = parseFlags(args);
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }

  const dataDir = resolve(flags.data ?? process.env.NTREVIEW_DASHBOARD_DATA ?? defaultDataDir());
  const listen = dashboardListenHost(flags, process.env);
  if ("error" in listen) {
    err(`dashboard: ${listen.error}\n`);
    return 2;
  }
  const { host } = listen;
  const port = Number(flags.port ?? process.env.NTREVIEW_DASHBOARD_PORT ?? 8788);
  const githubCacheDir = flags["github-cache"] ?? process.env.NTREVIEW_DASHBOARD_GITHUB_CACHE
    ?? process.env.NTREVIEW_CACHE_DIR ?? ".ntreview/cache";

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    err("dashboard: invalid port\n");
    return 2;
  }

  let admin;
  try {
    admin = await adminConfigFromEnv(process.env);
  } catch (error) {
    err(`dashboard: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  const server = createDashboardServer({
    dataDir,
    host,
    port,
    admin,
    queuePath: process.env.NTREVIEW_QUEUE_PATH,
    adminPath: process.env.NTREVIEW_QUEUE_ADMIN_PATH,
    nookUrl: process.env.NOOK_URL,
    nookLanUrl: process.env.NOOK_LAN_URL,
    nookTailscaleUrl: process.env.NOOK_TAILSCALE_URL,
    usagePath: process.env.NTREVIEW_USAGE_PATH,
    githubCacheDir: githubCacheDir ? resolve(githubCacheDir) : undefined,
  });

  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      err(`ntreview dashboard listening on http://${host}:${port} (data: ${dataDir})\n`);
    });
    process.once("SIGINT", () => server.close(() => resolvePromise()));
    process.once("SIGTERM", () => server.close(() => resolvePromise()));
  });
  return 0;
}

async function importCommand(args: string[], deps: CliDeps): Promise<number> {
  const out = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const err = deps.stderr ?? ((text: string) => process.stderr.write(text));
  let flags: Record<string, string>;
  try {
    flags = parseFlags(args);
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }

  const dataDir = resolve(flags.data ?? process.env.NTREVIEW_DASHBOARD_DATA ?? defaultDataDir());
  const store = new DashboardStore(dataDir);

  let totalImported = 0;
  let totalErrors = 0;

  const printResult = (label: string, result: { imported: number; skipped: { path: string; reason: string }[]; errors: { path: string; reason: string }[] }) => {
    out(`${label}: ${result.imported} imported, ${result.skipped.length} skipped, ${result.errors.length} error(s)\n`);
    for (const s of result.skipped) err(`  skip: ${s.path} - ${s.reason}\n`);
    for (const e of result.errors) err(`  error: ${e.path} - ${e.reason}\n`);
    totalImported += result.imported;
    totalErrors += result.errors.length;
  };

  if (flags.from) {
    const result = await importResultsFile({
      sourceDir: resolve(flags.from),
      store,
      source: "import",
    });
    printResult(`import --from ${flags.from}`, result);
  }

  if (flags["github-cache"]) {
    const result = await importGithubCache({
      cacheDir: resolve(flags["github-cache"]),
      store,
    });
    printResult(`import --github-cache ${flags["github-cache"]}`, result);
  }

  if (flags.report) {
    const result = await importSingleReport({
      reportPath: resolve(flags.report),
      store,
      source: "cli",
    });
    printResult(`import --report ${flags.report}`, result);
  }

  if (!flags.from && !flags["github-cache"] && !flags.report) {
    err("import requires --from DIR, --github-cache DIR or --report FILE\n\n" + USAGE);
    return 2;
  }

  out(`Total: ${totalImported} imported, ${totalErrors} error(s). Data: ${dataDir}\n`);
  return totalErrors > 0 ? 1 : 0;
}

/** Socket and token of the runner, from the environment; null when unset. */
async function runnerAccessFromEnv(env: NodeJS.ProcessEnv): Promise<{ socket: string; token: string } | null> {
  const socket = env.NTREVIEW_RUNNER_SOCKET;
  const tokenFile = env.NTREVIEW_RUNNER_TOKEN_FILE;
  if (!socket || !tokenFile) return null;
  return { socket, token: (await readFile(tokenFile, "utf8")).trim() };
}

/**
 * Serve sandboxed runs for the webhook on the host (src/sandbox.ts). The token
 * file is created with a random token when missing.
 */
async function runnerCommand(args: string[], deps: CliDeps): Promise<number> {
  const env = deps.env ?? process.env;
  const err = deps.stderr ?? ((text: string) => process.stderr.write(text));
  let flags: Record<string, string>;
  try {
    flags = parseFlags(args);
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }
  const dir = resolve(".ntreview", "runner");
  const socket = flags.socket ?? env.NTREVIEW_RUNNER_SOCKET ?? join(dir, "runner.sock");
  const tokenFile = flags["token-file"] ?? env.NTREVIEW_RUNNER_TOKEN_FILE ?? join(dir, "token");
  const kind = flags.backend ?? env.NTREVIEW_RUNNER_BACKEND ?? "sbx";
  if (kind !== "sbx" && kind !== "docker") {
    err("--backend must be sbx or docker\n");
    return 2;
  }
  let token: string;
  try {
    token = (await readFile(tokenFile, "utf8")).trim();
  } catch {
    await mkdir(dirname(tokenFile), { recursive: true, mode: 0o700 });
    token = randomBytes(32).toString("hex");
    await writeFile(tokenFile, token + "\n", { mode: 0o600 });
  }
  const backend = kind === "sbx"
    ? new SbxBackend({ template: flags.template ?? env.NTREVIEW_RUNNER_TEMPLATE })
    // gVisor by default: runc shares the host kernel with untrusted code.
    : new DockerBackend({ runtime: flags.runtime ?? (env.NTREVIEW_RUNNER_RUNTIME || undefined) });
  const runner = await startRunner({ socket, token, backend, log: (line) => err(line + "\n") });
  await new Promise<void>((done) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => done());
  });
  await runner.stop();
  return 0;
}

export async function main(argv: string[], deps: CliDeps = {}): Promise<number> {
  const err = deps.stderr ?? ((text: string) => process.stderr.write(text));
  const [command, ...rest] = argv;
  if (rest[0] === "--help" || rest[0] === "-h") {
    err(USAGE);
    return 0;
  }
  if (command === "review") return reviewCommand(rest, deps);
  if (command === "serve") return serveCommand(rest, deps);
  if (command === "dashboard") return dashboardCommand(rest, deps);
  if (command === "import") return importCommand(rest, deps);
  if (command === "runner") return runnerCommand(rest, deps);
  err(USAGE);
  return command === undefined || command === "--help" || command === "-h" ? 0 : 2;
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
