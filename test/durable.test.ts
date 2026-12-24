import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { writeFileDurable, type DurableIo } from "../src/durable.ts";
import { WebhookQueue } from "../src/github/queue.ts";
import { ReviewStore } from "../src/github/store.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ntreview-durable-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Real file operations that record each flush and rename, in order. */
function recordingIo(steps: string[], failRename = false): DurableIo {
  return {
    open: (async (path: string, flags: string, mode?: number) => {
      const handle = await open(path, flags, mode);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        steps.push(`sync ${path === dir ? "dir" : "tmp"}`);
        return sync();
      };
      return handle;
    }) as DurableIo["open"],
    rename: (async (from: string, to: string) => {
      steps.push(`rename ${basename(to)}`);
      if (failRename) throw Object.assign(new Error("rename failed"), { code: "EIO" });
      return rename(from, to);
    }) as DurableIo["rename"],
    rm,
  };
}

test("the temporary file is flushed before the rename, the directory after it", async () => {
  const steps: string[] = [];
  const path = join(dir, "state.json");
  await writeFileDurable(path, "{}", { io: recordingIo(steps) });
  expect(steps).toEqual(["sync tmp", "rename state.json", "sync dir"]);
  expect(readFileSync(path, "utf8")).toBe("{}");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readdirSync(dir)).toEqual(["state.json"]);
});

test("a failed replacement keeps the old content and leaves no temporary file", async () => {
  const path = join(dir, "state.json");
  await writeFileDurable(path, "old");
  const steps: string[] = [];
  await expect(writeFileDurable(path, "new", { io: recordingIo(steps, true) })).rejects.toThrow("rename failed");
  expect(steps).toEqual(["sync tmp", "rename state.json"]);
  expect(readFileSync(path, "utf8")).toBe("old");
  expect(readdirSync(dir)).toEqual(["state.json"]);
});

test("the review state goes through the durable writer", async () => {
  const store = new ReviewStore(join(dir, "nested", "reviewed.json"));
  await store.setPendingPublication("octo/demo", 1, { headSha: "h", lines: ["a.ts:1"] });
  expect(await new ReviewStore(join(dir, "nested", "reviewed.json")).pendingPublication("octo/demo", 1))
    .toEqual({ headSha: "h", lines: ["a.ts:1"] });
  expect(readdirSync(join(dir, "nested"))).toEqual(["reviewed.json"]);
});

test("the queue syncs every commit, so the publication marker is on disk before GitHub is called", () => {
  const path = join(dir, "queue.db");
  const queue = new WebhookQueue(path);
  queue.close();
  // synchronous is per connection: read it through the queue's own setup.
  const probe = new WebhookQueue(path) as unknown as { db: Database };
  expect(probe.db.query("PRAGMA synchronous").get()).toEqual({ synchronous: 2 });
  expect(probe.db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
  (probe as unknown as WebhookQueue).close();
});
