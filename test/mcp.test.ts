import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  TOOL_NO_FINDINGS,
  TOOL_INSPECT,
  TOOL_SUBMIT_FINDING,
  TOOL_SUBMIT_VERDICT,
} from "../src/tools.ts";

const MCP_PATH = fileURLToPath(new URL("../src/review-mcp.ts", import.meta.url));
const workDirs: string[] = [];

afterAll(async () => {
  for (const dir of workDirs) await rm(dir, { recursive: true, force: true });
});

async function makeWorkDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ntreview-mcp-"));
  workDirs.push(dir);
  await writeFile(
    join(dir, "snapshot.json"),
    JSON.stringify({
      files: { "a.ts": "one\ntwo\nthree\n", "tests/b.ts": "test('two')\n" },
      changed: ["a.ts"],
    }),
  );
  return dir;
}

async function connect(workDir: string, mode: "review" | "verify") {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_PATH, workDir, mode],
  });
  const client = new Client({ name: "ntreview-test", version: "0.1.0" });
  await client.connect(transport);
  return client;
}

describe("review-mcp stdio server", () => {
  test("review mode exposes inspect_repo and review submissions only", async () => {
    const workDir = await makeWorkDir();
    const client = await connect(workDir, "review");
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(
        [TOOL_INSPECT, TOOL_SUBMIT_FINDING, TOOL_NO_FINDINGS].sort(),
      );

      const read = await client.callTool({
        name: TOOL_INSPECT,
        arguments: { path: "a.ts", start: 2, end: 2 },
      });
      expect((read.content as { text: string }[])[0]!.text).toContain("2: two");

      const search = await client.callTool({
        name: TOOL_INSPECT,
        arguments: { query: "two" },
      });
      const searchText = (search.content as { text: string }[])[0]!.text;
      expect(searchText).toContain("a.ts:2");
      expect(searchText).toContain("[2 matches");

      const list = await client.callTool({ name: TOOL_INSPECT, arguments: {} });
      expect((list.content as { text: string }[])[0]!.text).toContain("a.ts");

      const unsafe = await client.callTool({
        name: TOOL_INSPECT,
        arguments: { path: "../secret" },
      });
      expect((unsafe.content as { text: string }[])[0]!.text).toContain("unavailable");

      const bad = await client.callTool({
        name: TOOL_SUBMIT_FINDING,
        arguments: { file: "a.ts" },
      });
      expect(bad.isError).toBe(true);

      const good = await client.callTool({
        name: TOOL_SUBMIT_FINDING,
        arguments: {
          file: "a.ts",
          line: 2,
          problem: "p",
          example: "e",
          suggestion: "s",
        },
      });
      expect(good.isError).toBeFalsy();
    } finally {
      await client.close();
    }
    const submissions = (await readFile(join(workDir, "submissions.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(submissions).toEqual([
      { file: "a.ts", line: 2, problem: "p", example: "e", suggestion: "s" },
    ]);
    const trace = (await readFile(join(workDir, "trace.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    // 3 traced inspections; the unsafe path is rejected without a trace.
    expect(trace).toHaveLength(3);
    expect(trace[0]).toMatchObject({
      request: { path: "a.ts", start: 2, end: 2 },
      files: ["a.ts"],
    });
  });

  test("verify mode exposes submit_verdict instead of submit_finding", async () => {
    const workDir = await makeWorkDir();
    const client = await connect(workDir, "verify");
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([TOOL_INSPECT, TOOL_SUBMIT_VERDICT].sort());
      const verdict = await client.callTool({
        name: TOOL_SUBMIT_VERDICT,
        arguments: { file: "a.ts", line: 2, verdict: "reject", reason: "not reachable" },
      });
      expect(verdict.isError).toBeFalsy();
      const badVerdict = await client.callTool({
        name: TOOL_SUBMIT_VERDICT,
        arguments: { file: "a.ts", line: 2, verdict: "maybe", reason: "r" },
      });
      expect(badVerdict.isError).toBe(true);
    } finally {
      await client.close();
    }
    const submissions = (await readFile(join(workDir, "submissions.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(submissions).toEqual([
      { file: "a.ts", line: 2, verdict: "reject", reason: "not reachable" },
    ]);
  });
});

test("the verification MCP tool advertises and records evidence-backed decisions", async () => {
  const dir = await makeWorkDir();
  const client = await connect(dir, "verify");
  const decision = {
    file: "a.ts",
    line: 2,
    verdict: "compatibility",
    evidence: "direct",
    reason: "Legacy client depends on the default",
  };
  try {
    const tool = (await client.listTools()).tools.find((t) => t.name === TOOL_SUBMIT_VERDICT);
    expect(tool?.inputSchema.properties?.verdict).toMatchObject({
      enum: ["confirm", "compatibility", "reject", "unverified"],
    });
    expect(tool?.inputSchema.properties?.evidence).toMatchObject({
      enum: ["direct", "unverified"],
    });
    const result = await client.callTool({ name: TOOL_SUBMIT_VERDICT, arguments: decision });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(await readFile(join(dir, "submissions.jsonl"), "utf8"))).toEqual(decision);
  } finally {
    await client.close();
  }
});
