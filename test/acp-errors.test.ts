import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VibeAcpProvider } from "../src/acp.ts";
import { isTransportFailure } from "../src/provider.ts";

// Offline fake agents: how a session ends must reach the queue as a stable code
// or, for a lost child, as an explained but still transient connection error.
const agent = (stopReason: string, submissions: string) => `#!/usr/bin/env bun
const model = process.env.VIBE_ACTIVE_MODEL;
for await (const line of console) {
  const {id, method} = JSON.parse(line);
  if (id == null) continue;
  let result = {};
  if (method === "initialize") result = {protocolVersion:1, agentCapabilities:{}};
  if (method === "session/new") result = {sessionId:"s", configOptions:[{id:"model", name:"Model", type:"select",
    currentValue:model, options:[{value:model,name:model}]}]};
  if (method === "session/prompt") {
    if (${JSON.stringify(submissions)}) await Bun.write("submissions.jsonl", ${JSON.stringify(submissions)});
    result = {stopReason:${JSON.stringify(stopReason)}};
  }
  console.log(JSON.stringify({jsonrpc:"2.0", id, result}));
}`;

let workDir: string;
beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "ntreview-acp-errors-"));
});
afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function session(script: string): Promise<Error> {
  const command = join(workDir, "agent");
  await writeFile(command, script, { mode: 0o700 });
  const provider = new VibeAcpProvider({ command });
  try {
    await provider.runSession({
      model: "mistral-5-0-flash", mode: "review", prompt: "p", workDir, signal: AbortSignal.timeout(5000),
    });
  } catch (error) {
    return error as Error;
  }
  throw new Error("the session should have failed");
}

test("session outcomes carry the review error code, a cancelled turn stays transient", async () => {
  expect(await session(agent("end_turn", ""))).toMatchObject({ message: "Missing review submission", code: "missing_submission" });
  expect(await session(agent("end_turn", "null\n{}\n")))
    .toMatchObject({ message: "Contradictory review submissions", code: "invalid_submission" });
  expect(await session(agent("refusal", "null\n"))).toMatchObject({ message: "Session stopped: refusal", code: "model_stopped" });
  const cancelled = await session(agent("cancelled", "null\n"));
  expect(cancelled.message).toBe("Session stopped: cancelled");
  expect((cancelled as { code?: unknown }).code).toBeUndefined();
});

test("a lost vibe-acp says how it ended and stays a transport failure", async () => {
  const exited = await session("#!/bin/sh\nexit 3\n");
  expect(exited.message).toBe("ACP connection closed (vibe-acp exited with code 3)");
  expect(isTransportFailure(exited)).toBe(true);
  const missing = new VibeAcpProvider({ command: join(workDir, "absent") });
  const error = await missing.runSession({
    model: "mistral-5-0-flash", mode: "review", prompt: "p", workDir, signal: AbortSignal.timeout(5000),
  }).catch((e: Error) => e);
  expect((error as Error).message).toContain("(vibe-acp could not start (ENOENT))");
});
