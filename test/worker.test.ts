// The real webhook job handler, end to end and offline: GitHub is a fetch stub,
// the clone URL is redirected to a temporary repository and "vibe-acp" is a
// local script placed first in PATH.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebhookQueue } from "../src/github/queue.ts";
import { createWebhookServer } from "../src/github/server.ts";
import type { ReviewReport } from "../src/pipeline.ts";
import { commit, git, makeRepo } from "./helpers.ts";

const agent = (hang: string) => `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs";
const model = process.env.VIBE_ACTIVE_MODEL;
for await (const line of console) {
  const {id, method} = JSON.parse(line);
  if (id == null) continue;
  let result = {};
  if (method === "initialize") result = {protocolVersion:1, agentCapabilities:{}};
  if (method === "session/new") result = {sessionId:crypto.randomUUID(), configOptions:[{id:"model", name:"Model",
    type:"select", currentValue:model, options:[{value:model,name:model}]}]};
  if (method === "session/prompt") {
    if (existsSync(${JSON.stringify(hang)})) continue;
    writeFileSync("submissions.jsonl", "null\\n");
    result = {stopReason:"end_turn", usage:{totalTokens:10}};
  }
  console.log(JSON.stringify({jsonrpc:"2.0", id, result}));
}`;

const { fetch: realFetch } = globalThis;
const { PATH } = process.env;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ntreview-worker-test-"));
});
afterEach(() => {
  globalThis.fetch = realFetch;
  process.env.PATH = PATH;
  rmSync(dir, { recursive: true, force: true });
});

test("a dry-run job reuses the saved report, and the job deadline stops a stuck one", async () => {
  const { dir: repo, base, head } = await makeRepo({}, { "a.ts": "a\n" });
  git(repo, "update-ref", "refs/heads/target", base);
  const cacheDir = join(dir, "cache");
  const mirror = join(cacheDir, "octo", "demo.git");
  mkdirSync(mirror, { recursive: true });
  git(repo, "init", "-q", "--bare", mirror);
  git(mirror, "config", `url.${repo}.insteadOf`, "https://github.com/octo/demo.git");
  const hang = join(dir, "hang");
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "vibe-acp"), agent(hang), { mode: 0o700 });
  process.env.PATH = `${join(dir, "bin")}:${PATH}`;

  let current = head;
  const requests: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    requests.push(`${init?.method ?? "GET"} ${pathname}`);
    if (pathname === "/app/installations/7/access_tokens") return Response.json({ token: "t" }, { status: 201 });
    if (pathname === "/repos/octo/demo/pulls/1") {
      return Response.json({ state: "open", draft: false, head: { sha: current }, base: { sha: base, ref: "target" } });
    }
    return Response.json({ message: "unexpected" }, { status: 404 });
  }) as typeof fetch;

  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const push = async (delivery: string, headSha: string, jobTimeoutMs?: number) => {
    current = headSha;
    git(repo, "update-ref", "refs/pull/1/head", headSha);
    const queue = new WebhookQueue(join(cacheDir, "queue.db"));
    queue.enqueue(delivery, {
      action: "synchronize", number: 1, repoFullName: "octo/demo", installationId: 7, headSha, baseSha: base, draft: false,
    }, false);
    const finished = Promise.withResolvers<string>();
    const server = createWebhookServer({
      secret: "s", appId: "1", privateKeyPem: privateKey.export({ type: "pkcs1", format: "pem" }) as string,
      cacheDir, statePath: join(dir, "state.json"), publish: false, port: 0, host: "127.0.0.1", jobTimeoutMs,
    }, { queue, log: (text) => text.startsWith("job ") && finished.resolve(text) });
    server.listen(0, "127.0.0.1");
    const log = await finished.promise;
    const drained = new Promise((resolve) => server.once("drained", resolve));
    server.close();
    await drained;
    queue.close();
    const path = join(cacheDir, "reports", "octo", "demo", `1-${headSha}.json`);
    return { log, report: existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as ReviewReport) : null };
  };

  const first = await push("d1", head);
  expect(first.log).toEndWith("dry-run");
  expect(first.report?.incremental).toBeUndefined();

  const second = await push("d2", await commit(repo, { "b.ts": "b\n" }));
  expect(second.log).toEndWith("dry-run");
  expect(second.report?.incremental).toMatchObject({ previousHead: head, mode: "incremental", reusedFiles: ["a.ts"] });

  writeFileSync(hang, "");
  const stuck = await push("d3", await commit(repo, { "c.ts": "c\n" }), 1_500);
  expect(stuck.log).toContain("dead (review_deadline)");
  expect(stuck.report).toMatchObject({ status: "error", errorCode: "review_deadline" });

  // Dry-run: the only write is the installation token exchange.
  expect(new Set(requests)).toEqual(new Set(["POST /app/installations/7/access_tokens", "GET /repos/octo/demo/pulls/1"]));
});
