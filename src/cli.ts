#!/usr/bin/env bun
// NTReview command line entry point.
//   review — local review of a Git repository between two revisions
//   serve  — GitHub App webhook server (see README for the required env)
import { writeFile } from "node:fs/promises";
import { configFromEnv, createWebhookServer } from "./github/server.ts";
import { runReview, type ReviewReport, type RunReviewOptions } from "./pipeline.ts";
import type { ReviewProvider, SessionMode } from "./provider.ts";

export interface CliDeps {
  providerFactory?: (mode: SessionMode, model: string) => ReviewProvider;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

const USAGE = `NTReview — self-hosted pull request reviewer (models via your Vibe subscription)

Usage:
  ntreview review --repo PATH --base REV --head REV [options]
  ntreview serve [--port N] [--host H]

Review options:
  --goal TEXT           goal of the change, given to the reviewer
  --model ALIAS         primary model (default: mistral-5-0-flash)
  --deep                request an independent DeepSeek pass even on small changes
  --verify-model ALIAS  verification model (default: zai-glm-5-3)
  --review-timeout MS   review session budget (default: 360000)
  --verify-timeout MS   per-finding verification budget (default: 240000)
  --max-findings N      maximum candidates to verify (default: 5)
  --out FILE            write the JSON report to FILE instead of stdout

Serve environment:
  NTREVIEW_WEBHOOK_SECRET            HMAC secret of the GitHub webhook (required)
  NTREVIEW_GITHUB_APP_ID             GitHub App id (required)
  NTREVIEW_GITHUB_PRIVATE_KEY_PATH   PEM private key file (or NTREVIEW_GITHUB_PRIVATE_KEY)
  NTREVIEW_CACHE_DIR                 local mirror cache (default ./.ntreview/cache)
  NTREVIEW_STATE_PATH                dedup state file (default ./.ntreview/reviewed.json)
  NTREVIEW_PUBLISH=1                 enable inline comment publication (default: dry-run)
  NTREVIEW_PORT / NTREVIEW_HOST      listen address (default 127.0.0.1:8787)
  NTREVIEW_MODEL / NTREVIEW_VERIFY_MODEL
`;

function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    if (arg === "--deep") {
      flags.deep = "true";
      continue;
    }
    if (arg.startsWith("--deep=")) throw new Error("--deep takes no value");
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

function summarize(report: ReviewReport): string {
  const lines = [
    `status: ${report.status}`,
    `revisions: ${short(report.base)}..${short(report.head)}`,
    `diff: ${report.diff.files.length} file(s), ${report.diff.addedLines} added line(s)${report.diff.truncated ? " (truncated)" : ""}`,
    `routing: ${report.review.routing.changedLines} changed line(s), second pass: ${report.review.routing.secondPass ?? "none"}`,
    `snapshot: ${report.snapshot.files} file(s), ${report.snapshot.skipped.length} skipped`,
    `review (${report.review.passes.map((p) => p.model).join(" → ") || report.model}): ${report.review.candidates.length} candidate(s), ${report.review.invalid.length} invalid submission(s), ${report.review.inspections.length} inspection(s)`,
    `verification (${report.verifyModel}): ${report.verification.confirmed} confirmed, ${report.compatibilityRisks.length} compatibility risk(s), ${report.verification.rejected} rejected, ${report.verification.errors.length} error(s)`,
  ];
  for (const finding of report.findings) {
    lines.push(`finding: ${finding.file}:${finding.line} — ${finding.problem}`);
  }
  for (const risk of report.compatibilityRisks)
    lines.push(`compatibility: ${risk.file}:${risk.line} — ${risk.verification}`);
  if (report.error) lines.push(`error: ${report.error}`);
  return lines.join("\n") + "\n";
}

async function reviewCommand(args: string[], deps: CliDeps): Promise<number> {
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
  try {
    options = {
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
    };
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const report = await runReview(options);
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
          `(publish=${config.publish ? "ON" : "off, dry-run"})\n`,
      );
    });
    process.once("SIGINT", () => server.close(() => resolve()));
    process.once("SIGTERM", () => server.close(() => resolve()));
  });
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
  err(USAGE);
  return command === undefined || command === "--help" || command === "-h" ? 0 : 2;
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
