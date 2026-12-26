// Vibe ACP provider: spawns vibe-acp (the existing Mistral Vibe subscription
// connection) and drives one isolated session over ACP. The session gets a
// single MCP server (src/review-mcp.ts) exposing read-only snapshot tools and
// structured submission tools. Every tool call requires permission (policy "ask") and
// the permission handler auto-approves only our own tools, cancelling
// everything else. The child environment is an allowlist: no GitHub token, no
// Mistral API key and no other secret is transmitted to the agent. Budgets
// come from the AbortSignal and from the snapshot inspection limits.
//
// openAcpSession is exported separately so scripts/acp-handshake.ts can verify
// the connection (spawn, initialize, session creation, model selection)
// WITHOUT sending a prompt, i.e. without any model call.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable, Writable } from "node:stream";
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import {
  DEFAULT_REVIEW_MODEL,
  VIBE_MODEL_IDS,
  type ProviderSessionRequest,
  type ProviderSessionResult,
  type ReviewProvider,
  type SessionMode,
} from "./provider.ts";
import type { TraceEntry } from "./snapshot.ts";
import { usageFromAcp, type AccountBudget, type SessionUsage } from "./usage.ts";
import {
  ENABLED_TOOLS_PATTERN,
  MCP_SERVER_NAME,
  qualifiedTool,
  TOOL_INSPECT,
  TOOL_NO_FINDINGS,
  TOOL_SUBMIT_FINDING,
  TOOL_SUBMIT_VERDICT,
  TOOL_RUN_CODE,
} from "./tools.ts";

const MCP_PATH = fileURLToPath(new URL("./review-mcp.ts", import.meta.url));

// Only these variables are forwarded to the vibe-acp child. Everything else
// (GITHUB_TOKEN, GH_TOKEN, MISTRAL_API_KEY, cloud credentials, ...) stays out.
const ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TZ",
  "VIBE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  // Local D-Bus socket address: lets the child read the OS keyring where the
  // user's Vibe credential lives, exactly like an interactive Vibe does.
  // It is a socket path, not a secret.
  "DBUS_SESSION_BUS_ADDRESS",
];

// Deliberate opt-in only for models in the tested Vibe catalog.
const VIBE_MODELS = new Set<string>(VIBE_MODEL_IDS);

