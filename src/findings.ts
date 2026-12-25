// Finding and verdict schemas shared by the MCP tools, the pipeline
// validation and the report. A finding must point at an ADDED line of the new
// side of the diff; the pipeline checks that against the parsed anchors.
export interface Finding {
  file: string;
  line: number;
  problem: string;
  example: string;
  suggestion: string;
  /**
   * Code of the fix alone, shown in a fenced block. Empty when the fix is not
   * code; missing from reports written before the field, whose suggestion may
   * hold the code instead.
   */
  fix_code?: string;
  /** How much the defect matters; missing from reports written before the field. */
  severity?: Severity;
}

export const SEVERITIES = ["critical", "major", "minor"] as const;
export type Severity = (typeof SEVERITIES)[number];
/** What each severity means, for the reviewer and the verifier. */
export const SEVERITY_RULE =
  "critical: a release would be blocked for it: a security hole, data loss, or a crash or wrong result for most " +
  "users. major: a wrong result or a failure for a reachable, ordinary input, or documentation that misleads " +
  "every reader. minor: a rare input, an edge case, or documentation that misleads little.";

export type VerdictEvidence = "direct" | "unverified";

export interface Verdict {
  file: string;
  line: number;
  verdict: "confirm" | "compatibility" | "reject" | "unverified";
  reason: string;
  /** Optional for historical reports; confirmation without direct evidence is downgraded. */
  evidence?: VerdictEvidence;
  /** Severity the verifier finds, which replaces the reviewer's. */
  severity?: Severity;
}

/**
 * Lengths, in characters, the models are asked to keep to. They are targets,
 * not limits: a finding is never refused for going past one, since a refused
 * finding can lose a real bug. The review text shown on GitHub is cut at
 * twice these lengths (github/review-text.ts); the report keeps every word.
 */
export const TARGET_LENGTH = { problem: 300, example: 200, suggestion: 150, verification: 250 } as const;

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
      description: `The smallest compatible fix in one short sentence, at most ${TARGET_LENGTH.suggestion} ` +
        "characters, without its code: the code goes in fix_code.",
    },
    fix_code: {
      type: "string",
      description: "The code of the fix alone, as it should read in the file: a few lines, no backticks, " +
        "no fence, no prose. An empty string when the fix is not code.",
    },
    severity: {
      type: "string",
      enum: SEVERITIES,
      description: SEVERITY_RULE,
    },
  },
  required: ["file", "line", "problem", "example", "suggestion", "fix_code", "severity"],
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
    severity: {
      type: "string",
      enum: SEVERITIES,
      description: `For a confirmation, the severity you find, which may differ from the candidate's. ${SEVERITY_RULE}`,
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
  const keysError = exactKeys(record, ["file", "line", "problem", "example", "suggestion"], ["fix_code", "severity"]);
  if (keysError) return { ok: false, error: keysError };
  const severity = record.severity;
  if (severity !== undefined && !SEVERITIES.includes(severity as Severity)) {
    return { ok: false, error: `severity must be one of ${SEVERITIES.join(", ")}` };
  }
  // A model may send null for "not code".
  const code = record.fix_code === null ? "" : record.fix_code;
  if (code !== undefined && typeof code !== "string") return { ok: false, error: "fix_code must be a string" };
  if (typeof code === "string" && code.length > MAX_TEXT) {
    return { ok: false, error: `fix_code exceeds ${MAX_TEXT} characters: shorten it and submit again` };
  }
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
      ...(typeof code === "string" ? { fix_code: unwrapCode(code) } : {}),
      ...(severity !== undefined ? { severity: severity as Severity } : {}),
    },
  };
}

/**
 * Code with "\n" line breaks, without blank lines around it, nor the fence or
 * the backticks a model may wrap it in anyway, nor shared indentation (see
 * dedent). Idempotent: a finding is parsed more than once.
 */
export function unwrapCode(code: string): string {
  let out = code.replace(/\r\n?/g, "\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  const fenced = out.match(/^[ \t]*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n[ \t]*\1[ \t]*$/);
  // A fence holding another fence is code about Markdown: kept whole, since
  // unwrapping it again on the next parse would change it.
  if (fenced && !/^[ \t]*(?:`{3,}|~{3,})/m.test(fenced[2]!)) out = fenced[2]!.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  const span = out.trim().match(/^`([^`\n]+)`$/);
  return dedent(span ? span[1]!.trim() : out);
}

/** Opening bracket closed by each closing one. */
const OPENS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/**
 * Code without the indentation all its lines share. Code copied from inside a
 * class often has its first line trimmed and the others not; when the first
 * line ends with a bracket that the last line closes, the lines after it are
 * inside that bracket, where indentation means nothing, and lose what they
 * share so the closing bracket lines up with the first line. A header with an
 * indented body (Python, YAML) keeps its indentation. Idempotent.
 */
function dedent(code: string): string {
  const strip = (lines: string[]) => {
    const used = lines.filter((line) => line.trim()).map((line) => line.match(/^[ \t]*/)![0]);
    let common = used[0] ?? "";
    for (const prefix of used) while (!prefix.startsWith(common)) common = common.slice(0, -1);
    return lines.map((line) => line.startsWith(common) ? line.slice(common.length) : line);
  };
  const lines = strip(code.split("\n"));
  const first = lines[0]!.trimEnd();
  const close = lines.at(-1)!.trimStart()[0] ?? "";
  if (lines.length < 2 || !OPENS[close] || !first.endsWith(OPENS[close]!)) return lines.join("\n");
  return [lines[0]!, ...strip(lines.slice(1))].join("\n");
}

export function parseVerdict(raw: unknown): Result<Verdict> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "verdict must be an object" };
  }
  const record = raw as Record<string, unknown>;
  const keysError = exactKeys(record, ["file", "line", "verdict", "reason"], ["evidence", "severity"]);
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
  const severity = record.severity;
  if (severity !== undefined && !SEVERITIES.includes(severity as Severity)) {
    return { ok: false, error: `severity must be one of ${SEVERITIES.join(", ")}` };
  }
  return {
    ok: true,
    value: {
      file: normalizePath(record.file as string),
      line: record.line as number,
      verdict: record.verdict,
      reason: text(record.reason),
      ...(evidence ? { evidence } : {}),
      ...(severity !== undefined ? { severity: severity as Severity } : {}),
    },
  };
}

/** True when file:line is an added line of the new side of the diff. */
export function isAddedLine(anchors: Set<string>, file: string, line: number): boolean {
  return anchors.has(`${file}:${line}`);
}
