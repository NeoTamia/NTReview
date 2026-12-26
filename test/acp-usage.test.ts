import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VibeAcpProvider } from "../src/acp.ts";

// Exercise the installed ACP client, including extension fields absent from
// its stable types. The fake child talks JSON-RPC over stdio, entirely offline.
const agent = `#!/usr/bin/env bun
const send = (payload) => console.log(JSON.stringify({jsonrpc:"2.0", ...payload}));
const model = process.env.VIBE_ACTIVE_MODEL;
const sessionId = "test";
for await (const line of console) {
  const {id, method, params} = JSON.parse(line);
  if (id == null) continue;
  let result;
  if (method === "initialize") result = {protocolVersion:1, agentCapabilities:{}};
  if (method === "session/new") {
    result = {sessionId, configOptions:[{id:"model", name:"Model", type:"select",
      currentValue:model, options:[{value:model,name:model}]}]};
  }
  if (method === "session/prompt") {
    const prompt = params.prompt[0].text;
    function update(sid, totalTokens, cachedTokens) {
      send({method:"session/update", params:{sessionId:sid, update:{
        sessionUpdate:"usage_update", used:100, size:99999, _meta:{totalTokens, cachedTokens}}}});
    }
    if (prompt === "progress") {
      const notify = (sid, update) => send({method:"session/update", params:{sessionId:sid, update}});
      const text = (value) => ({type:"text", text:value});
      notify("other", {sessionUpdate:"agent_thought_chunk", content:text("unrelated")});
      notify(sessionId, {sessionUpdate:"agent_message_chunk", content:text("")});
      notify(sessionId, {sessionUpdate:"agent_thought_chunk", content:text("thinking")});
      notify(sessionId, {sessionUpdate:"tool_call", toolCallId:"one", title:"inspect"});
      notify(sessionId, {sessionUpdate:"agent_message_chunk", content:text("done")});
    }
    update(sessionId, 0, 0);
    if (prompt !== "missing") {
      update(sessionId, 150, 100);
      update(sessionId, 200, 125);
      update("other", 10000, 0);
    }
    result = {stopReason:"end_turn"};
    if (prompt === "final") result.usage = {totalTokens:300, cachedReadTokens:200};
    await Bun.write("submissions.jsonl", "null");
  }
  if (method === "_account/read") {
    result = {ignored:"private", budget:{usagePercentage:23,resetAt:null,paygEnabled:false}};
  }
  send({id, result});
}`;

test("one measurement per turn, latest same-session fallback and allowlisted account data", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ntreview-acp-test-"));
  try {
    const command = join(workDir, "agent.ts");
    await writeFile(command, agent, { mode: 0o700 });
    const provider = new VibeAcpProvider({ command });
    const net: (number | null)[] = [];
    const snapshots: unknown[] = [];
    for (const prompt of ["final", "updates", "missing"]) {
      await provider.runSession({
        model: "mistral-5-0-flash", mode: "review", prompt, workDir,
        signal: AbortSignal.timeout(3000),
        onUsage: (_, data) => net.push(data.outsideCacheTokens),
        onMissingUsage: () => net.push(null),
        onBudget: value => snapshots.push(value),
      });
    }
    expect(net).toEqual([100, 75, null]);
    expect(snapshots).toHaveLength(3);
    expect(snapshots[0]).toEqual({
      usagePercentage: 23, resetAt: null, paygEnabled: false, snapshotsAt: expect.any(String),
    });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("only output and tool calls from the active ACP session renew the idle timer", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ntreview-acp-progress-"));
  try {
    const command = join(workDir, "agent.ts");
    await writeFile(command, agent, { mode: 0o700 });
    let progress = 0;
    await new VibeAcpProvider({ command }).runSession({
      model: "mistral-5-0-flash", mode: "review", prompt: "progress", workDir,
      signal: AbortSignal.timeout(3000),
      onProgress: () => { progress++; },
    });
    expect(progress).toBe(3);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
