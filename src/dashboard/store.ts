// Persistent JSON store for the dashboard. Keeps a reviews index and an
// annotations ledger in a dedicated data directory, separate from the review
// cache and the GitHub dedup state. Writes are atomic (tmp file + rename) and
// restricted to mode 0600. The store never reads outside its data directory.
//
// All mutations go through a serial write queue so that concurrent HTTP
// requests cannot interleave read-modify-write cycles and lose updates.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Annotation, DashboardData, ReviewEntry } from "./types.ts";

const REVIEWS_FILE = "reviews.json";
const ANNOTATIONS_FILE = "annotations.json";

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
}

async function writeJsonAtomic(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`;
  await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  await rename(tmp, path);
}

/** A simple promise-chain mutex: each mutation waits for the previous one. */
class WriteQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn); // run even if previous failed
    this.tail = result.catch(() => {});
    return result;
  }
}

export class DashboardStore {
  readonly dir: string;
  private readonly queue = new WriteQueue();

  constructor(dir: string) {
    this.dir = dir;
  }

  private get reviewsPath(): string {
    return join(this.dir, REVIEWS_FILE);
  }

  private get annotationsPath(): string {
    return join(this.dir, ANNOTATIONS_FILE);
  }

  async listReviews(): Promise<ReviewEntry[]> {
    const data = await readJson<ReviewEntry[]>(this.reviewsPath, []);
    return data.sort((a, b) => b.reviewedAt.localeCompare(a.reviewedAt));
  }

  async getReview(id: string): Promise<ReviewEntry | undefined> {
    const reviews = await this.listReviews();
    return reviews.find((r) => r.id === id);
  }

  async upsertReview(entry: ReviewEntry): Promise<void> {
    return this.upsertReviews([entry]);
  }

  async upsertReviews(entries: ReviewEntry[]): Promise<void> {
    return this.queue.run(async () => {
      const reviews = await readJson<ReviewEntry[]>(this.reviewsPath, []);
      const byId = new Map(reviews.map((review) => [review.id, review]));
      let changed = false;
      for (const entry of entries) {
        if (JSON.stringify(byId.get(entry.id)) === JSON.stringify(entry)) continue;
        byId.set(entry.id, entry);
        changed = true;
      }
      if (changed) await writeJsonAtomic(this.reviewsPath, [...byId.values()]);
    });
  }

  async listAnnotations(reviewId?: string): Promise<Annotation[]> {
    const data = await readJson<Annotation[]>(this.annotationsPath, []);
    const filtered = reviewId ? data.filter((a) => a.reviewId === reviewId) : data;
    return filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async getAnnotation(id: string): Promise<Annotation | undefined> {
    const data = await readJson<Annotation[]>(this.annotationsPath, []);
    return data.find((a) => a.id === id);
  }

  async putAnnotation(annotation: Annotation): Promise<void> {
    return this.queue.run(async () => {
      const data = await readJson<Annotation[]>(this.annotationsPath, []);
      const index = data.findIndex((a) => a.id === annotation.id);
      if (index >= 0) data[index] = annotation;
      else data.push(annotation);
      await writeJsonAtomic(this.annotationsPath, data);
    });
  }

  /**
   * Mark a finding as false positive, or restore a previous annotation.
   * Serialized through the write queue so concurrent POSTs cannot lose updates.
   */
  async annotate(
    reviewId: string,
    file: string,
    line: number,
    kind: "false-positive" | "confirmed",
    note: string,
  ): Promise<Annotation> {
    return this.queue.run(async () => {
      const id = `${reviewId}:${file}:${line}`;
      const data = await readJson<Annotation[]>(this.annotationsPath, []);
      const existing = data.find((a) => a.id === id);
      const now = new Date().toISOString();
      const annotation: Annotation = {
        id,
        reviewId,
        file,
        line,
        kind,
        note: note.slice(0, 2000),
        createdAt: existing?.createdAt ?? now,
        cancelledAt: kind === "confirmed" ? now : null,
      };
      const index = data.findIndex((a) => a.id === id);
      if (index >= 0) data[index] = annotation;
      else data.push(annotation);
      await writeJsonAtomic(this.annotationsPath, data);
      return annotation;
    });
  }

  /** Cancel an annotation (soft delete: keeps the audit trail). */
  async cancelAnnotation(id: string): Promise<Annotation | undefined> {
    return this.queue.run(async () => {
      const data = await readJson<Annotation[]>(this.annotationsPath, []);
      const index = data.findIndex((a) => a.id === id);
      if (index < 0) return undefined;
      const updated: Annotation = { ...data[index]!, cancelledAt: new Date().toISOString() };
      data[index] = updated;
      await writeJsonAtomic(this.annotationsPath, data);
      return updated;
    });
  }

  /** Active (non-cancelled) annotations for a review, keyed by file:line. */
  async activeAnnotations(reviewId: string): Promise<Map<string, Annotation>> {
    const all = await this.listAnnotations(reviewId);
    const map = new Map<string, Annotation>();
    for (const a of all) {
      if (a.cancelledAt) continue;
      map.set(`${a.file}:${a.line}`, a);
    }
    return map;
  }

  async data(): Promise<DashboardData> {
    const [reviews, annotations] = await Promise.all([
      this.listReviews(),
      this.listAnnotations(),
    ]);
    return { reviews, annotations };
  }
}

/** Default dashboard data directory: .ntreview/dashboard under the cwd. */
export function defaultDataDir(cwd: string = process.cwd()): string {
  return join(cwd, ".ntreview", "dashboard");
}