export function buildChildEnv(model: string): NodeJS.ProcessEnv {
  if (!VIBE_MODELS.has(model)) throw new Error("Unsupported Vibe model: " + model);
  const env: NodeJS.ProcessEnv = {};
  for (const key of ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.VIBE_ACTIVE_MODEL = model;
  env.VIBE_MODELS = JSON.stringify([
    { alias: model, name: model, provider: "mistral", thinking: "low" },
  ]);
  env.VIBE_DEFAULT_APPROVAL_POLICY = "ask";
  env.VIBE_ENABLE_AUTO_APPROVE = "false";
  env.VIBE_ENABLED_TOOLS = JSON.stringify([ENABLED_TOOLS_PATTERN]);
  env.VIBE_ENABLE_SUBAGENTS = "false";
  env.VIBE_DISABLED_SKILLS = JSON.stringify(["*"]);
  return env;
}

async function readJsonl(path: string): Promise<unknown[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export interface AcpHandle {
  readonly sessionId: string;
  /** Active model reported by the session config options. */
  readonly activeModel: string | undefined;
  /**
   * Sends the prompt; this is the only call that invokes the model.
   * Returns the stop reason and, when the server reports it, the per-turn
   * token usage (PromptResponse.usage: a delta, not a cumulative counter).
   */
  prompt(text: string): Promise<{ stopReason: string | null; usage?: SessionUsage }>;
  readonly lastUsage?: SessionUsage;
  /**
   * Optional account budget snapshot via the Vibe "_account/read" extension
   * method. No prompt is sent. Returns only the three validated fields plus
   * the snapshot date; nothing else is retained. Short timeout; failures
   * return null (budget unknown, not zero).
   */
  readBudget(): Promise<AccountBudget | null>;
  close(): void;
}

export interface OpenAcpSessionOptions {
  model: string;
  workDir: string;
  mode: SessionMode;
  signal: AbortSignal;
  onProgress?: ProviderSessionRequest["onProgress"];
  command?: string;
}

/**
 * Spawn vibe-acp, initialize ACP and create a session with the read-only MCP
 * server. Does NOT send a prompt: no model is called until prompt() is invoked.
 */
/**
 * Qualified tools the permission handler approves for a session; every other
 * call is refused. run_code only for a verification given a runner.
 */
export function allowedTools(mode: SessionMode, workDir: string): Set<string> {
  return new Set(
    mode === "review"
      ? [qualifiedTool(TOOL_INSPECT), qualifiedTool(TOOL_SUBMIT_FINDING), qualifiedTool(TOOL_NO_FINDINGS)]
      : [
          qualifiedTool(TOOL_INSPECT),
          qualifiedTool(TOOL_SUBMIT_VERDICT),
          ...(existsSync(join(workDir, "execution.json")) ? [qualifiedTool(TOOL_RUN_CODE)] : []),
        ],
  );
}

export async function openAcpSession(options: OpenAcpSessionOptions): Promise<AcpHandle> {
  const { model, workDir, mode, signal } = options;
  signal.throwIfAborted();
  const allowed = allowedTools(mode, workDir);

  const child = spawn(options.command ?? "vibe-acp", [], {
    cwd: workDir,
    stdio: ["pipe", "pipe", "pipe"],
    env: buildChildEnv(model),
  });
  child.stderr.resume();
  // How the child ended, added to a closed connection error for the logs and
  // the queue detail. The text keeps "ACP connection closed": still transient.
  let ended: string | undefined;
  child.on("error", (error) => {
    ended ??= `could not start (${(error as NodeJS.ErrnoException).code ?? error.name})`;
    child.stdout.destroy();
  });
  child.on("exit", (code, signal) => {
    ended ??= signal ? `exited on ${signal}` : `exited with code ${code}`;
  });
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  const explain = async (error: unknown): Promise<unknown> => {
    // A JSON-RPC error is an answer: the child is still running.
    if (!(error instanceof Error) || error.name === "RequestError") return error;
    if (ended === undefined) await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 500))]);
    // A child that never started breaks the streams with any error, an abort most of the time.
    const closed = /\bACP connection closed\b/.test(error.message) || ended?.startsWith("could not start");
    if (closed && ended !== undefined && !error.message.includes("(vibe-acp ")) error.message += ` (vibe-acp ${ended})`;
    return error;
  };
  const terminate = () => child.kill("SIGKILL");
  signal.addEventListener("abort", terminate, { once: true });
  const names = new Map<string, unknown>();
  let activeSession: string | undefined;
  let lastUsage: SessionUsage | undefined;
  const app = client({ name: "ntreview" })
    .onNotification(methods.client.session.update, ({ params: { update, sessionId } }) => {
      if (sessionId === activeSession && (
        update.sessionUpdate === "tool_call" ||
        ((update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") &&
          update.content.type === "text" && update.content.text.length > 0)
      )) options.onProgress?.();
      // One prompt per session. Keep only the latest nonempty cumulative
      // notification for this session, never add it to the final delta.
      if (sessionId === activeSession && String(update.sessionUpdate) === "usage_update") {
        const meta = update._meta as Record<string, number> | undefined;
        if (meta && meta.totalTokens && meta.totalTokens > 0) {
          lastUsage = usageFromAcp({
            totalTokens: meta.totalTokens,
            cachedReadTokens: meta.cachedTokens,
            inputTokens: meta.promptTokens,
            outputTokens: meta.completionTokens,
          }) ?? undefined;
        }
      }
      if (update.sessionUpdate === "tool_call")
        names.set(update.toolCallId, update._meta?.tool_name);
    })
    .onRequest(
      methods.client.session.requestPermission,
      ({ params: { toolCall, options: opts } }) => {
        const name = names.get(toolCall.toolCallId) ?? toolCall._meta?.tool_name;
        const allow = opts.find((o) => o.kind === "allow_once");
        const isOurs = typeof name === "string" && allowed.has(name);
        return {
          outcome:
            isOurs && allow
              ? { outcome: "selected", optionId: allow.optionId }
              : { outcome: "cancelled" },
        };
      },
    );
  const close = () => {
    signal.removeEventListener("abort", terminate);
    child.stdin.end();
    child.kill();
  };
  try {
    const { agent } = app.connect(
      ndJsonStream(
        Writable.toWeb(child.stdin),
        Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
      ),
    );
    await agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: "ntreview", version: "0.1.0" },
      clientCapabilities: {},
    });
    const session = await agent.request(methods.agent.session.new, {
      cwd: workDir,
      mcpServers: [
        {
          name: MCP_SERVER_NAME,
          command: process.execPath,
          args: [MCP_PATH, workDir, mode],
          env: [],
        },
      ],
    });
    const sessionId = session.sessionId;
    const rawModel = session.configOptions?.find((c) => c.id === "model")?.currentValue;
    const activeModel = typeof rawModel === "string" ? rawModel : undefined;
    return {
      sessionId,
      activeModel,
      get lastUsage() { return lastUsage; },
      async prompt(text: string) {
        activeSession = sessionId;
        lastUsage = undefined;
        const result = await agent.request(methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text }],
        }).catch(async (error: unknown) => {
          throw await explain(error);
        });
        // PromptResponse.usage is declared in the ACP unstable schema but may
        // be absent from the stable v1 types. Access it defensively: the
        // installed Vibe server (agent.py) sends per-turn deltas for
        // totalTokens and cachedReadTokens (absent when zero).
        const raw = result as { stopReason: string | null; usage?: unknown };
        let usage: SessionUsage | undefined;
        if (raw.usage && typeof raw.usage === "object") {
          // usageFromAcp returns null for missing/malformed data, explicitly
          // unknown, never invented zeros.
          usage = usageFromAcp(raw.usage as Parameters<typeof usageFromAcp>[0]) ?? undefined;
        }
        if (raw.usage != null) lastUsage = usage;
        return { stopReason: raw.stopReason, usage: lastUsage };
      },
      async readBudget(): Promise<AccountBudget | null> {
        // Vibe extension method: no prompt, read-only account budget.
        // Short timeout; only the three validated fields are kept.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const result = (await Promise.race([
            agent.request("_account/read", { sessionId }),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("budget read timeout")), 3000);
            }),
          ])) as { budget?: unknown };
          const budget = result?.budget;
          if (!budget || typeof budget !== "object") return null;
          const b = budget as Record<string, unknown>;
          if (
            typeof b.usagePercentage !== "number" ||
            !Number.isFinite(b.usagePercentage) || b.usagePercentage < 0 ||
            (b.resetAt !== null && (typeof b.resetAt !== "string" || !Number.isFinite(Date.parse(b.resetAt)))) ||
            typeof b.paygEnabled !== "boolean"
          ) {
            return null;
          }
          return {
            usagePercentage: b.usagePercentage,
            resetAt: b.resetAt,
            paygEnabled: b.paygEnabled,
            snapshotsAt: new Date().toISOString(),
          };
        } catch {
          return null;
        } finally {
          clearTimeout(timer);
        }
      },
      close,
    };
  } catch (error) {
    // Explained first: close() kills the child, which would hide how it ended.
    const explained = await explain(error);
    close();
    throw explained;
  }
}

