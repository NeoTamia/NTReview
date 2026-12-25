// Per-repository configuration (.ntreview.yml). The file is read from a
// trusted revision of the BASE branch (never from the pull request head),
// through `git cat-file` on a regular blob, without checkout and without
// executing anything from the repository. It is parsed by a deliberately
// small YAML subset parser (maps, lists of scalars, quoted or plain strings,
// integers) with no anchors, aliases, tags, multi-line scalars or merges, then
// validated strictly: unknown keys, wrong types or out-of-range values reject
// the whole file and the review fails closed rather than silently ignoring an
// exclusion. Everything is bounded (file size, lines, list lengths, string
// lengths). Global settings always win: models must belong to the Vibe
// allowlist (and to the operator list when set), max_findings can only lower
// the global cap, and nothing here can enable publication or lift a quota.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { gitEnv } from "./git.ts";
import { VIBE_MODEL_IDS } from "./provider.ts";

const execFileAsync = promisify(execFile);

export const REPO_CONFIG_FILE = ".ntreview.yml";
export const MAX_CONFIG_BYTES = 16 * 1024;
const MAX_LINES = 400;
const MAX_RULES = 20;
const MAX_RULE_CHARS = 300;
const MAX_IGNORE = 50;
const MAX_PATTERN_CHARS = 200;

export { VIBE_MODEL_IDS };

/** Verification always stays on a GLM model. */
export const VERIFY_MODEL_IDS = ["zai-glm-5-3", "zai-glm-5-3-flash"] as const;

/** Bundled skills a repository may opt into. Never loaded from the repository. */
export const SAFE_SKILLS = ["java", "kotlin", "typescript", "minecraft"] as const;
export type SafeSkill = (typeof SAFE_SKILLS)[number];

export interface RepoConfig {
  models: { review?: string; verify?: string };
  rules: string[];
  ignore: string[];
  skills: SafeSkill[];
  deepseekThreshold?: number;
  maxFindings?: number;
  /** The verifier may run code in a sandbox, when the operator set a runner up. */
  execution?: boolean;
}

export class RepoConfigError extends Error {
  constructor(readonly errors: string[]) {
    super(`Invalid ${REPO_CONFIG_FILE}: ${errors.join("; ")}`);
    this.name = "RepoConfigError";
  }
}

// ---------------------------------------------------------------------------
// Strict YAML subset
// ---------------------------------------------------------------------------

type Scalar = string | number | boolean | null;
type Node = Scalar | Node[] | { [key: string]: Node };

interface Line {
  no: number;
  indent: number;
  text: string;
}

const KEY = /^[a-z][a-z0-9_]{0,40}$/;

/** Quotes are special at the start of a scalar, not inside plain text. */
function quoteStartsBlockScalar(raw: string, index: number): boolean {
  const prefix = raw.slice(0, index);
  if (/^\s*$/.test(prefix) || /^\s*-\s+$/.test(prefix)) return true;
  if (/^\s*[a-z][a-z0-9_]{0,40}:\s+$/.test(prefix)) return true;
  if (!/^\s*[a-z][a-z0-9_]{0,40}:\s*\[/.test(prefix)) return false;
  const last = prefix.trimEnd().at(-1);
  return last === "[" || last === ",";
}

function quoteStartsFlowItem(body: string, index: number): boolean {
  const prefix = body.slice(0, index);
  return /^\s*$/.test(prefix) || /,\s*$/.test(prefix);
}

function stripComment(raw: string, no: number): string {
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (quote) {
      if (quote === '"' && c === "\\") i++;
      else if (c === quote) {
        if (quote === "'" && raw[i + 1] === "'") i++;
        else quote = null;
      }
    } else if ((c === '"' || c === "'") && quoteStartsBlockScalar(raw, i)) {
      quote = c;
    } else if (c === "#" && (i === 0 || raw[i - 1] === " ")) {
      return raw.slice(0, i).trimEnd();
    }
  }
  if (quote) throw new Error(`line ${no}: unterminated quoted string`);
  return raw.trimEnd();
}

