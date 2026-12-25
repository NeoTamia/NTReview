// Isolated stdio MCP server spawned by vibe-acp for one review or verify
// session. It exposes only read-only tools over the pinned snapshot
// (inspect_repo) plus submission tools (submit_finding or no_findings in review mode,
// submit_verdict in verify mode). Submissions and the inspection trace are
// appended as JSON lines inside the session work directory (mode 0600).
// Usage: bun review-mcp.ts <workDir> <review|verify>
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createSnapshot, type InspectRequest } from "./snapshot.ts";
import {
  findingInputSchema,
  inspectInputSchema,
  parseFinding,
  parseVerdict,
  verdictInputSchema,
} from "./findings.ts";
import {
  TOOL_INSPECT,
  TOOL_NO_FINDINGS,
  TOOL_SUBMIT_FINDING,
  TOOL_SUBMIT_VERDICT,
} from "./tools.ts";

const workDir = process.argv[2];
const mode = process.argv[3];
if (!workDir || (mode !== "review" && mode !== "verify")) {
  console.error("usage: review-mcp.ts <workDir> <review|verify>");
  process.exit(2);
}

const snapshotFile = JSON.parse(await readFile(join(workDir, "snapshot.json"), "utf8")) as {
  files: Record<string, string>;
  changed: string[];
};
const repo = createSnapshot(
  new Map(Object.entries(snapshotFile.files)),
  snapshotFile.changed ?? [],
);

const submissionTool = mode === "review" ? TOOL_SUBMIT_FINDING : TOOL_SUBMIT_VERDICT;
const submissionSchema = mode === "review" ? findingInputSchema : verdictInputSchema;
const submissionsPath = join(workDir, "submissions.jsonl");
const tracePath = join(workDir, "trace.jsonl");

const server = new Server({ name: "ntreview", version: "0.1.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    ...(mode === "review"
      ? [
          {
            name: TOOL_NO_FINDINGS,
            description: "Finish a review with no findings. Only use if no finding was submitted.",
            inputSchema: { type: "object" as const, properties: {}, additionalProperties: false },
          },
        ]
      : []),
    {
      name: TOOL_INSPECT,
      description:
        "Read-only snapshot of the reviewed revision. Literal case-insensitive search with optional path prefix and zero-based offset (follow next offset), or read numbered lines of one path with 1-based inclusive start/end (100 lines max), or list files with {}.",
      inputSchema: inspectInputSchema,
    },
    {
      name: submissionTool,
      description:
        mode === "review"
          ? "Submit one finding on an added line of the new file. Keep it short: the problem in one or two " +
            "sentences whose first names the defect, one concrete example, the fix in one sentence, and " +
            "its code alone in fix_code, without backticks or fence, and its severity."
          : "Submit the verification verdict (confirm, compatibility, reject or unverified) and whether its " +
            "central premise has direct evidence. The reason says in one or two sentences what you reproduced, " +
            "without restating the finding.",
      inputSchema: submissionSchema,
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  if (params.name === TOOL_INSPECT) {
    const request = (params.arguments ?? {}) as InspectRequest;
    const before = repo.trace.length;
    const text = repo.inspect(request);
    if (repo.trace.length > before) {
      await appendFile(tracePath, JSON.stringify(repo.trace[before]) + "\n", { mode: 0o600 });
    }
    return { content: [{ type: "text", text }] };
  }
  if (mode === "review" && params.name === TOOL_NO_FINDINGS) {
    await appendFile(submissionsPath, "null\n", { mode: 0o600 });
    return { content: [{ type: "text", text: "Recorded empty review. Reply DONE." }] };
  }
  if (params.name !== submissionTool) throw new Error(`Unexpected tool: ${params.name}`);
  const raw = params.arguments ?? {};
  const parsed = mode === "review" ? parseFinding(raw) : parseVerdict(raw);
  if (!parsed.ok) {
    return {
      content: [{ type: "text", text: `Invalid submission: ${parsed.error}` }],
      isError: true,
    };
  }
  await appendFile(submissionsPath, JSON.stringify(parsed.value) + "\n", { mode: 0o600 });
  return {
    content: [{ type: "text", text: "Recorded. Continue or reply DONE." }],
  };
});

await server.connect(new StdioServerTransport());
