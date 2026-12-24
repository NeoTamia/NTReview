// Deduplication store: remembers the head SHA already reviewed for each
// pull request, in a small JSON file replaced atomically and durably (mode
// 0600): it protects against repeated comments, so a write that returned must
// survive a machine crash.
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { writeFileDurable, type DurableIo } from "../durable.ts";

interface Entry {
  headSha: string;
  baseSha: string;
  publish: boolean;
  reviewedAt: string;
  deep?: boolean;
  publishedLines?: string[];
}

/** Lines sent to GitHub whose publication was not confirmed yet. */
export interface PendingPublication {
  headSha: string;
  lines: string[];
}

export class ReviewStore {
  /** `io` is for tests only: it observes the durable writes. */
  constructor(private readonly path: string, private readonly io?: DurableIo) {}

  private async read(): Promise<Record<string, Entry | PendingPublication>> {
    try {
      return JSON.parse(await readFile(this.path, "utf8")) as Record<string, Entry | PendingPublication>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }

  async get(repoFullName: string, pr: number): Promise<Entry | undefined> {
    return (await this.read())[`${repoFullName}#${pr}`] as Entry | undefined;
  }

  /**
   * Publication started but never recorded as finished. It lives beside the
   * review entry, so that an unfinished job does not count as a review.
   */
  async pendingPublication(repoFullName: string, pr: number): Promise<PendingPublication | undefined> {
    return (await this.read())[`${repoFullName}#${pr}:publishing`] as PendingPublication | undefined;
  }

  async setPendingPublication(repoFullName: string, pr: number, value: PendingPublication | undefined): Promise<void> {
    const data = await this.read();
    if (value) data[`${repoFullName}#${pr}:publishing`] = value;
    else delete data[`${repoFullName}#${pr}:publishing`];
    await this.write(data);
  }

  /** Record a finished review. Its published lines replace any pending ones. */

  async set(
    repoFullName: string,
    pr: number,
    headSha: string,
    baseSha: string,
    publish: boolean,
    deep = false,
    publishedLines: string[] = [],
  ): Promise<void> {
    const data = await this.read();
    data[`${repoFullName}#${pr}`] = {
      headSha,
      baseSha,
      publish,
      deep,
      publishedLines,
      reviewedAt: new Date().toISOString(),
    };
    delete data[`${repoFullName}#${pr}:publishing`];
    await this.write(data);
  }

  private async write(data: Record<string, Entry | PendingPublication>): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await writeFileDurable(this.path, JSON.stringify(data, null, 2), this.io ? { io: this.io } : {});
  }
}