/**
 * Fresh account budget read: opens an ACP session and calls "_account/read"
 * WITHOUT sending any prompt, so no model is invoked. Returns null when Vibe
 * is unreachable or the answer is malformed (budget unknown, never zero).
 */
export async function readBudgetWithoutPrompt(
  model: string = DEFAULT_REVIEW_MODEL,
  command?: string,
): Promise<AccountBudget | null> {
  const workDir = await mkdtemp(join(tmpdir(), "ntreview-budget-"));
  try {
    await writeFile(
      join(workDir, "snapshot.json"),
      JSON.stringify({ files: { "a.ts": "one\n" }, changed: ["a.ts"] }),
      { mode: 0o600 },
    );
    const handle = await openAcpSession({
      model,
      workDir,
      mode: "review",
      signal: AbortSignal.timeout(30_000),
      command,
    });
    try {
      return await handle.readBudget();
    } finally {
      handle.close();
    }
  } catch {
    return null;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/** Session outcome error; the code becomes the report errorCode (see REVIEW_ERROR_CODES). */
function sessionError(message: string, code?: string): Error {
  const error = new Error(message);
  return code ? Object.assign(error, { code }) : error;
}

export class VibeAcpProvider implements ReviewProvider {
  readonly id = "vibe-acp";

  constructor(private readonly options: { command?: string } = {}) {}

  async runSession(req: ProviderSessionRequest): Promise<ProviderSessionResult> {
    const handle = await openAcpSession({
      model: req.model,
      workDir: req.workDir,
      mode: req.mode,
      signal: req.signal,
      onProgress: req.onProgress,
      command: this.options.command,
    });
    try {
      if (handle.activeModel !== req.model) {
        throw new Error(`Unexpected ACP model: ${handle.activeModel}`);
      }
      let result;
      try {
        result = await handle.prompt(req.prompt);
      } finally {
        if (handle.lastUsage) req.onUsage?.(handle.sessionId, handle.lastUsage);
        else req.onMissingUsage?.(handle.sessionId);
        if (req.onBudget && !req.signal.aborted) {
          const budget = await handle.readBudget();
          if (budget) req.onBudget(budget);
        }
      }
      if (result.stopReason !== "end_turn") {
        // A cancelled turn or the turn limit may pass on a new attempt (vibe_acp).
        const transient = result.stopReason === "cancelled" || result.stopReason === "max_turn_requests";
        throw sessionError(`Session stopped: ${result.stopReason}`, transient ? undefined : "model_stopped");
      }
      const submissions = await readJsonl(join(req.workDir, "submissions.jsonl"));
      const trace = (await readJsonl(join(req.workDir, "trace.jsonl"))) as TraceEntry[];
      const runs = await readJsonl(join(req.workDir, "runs.jsonl"));
      if (req.mode === "review") {
        if (!submissions.length) throw sessionError("Missing review submission", "missing_submission");
        if (submissions.some((s) => s === null)) {
          if (submissions.length !== 1) throw sessionError("Contradictory review submissions", "invalid_submission");
          return { model: req.model, submissions: [], trace, sessionId: handle.sessionId, usage: result.usage };
        }
      }
      return { model: req.model, submissions, trace, runs, sessionId: handle.sessionId, usage: result.usage };
    } finally {
      handle.close();
    }
  }
}
