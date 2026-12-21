// Deduplication store: remembers the head SHA already reviewed for each
// pull request, in a small JSON file written atomically (mode 0600).
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

interface Entry {
  headSha: string;
  baseSha: string;
  publish: boolean;
  reviewedAt: string;
  deep?: boolean;
  publishedLines?: string[];
}

export class ReviewStore {
  constructor(private readonly path: string) {}

  private async read(): Promise<Record<string, Entry>> {
    try {
      return JSON.parse(await readFile(this.path, "utf8")) as Record<string, Entry>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }

  async get(repoFullName: string, pr: number): Promise<Entry | undefined> {
    return (await this.read())[`${repoFullName}#${pr}`];
  }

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
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    await rename(tmp, this.path);
  }
}
