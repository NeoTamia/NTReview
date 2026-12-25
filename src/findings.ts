// Finding and verdict schemas shared by the MCP tools, the pipeline
// validation and the report. A finding must point at an ADDED line of the new
// side of the diff; the pipeline checks that against the parsed anchors.
export interface Finding {
  file: string;
  line: number;
  problem: string;
  example: string;
  suggestion: string;
}

export type VerdictEvidence = "direct" | "unverified";

export interface Verdict {
  file: string;
  line: number;
  verdict: "confirm" | "compatibility" | "reject" | "unverified";
  reason: string;
  /** Optional for historical reports; confirmation without direct evidence is downgraded. */
  evidence?: VerdictEvidence;
}

/**
 * Lengths, in characters, the models are asked to keep to. They are targets,
 * not limits: a finding is never refused for going past one, since a refused
 * finding can lose a real bug. The review text shown on GitHub is cut at
 * twice these lengths (github/review-text.ts); the report keeps every word.
 */
export const TARGET_LENGTH = { problem: 300, example: 200, suggestion: 300, verification: 250 } as const;

export const findingInputSchema = {
  type: "object",
  properties: {
    file: { type: "string", description: "Repository-relative path of the changed file" },
    line: { type: "integer", description: "1-based line number of an ADDED line in the new file" },
    problem: {
      type: "string",
      description: `One or two sentences, at most ${TARGET_LENGTH.problem} characters. The first sentence ` +
        "names the defect plainly and is used as the title. No recap of code or docs visible in the diff.",
    },
    example: {
      type: "string",
      description: `One concrete input, its wrong result and the expected one, ideally one line, at most ` +
        `${TARGET_LENGTH.example} characters.`,
    },
    suggestion: {
      type: "string",
      description: "The smallest compatible fix, code first, always in `inline code` or a fenced block, " +
        `then at most one short sentence, at most ${TARGET_LENGTH.suggestion} characters.`,
    },
  },
  required: ["file", "line", "problem", "example", "suggestion"],
  additionalProperties: false,
} as const;

export const verdictInputSchema = {
  type: "object",
  properties: {
    file: { type: "string" },
    line: { type: "integer" },
    verdict: { type: "string", enum: ["confirm", "compatibility", "reject", "unverified"] },
    reason: {
      type: "string",
      description: `Evidence for the decision in one or two sentences, at most ${TARGET_LENGTH.verification} ` +
        "characters: what you checked or reproduced and the result. Do not restate the finding.",
    },
    evidence: {
      type: "string",
      enum: ["direct", "unverified"],
      description: "Whether the central premise was directly checked",
    },
  },
  required: ["file", "line", "verdict", "reason"],
  additionalProperties: false,
} as const;

export const inspectInputSchema = {
  type: "object",
  properties: {
    query: { type: "string", description: "Literal case-insensitive search query" },
    path: { type: "string", description: "Path prefix (search) or exact file path (read)" },
    offset: { type: "integer", description: "Zero-based result offset for search pagination" },
    start: { type: "integer", description: "1-based first line to read" },
    end: { type: "integer", description: "1-based last line to read (inclusive)" },
  },
  additionalProperties: false,
} as const;

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const MAX_FILE = 300;
/**
 * Hard bound of a text field. The tool refuses a longer one with an error the
 * model reads and can resubmit from; it only stops runaway text, far above
 * TARGET_LENGTH.
 */
const MAX_TEXT = 1500;

function checkString(value: unknown, field: string, max: number): string | null {
  if (typeof value !== "string") return `${field} must be a string`;
  if (!value.trim()) return `${field} must not be empty`;
  if (value.length > max) return `${field} exceeds ${max} characters: shorten it and submit again`;
  return null;
}

/** Trimmed text with "\n" line breaks: a lone "\r" is a line break for Markdown too. */
function text(value: unknown): string {
  return (value as string).replace(/\r\n?/g, "\n").trim();
}

function checkLine(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 10_000_000) {
    return "line must be an integer between 1 and 10000000";
  }
  return null;
}

function exactKeys(raw: Record<string, unknown>, keys: string[], optionalKeys: string[] = []): string | null {
  const allowed = [...keys, ...optionalKeys];
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) return `unexpected key ${JSON.stringify(key)}`;
  }
  for (const key of keys) {
    if (!(key in raw)) return `missing key ${JSON.stringify(key)}`;
  }
  return null;
}

/**
 * Path as written in the diff: trimmed, without a leading "./" (models often
 * write ./src/a.ts). Other forms (a/ or b/ prefixes, old names) are left alone.
 */
function normalizePath(file: string): string {
  return file.trim().replace(/^(?:\.\/)+/, "");
}

export function parseFinding(raw: unknown): Result<Finding> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "finding must be an object" };
  }
  const record = raw as Record<string, unknown>;
  const keysError = exactKeys(record, ["file", "line", "problem", "example", "suggestion"]);
  if (keysError) return { ok: false, error: keysError };
  for (const [field, max] of [
    ["file", MAX_FILE],
    ["problem", MAX_TEXT],
    ["example", MAX_TEXT],
    ["suggestion", MAX_TEXT],
  ] as const) {
    const error = checkString(record[field], field, max);
    if (error) return { ok: false, error };
  }
  const lineError = checkLine(record.line);
  if (lineError) return { ok: false, error: lineError };
  return {
    ok: true,
    value: {
      file: normalizePath(record.file as string),
      line: record.line as number,
      problem: text(record.problem),
      example: text(record.example),
      suggestion: text(record.suggestion),
    },
  };
}

export function parseVerdict(raw: unknown): Result<Verdict> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "verdict must be an object" };
  }
  const record = raw as Record<string, unknown>;
  const keysError = exactKeys(record, ["file", "line", "verdict", "reason"], ["evidence"]);
  if (keysError) return { ok: false, error: keysError };
  const fileError = checkString(record.file, "file", MAX_FILE);
  if (fileError) return { ok: false, error: fileError };
  const lineError = checkLine(record.line);
  if (lineError) return { ok: false, error: lineError };
  if (
    record.verdict !== "confirm" &&
    record.verdict !== "compatibility" &&
    record.verdict !== "reject" &&
    record.verdict !== "unverified"
  ) {
    return { ok: false, error: 'verdict must be "confirm", "compatibility", "reject" or "unverified"' };
  }
  const reasonError = checkString(record.reason, "reason", MAX_TEXT);
  if (reasonError) return { ok: false, error: reasonError };
  const evidence = record.evidence;
  if (evidence !== undefined && evidence !== "direct" && evidence !== "unverified") {
    return { ok: false, error: 'evidence must be "direct" or "unverified"' };
  }
  return {
    ok: true,
    value: {
      file: normalizePath(record.file as string),
      line: record.line as number,
      verdict: record.verdict,
      reason: text(record.reason),
      ...(evidence ? { evidence } : {}),
    },
  };
}

/** True when file:line is an added line of the new side of the diff. */
export function isAddedLine(anchors: Set<string>, file: string, line: number): boolean {
  return anchors.has(`${file}:${line}`);
}
