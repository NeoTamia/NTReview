// Durable file replacement. The new content is written to a temporary file in
// the same directory and flushed (fsync) before it replaces the target, then
// the directory is flushed so that the rename itself survives a power loss.
// Without both steps, a machine crash right after a write can bring back the
// previous content, or an empty file, although the write had returned.
import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** File operations used here, injectable so that tests can observe their order. */
export interface DurableIo {
  open: typeof open;
  rename: typeof rename;
  rm: typeof rm;
}

const nodeIo: DurableIo = { open, rename, rm };

/**
 * Replace `path` with `data` atomically and durably (mode 0600 by default).
 * The parent directory must exist. Readers see either the old or the new
 * content, never a partial file.
 */
export async function writeFileDurable(
  path: string,
  data: string,
  options: { mode?: number; io?: DurableIo } = {},
): Promise<void> {
  const io = options.io ?? nodeIo;
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const file = await io.open(tmp, "wx", options.mode ?? 0o600);
    try {
      await file.writeFile(data, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await io.rename(tmp, path);
  } catch (error) {
    await io.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  await syncDirectory(dirname(path), io);
}

/**
 * Flush a directory entry (Linux: fsync on a read-only directory descriptor).
 * Only file systems that cannot flush a directory at all are tolerated.
 */
async function syncDirectory(dir: string, io: DurableIo): Promise<void> {
  const handle = await io.open(dir, "r");
  try {
    await handle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "ENOTSUP") throw error;
  } finally {
    await handle.close();
  }
}

/**
 * Remove the temporary files that writeFileDurable left beside `path` when a
 * process died mid-write. Only call it while no other process writes `path`.
 * Synchronous, so that no write of this process can start meanwhile. Returns
 * the number of files removed; a missing directory removes nothing.
 */
export function removeStaleTemporaries(path: string): number {
  const dir = dirname(path);
  const prefix = basename(path) + ".";
  const pattern = /^\d+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  const stale = entries.filter((name) => name.startsWith(prefix) && pattern.test(name.slice(prefix.length)));
  for (const name of stale) rmSync(join(dir, name), { force: true });
  return stale.length;
}
