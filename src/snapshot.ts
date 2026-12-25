// Read-only, budgeted snapshot of one revision, exposed to the review agent
// through the inspect_repo MCP tool. Adapted from the POC inspect.ts: literal
// case-insensitive search with path prefix and zero-based offset pagination,
// numbered line reads, prioritized hits (changed files, whole words, ".symbol"
// references), a per-session inspection count and character budget, and a
// trace of every request for the report. Arguments are never passed to Git;
// only paths present in the snapshot can be read.
export interface InspectRequest {
  query?: string;
  path?: string;
  offset?: number;
  start?: number;
  end?: number;
}

export interface TraceEntry {
  request: InspectRequest;
  files: string[];
  chars: number;
  next?: number;
}

export interface InspectLimits {
  maxInspections: number;
  maxChars: number;
  maxLinesPerRead: number;
  maxCharsPerRead: number;
  maxQueryLength: number;
  maxPathLength: number;
}

export const DEFAULT_LIMITS: InspectLimits = {
  maxInspections: 20,
  maxChars: 60_000,
  maxLinesPerRead: 100,
  maxCharsPerRead: 5000,
  maxQueryLength: 180,
  maxPathLength: 200,
};

/**
 * Documentation or specification, by its extension: Markdown,
 * reStructuredText or AsciiDoc. Code under a docs directory is code.
 */
export function isDocFile(path: string): boolean {
  return /\.(mdx?|markdown|rst|adoc|asciidoc)$/i.test(path);
}

export function isTestFile(path: string): boolean {
  return (
    /(^|\/)(tests?|__tests__)(\/|$)/i.test(path) ||
    /\.(test|spec)\.[a-z0-9]+$/i.test(path) ||
    /(^|\/)test_[^/]*\.py$/i.test(path) ||
    /(?:Tests?|Spec|IT)\.(?:java|kt|kts)$/.test(path) ||
    /_test\.go$/i.test(path)
  );
}

function unsafePath(path: string): boolean {
  return (
    path.startsWith("/") ||
    path.includes("..") ||
    path === ".git" ||
    path.startsWith(".git/") ||
    path.includes("\0")
  );
}

export function createSnapshot(
  files: Map<string, string>,
  changed: string[] = [],
  limits: InspectLimits = DEFAULT_LIMITS,
) {
  const lines = new Map<string, string[]>(
    [...files].map(([file, text]) => [file, text.replace(/\r\n/g, "\n").trimEnd().split("\n")]),
  );
  const trace: TraceEntry[] = [];
  let remaining = limits.maxChars;

  function inspect(request: InspectRequest): string {
    const {
      query = "",
      path = "",
      offset = 0,
      start = 1,
      end = start + limits.maxLinesPerRead - 1,
    } = request;
    if (
      typeof query !== "string" ||
      query.length > limits.maxQueryLength ||
      typeof path !== "string" ||
      path.length > limits.maxPathLength ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(start) ||
      start < 1 ||
      !Number.isInteger(end) ||
      end < start
    ) {
      return "Invalid inspection request.";
    }
    if (path && unsafePath(path)) return "File or range unavailable";
    if (trace.length >= limits.maxInspections || remaining <= 0) {
      return "Inspection limit reached. Submit your findings now.";
    }

    const matches = new Set<string>();
    const needle = query.toLowerCase();
    let result = "";
    let next: number | undefined;
    const limit = Math.min(remaining, limits.maxCharsPerRead);

    if (needle) {
      // Prefer exact references in code. Show one best hit per file before repeats.
      const hits: { file: string; rank: number; text: string }[] = [];
      for (const [file, fileLines] of lines) {
        if (path && !file.startsWith(path)) continue;
        const priority = (changed.includes(file) ? 2 : 0) + (isTestFile(file) ? 1 : 0);
        const local: { file: string; rank: number; text: string }[] = [];
        for (const [index, line] of fileLines.entries()) {
          const pos = line.toLowerCase().indexOf(needle);
          if (pos < 0) continue;
          const whole =
            !/\w/.test(line[pos - 1] ?? "") && !/\w/.test(line[pos + needle.length] ?? "");
          const rank = priority + (whole ? 4 : 0) + (line[pos - 1] === "." ? 8 : 0);
          const from = Math.max(0, pos - 65);
          local.push({
            file,
            rank,
            text: `${file}:${index + 1}: ${line.slice(from, from + 260)}\n`,
          });
        }
        local.sort((a, b) => b.rank - a.rank);
        if (local.length) local[0]!.rank += 16;
        for (const hit of local) hits.push(hit);
      }
      hits.sort((a, b) => b.rank - a.rank);
      let i = offset;
      while (i < hits.length && result.length + hits[i]!.text.length <= limit - 85) {
        matches.add(hits[i]!.file);
        result += hits[i]!.text;
        i++;
      }
      if (i < hits.length && i > offset) next = i;
      result =
        `[${hits.length} matches${next !== undefined ? `, next offset=${next}` : ""}]\n` +
        (result || (i < hits.length ? "Character budget exhausted" : "No matches"));
    } else if (path) {
      const fileLines = lines.get(path);
      if (fileLines && start <= fileLines.length) {
        matches.add(path);
        let i = start - 1;
        const last = Math.min(end, fileLines.length, start + limits.maxLinesPerRead - 1);
        while (i < last) {
          const row = `${i + 1}: ${fileLines[i]}\n`;
          if (result && result.length + row.length > limit - 50) break;
          result += row;
          i++;
        }
        if (i < Math.min(end, fileLines.length) || result.length > limit) {
          result = `[Truncated, next start=${i + 1}]\n${result}`;
        }
      } else {
        result = "File or range unavailable";
      }
    } else {
      result = [...lines.keys()].join("\n");
    }

    const text = result.slice(0, limit);
    remaining -= text.length;
    trace.push({ request, files: [...matches], chars: text.length, next });
    return (
      text +
      `\n[${limits.maxInspections - trace.length} inspections and ${remaining} characters left]`
    );
  }

  return { inspect, trace, changed, lines };
}

export type Snapshot = ReturnType<typeof createSnapshot>;