function parseScalar(raw: string, no: number): Scalar {
  const text = raw.trim();
  if (text === "") return null;
  if (text.startsWith('"')) {
    if (!text.endsWith('"') || text.length < 2) throw new Error(`line ${no}: bad double-quoted string`);
    const body = text.slice(1, -1);
    let out = "";
    for (let i = 0; i < body.length; i++) {
      const c = body[i]!;
      if (c === '"') throw new Error(`line ${no}: bad double-quoted string`);
      if (c !== "\\") {
        out += c;
        continue;
      }
      const next = body[++i];
      if (next === '"' || next === "\\") out += next;
      else throw new Error(`line ${no}: unsupported escape sequence`);
    }
    return out;
  }
  if (text.startsWith("'")) {
    if (!text.endsWith("'") || text.length < 2) throw new Error(`line ${no}: bad single-quoted string`);
    const body = text.slice(1, -1);
    if (/'(?!')/.test(body.replace(/''/g, ""))) throw new Error(`line ${no}: bad single-quoted string`);
    return body.replace(/''/g, "'");
  }
  if (/^[&*!|>%@`{}[\],]/.test(text) || text.startsWith("- ") || text === "-") {
    throw new Error(`line ${no}: unsupported YAML syntax`);
  }
  if (/:(\s|$)/.test(text)) throw new Error(`line ${no}: unexpected mapping`);
  if (text === "true") return true;
  if (text === "false") return false;
  if (text === "null" || text === "~") return null;
  if (/^-?\d{1,9}$/.test(text)) return Number(text);
  return text;
}

function splitFlowItems(body: string, no: number): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quote) {
      if (quote === '"' && c === "\\") i++;
      else if (c === quote) {
        if (quote === "'" && body[i + 1] === "'") i++;
        else quote = null;
      }
    } else if ((c === '"' || c === "'") && quoteStartsFlowItem(body, i)) {
      quote = c;
    } else if (c === ",") {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  if (quote) throw new Error(`line ${no}: unterminated quoted string`);
  parts.push(body.slice(start));
  return parts;
}

function parseFlowList(raw: string, no: number): Scalar[] {
  const text = raw.trim();
  if (!text.endsWith("]")) throw new Error(`line ${no}: unterminated flow list`);
  const body = text.slice(1, -1).trim();
  if (body === "") return [];
  if (/[[\]{}]/.test(body)) throw new Error(`line ${no}: nested flow collections are not supported`);
  return splitFlowItems(body, no).map((part) => {
    const value = parseScalar(part, no);
    if (value === null) throw new Error(`line ${no}: empty flow list item`);
    return value;
  });
}

/** Parse the supported YAML subset into plain data. Throws with a line number. */
export function parseYamlSubset(text: string): Node {
  if (text.includes("\0")) throw new Error("NUL byte in file");
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  if (rawLines.length > MAX_LINES) throw new Error(`more than ${MAX_LINES} lines`);
  const lines: Line[] = [];
  rawLines.forEach((raw, index) => {
    const no = index + 1;
    if (/\t/.test(raw.match(/^\s*/)![0])) throw new Error(`line ${no}: tabs are not allowed for indentation`);
    if (index === 0 && raw.trim() === "---") return;
    if (raw.trim() === "---" || raw.trim() === "...") throw new Error(`line ${no}: multiple documents are not supported`);
    const stripped = stripComment(raw, no);
    if (stripped.trim() === "") return;
    const indent = stripped.length - stripped.trimStart().length;
    if (indent % 2 !== 0) throw new Error(`line ${no}: indentation must use multiples of two spaces`);
    lines.push({ no, indent, text: stripped.trim() });
  });
  let pos = 0;

  function parseBlock(indent: number, depth: number): Node {
    if (depth > 3) throw new Error(`line ${lines[pos]?.no ?? 0}: nesting too deep`);
    const first = lines[pos];
    if (!first || first.indent !== indent) throw new Error(`line ${first?.no ?? 0}: bad indentation`);
    if (first.text === "-" || first.text.startsWith("- ")) {
      const list: Node[] = [];
      while (pos < lines.length && lines[pos]!.indent === indent) {
        const line = lines[pos]!;
        if (line.text !== "-" && !line.text.startsWith("- ")) throw new Error(`line ${line.no}: expected a list item`);
        const item = line.text.slice(1).trim();
        if (item === "") throw new Error(`line ${line.no}: empty list item`);
        if (item.startsWith("[")) throw new Error(`line ${line.no}: nested lists are not supported`);
        list.push(parseScalar(item, line.no));
        pos++;
      }
      return list;
    }
    const map: { [key: string]: Node } = Object.create(null);
    while (pos < lines.length && lines[pos]!.indent === indent) {
      const line = lines[pos]!;
      const colon = line.text.indexOf(":");
      if (colon <= 0) throw new Error(`line ${line.no}: expected "key: value"`);
      const key = line.text.slice(0, colon);
      if (!KEY.test(key)) throw new Error(`line ${line.no}: invalid key ${JSON.stringify(key.slice(0, 40))}`);
      if (Object.hasOwn(map, key)) throw new Error(`line ${line.no}: duplicate key ${key}`);
      const rest = line.text.slice(colon + 1);
      if (rest !== "" && !rest.startsWith(" ")) throw new Error(`line ${line.no}: expected a space after ":"`);
      pos++;
      const value = rest.trim();
      if (value === "") {
        const next = lines[pos];
        if (next && next.indent > indent) {
          if (next.indent !== indent + 2) throw new Error(`line ${next.no}: bad indentation`);
          map[key] = parseBlock(indent + 2, depth + 1);
        } else {
          map[key] = null;
        }
      } else if (value.startsWith("[")) {
        map[key] = parseFlowList(value, line.no);
      } else {
        map[key] = parseScalar(value, line.no);
      }
    }
    if (pos < lines.length && lines[pos]!.indent > indent) throw new Error(`line ${lines[pos]!.no}: bad indentation`);
    return map;
  }

  if (lines.length === 0) return Object.create(null);
  const root = parseBlock(0, 0);
  if (pos < lines.length) throw new Error(`line ${lines[pos]!.no}: bad indentation`);
  return root;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function isMap(node: Node | undefined): node is { [key: string]: Node } {
  return typeof node === "object" && node !== null && !Array.isArray(node);
}

/**
 * Glob syntax accepted in `ignore`: path segments of [A-Za-z0-9._@+-] plus
 * `*` (within a segment), `?` (one character) and `**` (whole segment).
 * Patterns are anchored at the repository root. No negation, classes, braces,
 * backslashes, absolute paths or parent segments.
 */
export function validIgnorePattern(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > MAX_PATTERN_CHARS) return false;
  if (pattern.startsWith("/") || pattern.endsWith("/") || pattern.includes("//")) return false;
  if (!/^[A-Za-z0-9._@+*?/-]+$/.test(pattern)) return false;
  for (const segment of pattern.split("/")) {
    if (segment === "." || segment === "..") return false;
    if (segment.includes("**") && segment !== "**") return false;
  }
  return true;
}

export interface ConfigLimits {
  /** Operator allowlist of models (subset of VIBE_MODEL_IDS). */
  allowedModels?: readonly string[];
  /** Global cap on verified candidates; the repository can only lower it. */
  maxFindings?: number;
}

/** Validate parsed data. Collects every error; throws RepoConfigError. */
export function validateRepoConfig(data: Node, limits: ConfigLimits = {}): RepoConfig {
  const errors: string[] = [];
  const config: RepoConfig = { models: {}, rules: [], ignore: [], skills: [] };
  if (!isMap(data)) throw new RepoConfigError(["the root must be a mapping"]);
  const allowed = new Set<string>(limits.allowedModels ?? VIBE_MODEL_IDS);
  const known = new Set(["version", "models", "rules", "ignore", "skills", "deepseek", "max_findings", "execution"]);
  for (const key of Object.keys(data)) if (!known.has(key)) errors.push(`unknown key "${key}"`);
  if (data.version !== 1) errors.push('"version" must be 1');

  const stringList = (key: string, max: number, maxChars: number): string[] => {
    const value = data[key];
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
      errors.push(`"${key}" must be a list`);
      return [];
    }
    if (value.length > max) errors.push(`"${key}" accepts at most ${max} entries`);
    const out: string[] = [];
    for (const item of value.slice(0, max)) {
      if (typeof item !== "string" || item.trim() === "") {
        errors.push(`"${key}" entries must be non-empty strings`);
        continue;
      }
      if (item.length > maxChars) {
        errors.push(`"${key}" entries are limited to ${maxChars} characters`);
        continue;
      }
      if (/[\u0000-\u001f\u007f\u0085\u2028\u2029]/.test(item)) {
        errors.push(`"${key}" entries must be single-line text`);
        continue;
      }
      out.push(item.trim());
    }
    return out;
  };

  if (data.models !== undefined && data.models !== null) {
    if (!isMap(data.models)) errors.push('"models" must be a mapping');
    else {
      for (const key of Object.keys(data.models)) {
        if (key !== "review" && key !== "verify") errors.push(`unknown key "models.${key}"`);
      }
      const review = data.models.review;
      if (review !== undefined && review !== null) {
        if (typeof review !== "string" || !allowed.has(review)) errors.push('"models.review" is not an allowed Vibe model');
        else config.models.review = review;
      }
      const verify = data.models.verify;
      if (verify !== undefined && verify !== null) {
        if (typeof verify !== "string" || !(VERIFY_MODEL_IDS as readonly string[]).includes(verify) || !allowed.has(verify)) {
          errors.push('"models.verify" must be an allowed GLM model');
        } else config.models.verify = verify;
      }
    }
  }

  config.rules = stringList("rules", MAX_RULES, MAX_RULE_CHARS);
  for (const pattern of stringList("ignore", MAX_IGNORE, MAX_PATTERN_CHARS)) {
    if (!validIgnorePattern(pattern)) errors.push(`invalid ignore pattern ${JSON.stringify(pattern)}`);
    else config.ignore.push(pattern);
  }
  for (const skill of stringList("skills", SAFE_SKILLS.length, 40)) {
    if (!(SAFE_SKILLS as readonly string[]).includes(skill)) errors.push(`unknown skill ${JSON.stringify(skill)}`);
    else if (!config.skills.includes(skill as SafeSkill)) config.skills.push(skill as SafeSkill);
  }

  if (data.deepseek !== undefined && data.deepseek !== null) {
    if (!isMap(data.deepseek)) errors.push('"deepseek" must be a mapping');
    else {
      for (const key of Object.keys(data.deepseek)) {
        if (key !== "threshold") errors.push(`unknown key "deepseek.${key}"`);
      }
      const t = data.deepseek.threshold;
      if (t !== undefined && t !== null) {
        if (typeof t !== "number" || !Number.isInteger(t) || t < 1 || t > 100_000) {
          errors.push('"deepseek.threshold" must be an integer between 1 and 100000');
        } else config.deepseekThreshold = t;
      }
    }
  }

  const mf = data.max_findings;
  if (mf !== undefined && mf !== null) {
    if (typeof mf !== "number" || !Number.isInteger(mf) || mf < 1 || mf > 20) {
      errors.push('"max_findings" must be an integer between 1 and 20');
    } else config.maxFindings = limits.maxFindings !== undefined ? Math.min(mf, limits.maxFindings) : mf;
  }

  if (data.execution !== undefined && data.execution !== null) {
    if (typeof data.execution !== "boolean") errors.push('"execution" must be true or false');
    else config.execution = data.execution;
  }

  if (errors.length) throw new RepoConfigError(errors.slice(0, 20));
  return config;
}

/** Parse and validate the text of a .ntreview.yml file. */
export function parseRepoConfig(text: string, limits: ConfigLimits = {}): RepoConfig {
  if (Buffer.byteLength(text, "utf8") > MAX_CONFIG_BYTES) {
    throw new RepoConfigError([`file larger than ${MAX_CONFIG_BYTES} bytes`]);
  }
  let data: Node;
  try {
    data = parseYamlSubset(text);
  } catch (error) {
    throw new RepoConfigError([error instanceof Error ? error.message : String(error)]);
  }
  return validateRepoConfig(data, limits);
}

/** Operator allowlist from NTREVIEW_ALLOWED_MODELS (comma separated). */
export function allowedModelsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const raw = env.NTREVIEW_ALLOWED_MODELS;
  if (raw === undefined || raw.trim() === "") return undefined;
  const models = raw.split(",").map((m) => m.trim()).filter(Boolean);
  for (const model of models) {
    if (!(VIBE_MODEL_IDS as readonly string[]).includes(model)) {
      throw new Error(`NTREVIEW_ALLOWED_MODELS: unsupported Vibe model ${JSON.stringify(model)}`);
    }
  }
  return models;
}

// ---------------------------------------------------------------------------
// Ignore matching (git "glob" pathspec semantics for the accepted syntax)
// ---------------------------------------------------------------------------

function segmentRegex(segment: string): string {
  return segment
    .split("")
    .map((c) => (c === "*" ? "[^/]*" : c === "?" ? "[^/]" : c.replace(/[.+^${}()|[\]\\-]/g, "\\$&")))
    .join("");
}

/** Compile patterns into a predicate. A pattern also matches everything below a matched directory. */
export function compileIgnore(patterns: readonly string[]): (path: string) => boolean {
  if (patterns.length === 0) return () => false;
  const regexes = patterns.map((pattern) => {
    const parts = pattern.split("/");
    let source = "";
    parts.forEach((part, index) => {
      const last = index === parts.length - 1;
      if (part === "**") source += last ? ".*" : "(?:[^/]+/)*";
      else source += segmentRegex(part) + (last ? "" : "/");
    });
    return new RegExp(`^${source}(?:/.*)?$`, "s");
  });
  return (path: string) => {
    // Git wildmatch is byte-oriented: `?` consumes one UTF-8 byte, not one
    // Unicode code point. Latin-1 gives us one JS code unit per input byte.
    const bytes = Buffer.from(path, "utf8").toString("latin1");
    return regexes.some((re) => re.test(bytes));
  };
}

/**
 * Git pathspecs excluding the patterns, for `git diff -- <pathspecs>`. Each
 * pattern is also excluded as a directory (`P/**`) so Git matches exactly
 * what compileIgnore() matches.
 */
export function ignorePathspecs(patterns: readonly string[]): string[] {
  return patterns.flatMap((p) => [`:(exclude,glob)${p}`, `:(exclude,glob)${p}/**`]);
}

// ---------------------------------------------------------------------------
// Loading from a trusted revision
// ---------------------------------------------------------------------------

export type RepoConfigLoad =
  | { status: "absent"; revision: string }
  | { status: "loaded"; revision: string; config: RepoConfig };

/**
 * Read .ntreview.yml from a resolved commit of the trusted base side. Only a
 * regular blob at the repository root is accepted (no symlink, no submodule);
 * its size is checked before reading. Throws RepoConfigError when invalid.
 */
export async function loadRepoConfig(
  repo: string,
  revision: string,
  limits: ConfigLimits = {},
): Promise<RepoConfigLoad> {
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error("Configuration revision must be a resolved SHA");
  const { stdout: tree } = await execFileAsync(
    "git",
    ["-C", repo, "ls-tree", "-z", revision, "--", REPO_CONFIG_FILE],
    { maxBuffer: 64 * 1024, env: gitEnv() },
  );
  const entry = tree.split("\0").find(Boolean);
  if (!entry) return { status: "absent", revision };
  const match = entry.match(/^(\d{6}) (\w+) ([0-9a-f]{40})\t(.+)$/);
  if (!match || match[4] !== REPO_CONFIG_FILE) return { status: "absent", revision };
  if (match[2] !== "blob" || (match[1] !== "100644" && match[1] !== "100755")) {
    throw new RepoConfigError(["must be a regular file (symlinks and submodules are refused)"]);
  }
  const oid = match[3]!;
  const { stdout: size } = await execFileAsync("git", ["-C", repo, "cat-file", "-s", oid], { env: gitEnv() });
  if (Number(size.trim()) > MAX_CONFIG_BYTES) {
    throw new RepoConfigError([`file larger than ${MAX_CONFIG_BYTES} bytes`]);
  }
  const { stdout: text } = await execFileAsync("git", ["-C", repo, "cat-file", "blob", oid], {
    maxBuffer: MAX_CONFIG_BYTES + 1024,
    env: gitEnv(),
  });
  return { status: "loaded", revision, config: parseRepoConfig(text, limits) };
}
