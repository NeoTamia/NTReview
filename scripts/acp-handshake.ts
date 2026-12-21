// Verifies the vibe-acp connection WITHOUT any model call: spawns vibe-acp,
// initializes ACP, creates a session with the read-only MCP server and checks
// the model selection. No prompt is sent, so the subscription is not used.
// Usage: bun scripts/acp-handshake.ts [model]
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAcpSession } from "../src/acp.ts";

const model = process.argv[2] ?? "mistral-5-0-flash";
const workDir = await mkdtemp(join(tmpdir(), "ntreview-handshake-"));
try {
  await writeFile(
    join(workDir, "snapshot.json"),
    JSON.stringify({ files: { "a.ts": "one\ntwo\n" }, changed: ["a.ts"] }),
    { mode: 0o600 },
  );
  const handle = await openAcpSession({
    model,
    workDir,
    mode: "review",
    signal: AbortSignal.timeout(60_000),
  });
  try {
    if (handle.activeModel !== model) {
      throw new Error(`model mismatch: requested ${model}, active ${handle.activeModel}`);
    }
    console.log(
      `ACP handshake OK — session ${handle.sessionId}, model ${handle.activeModel}, ` +
        "MCP server spawned. No prompt sent, no model called.",
    );
  } finally {
    handle.close();
  }
} finally {
  await rm(workDir, { recursive: true, force: true });
}
