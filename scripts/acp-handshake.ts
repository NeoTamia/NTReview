// Verifies the vibe-acp connection WITHOUT any model call: spawns vibe-acp,
// initializes ACP, creates a session with the read-only MCP server and checks
// the model selection. No prompt is sent, so the subscription is not used.
// Usage: bun scripts/acp-handshake.ts [model]
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageMonitor } from "../src/usage.ts";
import { openAcpSession } from "../src/acp.ts";

const refresh = process.argv[2] === "--budget";
const model = process.argv[refresh ? 3 : 2] ?? "mistral-5-0-flash";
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
    if (refresh) {
      const budget = await handle.readBudget();
      if (!budget) throw new Error("Vibe account budget unavailable");
      const path = process.env.NTREVIEW_USAGE_PATH ??
        join(process.env.NTREVIEW_CACHE_DIR ?? ".ntreview/cache", "usage.db");
      const monitor = new UsageMonitor(path, {}, { local: true });
      try {
        monitor.recordBudget(budget);
        console.log("Vibe budget refreshed. No prompt sent.");
      } finally {
        monitor.close();
      }
    } else {
      console.log(`ACP handshake OK — model ${handle.activeModel}. No prompt sent.`);
    }
  } finally {
    handle.close();
  }
} finally {
  await rm(workDir, { recursive: true, force: true });
}
