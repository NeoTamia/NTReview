// OSV.dev dependency vulnerability scanner.
//
// Parses dependency manifest changes from the diff (package.json, requirements.txt,
// Cargo.toml, go.mod, etc.), queries the OSV.dev batch API for known vulnerabilities,
// and returns findings with critical severity. Deterministic: no LLM, no quota.
//
// OSV.dev aggregates GitHub Advisories, npm, PyPI, crates.io, Go, Maven, RubyGems,
// and more. The API is free and unauthenticated.
import type { DiffSection } from "./git.ts";
import type { Finding } from "./findings.ts";

const OSV_BATCH_URL = "https://api.osv.dev/v1/querybatch";
const OSV_QUERY_URL = "https://api.osv.dev/v1/query";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_QUERIES_PER_BATCH = 1000;

/** Dependency manifest files we know how to parse. */
const MANIFEST_PATTERNS: { pattern: RegExp; ecosystem: string; parse: (addedLines: string[]) => DepRef[] }[] = [
  {
    pattern: /(^|\/)package\.json$/,
    ecosystem: "npm",
    parse: parsePackageJson,
  },
  {
    pattern: /(^|\/)(requirements[^/]*\.txt|pyproject\.toml|setup\.py|setup\.cfg|Pipfile)$/,
    ecosystem: "PyPI",
    parse: parsePythonDeps,
  },
  {
    pattern: /(^|\/)Cargo\.toml$/,
    ecosystem: "crates.io",
    parse: parseCargoToml,
  },
  {
    pattern: /(^|\/)go\.mod$/,
    ecosystem: "Go",
    parse: parseGoMod,
  },
  {
    pattern: /(^|\/)(pom\.xml|build\.gradle|build\.gradle\.kts)$/,
    ecosystem: "Maven",
    parse: parseMavenDeps,
  },
  {
    pattern: /(^|\/)Gemfile$/,
    ecosystem: "RubyGems",
    parse: parseGemfile,
  },
];

export interface DepRef {
  name: string;
  version: string;
  ecosystem: string;
}

export interface OsvVulnerability {
  id: string;
  summary: string;
  severity: string;
  aliases: string[];
  affected: { package: { name: string; ecosystem: string }; ranges: unknown[] }[];
  references: { type: string; url: string }[];
}

export interface OsvScanResult {
  findings: Finding[];
  scanned: { file: string; deps: number; vulnerabilities: number }[];
  error?: string;
}

// ---------- Manifest parsers (extract from added diff lines) ----------

function parsePackageJson(addedLines: string[]): DepRef[] {
  const deps: DepRef[] = [];
  // Match lines like: "express": "^4.18.2", or "express": "4.18.2"
  const lineRe = /^\s*"([^"]+)"\s*:\s*"([~^<>=]*\d[^"]*)"/;
  for (const line of addedLines) {
    const m = line.match(lineRe);
    if (!m) continue;
    const name = m[1];
    // Skip non-dependency fields
    if (["name", "version", "description", "main", "scripts", "author", "license"].includes(name)) continue;
    const version = m[2].replace(/^[~^<>=\s]+/, "");
    if (!version || version.includes(" ") || version.includes("||")) continue;
    deps.push({ name, version, ecosystem: "npm" });
  }
  return deps;
}

function parsePythonDeps(addedLines: string[]): DepRef[] {
  const deps: DepRef[] = [];
  // requirements.txt: package==1.2.3 or package>=1.2.3
  const reqRe = /^\s*([a-zA-Z0-9_-]+)\s*[<>=!~]+\s*([0-9][^\s;#]*)/;
  // pyproject.toml: "package>=1.2.3" or package = "1.2.3"
  const tomlRe = /^\s*"?([a-zA-Z0-9_-]+)"?\s*=\s*"([<>=!~]*\s*[0-9][^"]*)"/;
  for (const line of addedLines) {
    let m = line.match(reqRe);
    if (!m) m = line.match(tomlRe);
    if (!m) continue;
    const version = m[2].replace(/^[<>=!~\s]+/, "").split(",")[0].trim();
    if (!version) continue;
    deps.push({ name: m[1], version, ecosystem: "PyPI" });
  }
  return deps;
}

function parseCargoToml(addedLines: string[]): DepRef[] {
  const deps: DepRef[] = [];
  // Cargo.toml: package = "1.2.3" or package = { version = "1.2.3" }
  const simpleRe = /^\s*([a-zA-Z0-9_-]+)\s*=\s*"([0-9][^"]*)"/;
  const complexRe = /^\s*([a-zA-Z0-9_-]+)\s*=\s*\{[^}]*version\s*=\s*"([0-9][^"]*)"/;
  for (const line of addedLines) {
    const m = line.match(simpleRe) || line.match(complexRe);
    if (!m) continue;
    deps.push({ name: m[1], version: m[2], ecosystem: "crates.io" });
  }
  return deps;
}

function parseGoMod(addedLines: string[]): DepRef[] {
  const deps: DepRef[] = [];
  // go.mod: module/path v1.2.3
  const goRe = /^\s*([a-zA-Z0-9._~\/\-]+)\s+(v[0-9][^\s]*)/;
  for (const line of addedLines) {
    const m = line.match(goRe);
    if (!m) continue;
    // Skip go directive and toolchain
    if (m[1] === "go" || m[1] === "toolchain") continue;
    deps.push({ name: m[1], version: m[2], ecosystem: "Go" });
  }
  return deps;
}

function parseMavenDeps(addedLines: string[]): DepRef[] {
  const deps: DepRef[] = [];
  // pom.xml: <groupId>x</groupId> followed by <artifactId>y</artifactId> and <version>z</version>
  // We need context, so this is a simplified single-line parser.
  // build.gradle: implementation 'group:artifact:version'
  const gradleRe = /^\s*(?:implementation|api|compile|runtimeOnly|testImplementation)\s*['"]([^:'"]+):([^:'"]+):([^'"]+)['"]/;
  for (const line of addedLines) {
    const m = line.match(gradleRe);
    if (m) {
      deps.push({ name: `${m[1]}:${m[2]}`, version: m[3], ecosystem: "Maven" });
    }
  }
  return deps;
}

function parseGemfile(addedLines: string[]): DepRef[] {
  const deps: DepRef[] = [];
  // Gemfile: gem 'name', '~> 1.2.3'
  const gemRe = /^\s*gem\s+['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]+)['"])?/;
  for (const line of addedLines) {
    const m = line.match(gemRe);
    if (!m || !m[2]) continue;
    const version = m[2].replace(/^[~><=\s]+/, "");
    if (!version) continue;
    deps.push({ name: m[1], version, ecosystem: "RubyGems" });
  }
  return deps;
}

// ---------- Diff extraction ----------

/**
 * Extract added lines with their new-side line numbers from a diff section.
 * Returns pairs of [lineNumber, lineContent] for lines starting with "+".
 */
function addedLinesOf(section: DiffSection): { line: number; text: string }[] {
  const result: { line: number; text: string }[] = [];
  let newLine = 0;
  let inHunk = false;
  for (const row of section.text.split("\n")) {
    const hunk = row.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLine = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (row.startsWith("+")) {
      result.push({ line: newLine, text: row.slice(1) });
      newLine++;
    } else if (row.startsWith(" ")) {
      newLine++;
    } else if (row.startsWith("-") || row.startsWith("\\")) {
      // Old-side line: no new-side line.
    } else {
      inHunk = false;
    }
  }
  return result;
}

/**
 * Extract dependency references from changed manifest files in the diff.
 * Only looks at added lines (new or updated dependencies).
 */
export function extractDepsFromDiff(sections: DiffSection[]): { file: string; deps: DepRef[]; lineMap: Map<string, number> }[] {
  const results: { file: string; deps: DepRef[]; lineMap: Map<string, number> }[] = [];
  for (const section of sections) {
    const manifest = MANIFEST_PATTERNS.find((m) => m.pattern.test(section.path));
    if (!manifest) continue;
    const added = addedLinesOf(section);
    if (added.length === 0) continue;
    const deps = manifest.parse(added.map((a) => a.text));
    if (deps.length > 0) {
      // Build a map from dep name to its line number in the new file.
      const lineMap = new Map<string, number>();
      for (const a of added) {
        for (const dep of deps) {
          if (!lineMap.has(dep.name) && a.text.includes(dep.name)) {
            lineMap.set(dep.name, a.line);
          }
        }
      }
      results.push({ file: section.path, deps, lineMap });
    }
  }
  return results;
}

// ---------- OSV.dev API ----------

interface OsvBatchQuery {
  package: { name: string; ecosystem: string };
  version: string;
}

interface OsvBatchResponse {
  results: ({ vulns: { id: string }[] } | null)[];
}

async function queryBatch(queries: OsvBatchQuery[]): Promise<OsvBatchResponse> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(OSV_BATCH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ queries }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`OSV batch: HTTP ${res.status}`);
    return await res.json() as OsvBatchResponse;
  } finally {
    clearTimeout(timeout);
  }
}

async function queryVuln(id: string): Promise<OsvVulnerability | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${OSV_QUERY_URL.replace("/query", "/vulns/")}${id}`, {
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json() as OsvVulnerability;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

// ---------- Severity mapping ----------

function osvSeverityToFinding(vuln: OsvVulnerability): { severity: "critical" | "major" | "minor"; label: string } {
  // OSV uses CVSS vectors in severity field, or database_specific.severity
  const dbSeverity = (vuln as unknown as { database_specific?: { severity?: string } }).database_specific?.severity;
  const raw = (dbSeverity || vuln.severity || "").toUpperCase();
  if (raw.includes("CRITICAL") || raw.includes("HIGH")) return { severity: "critical", label: "CRITICAL" };
  if (raw.includes("MODERATE") || raw.includes("MEDIUM")) return { severity: "major", label: "MODERATE" };
  return { severity: "major", label: raw || "UNKNOWN" };
}

// ---------- Main scan ----------

/**
 * Scan dependency changes in the diff for known vulnerabilities via OSV.dev.
 * Returns findings anchored to the manifest file's added lines.
 * Failures are non-fatal: returns an error string instead of throwing.
 */
export async function scanDependencies(sections: DiffSection[]): Promise<OsvScanResult> {
  const manifestDeps = extractDepsFromDiff(sections);
  if (manifestDeps.length === 0) {
    return { findings: [], scanned: [] };
  }

  const scanned: OsvScanResult["scanned"] = [];
  const findings: Finding[] = [];

  // Build flat query list with file/line context.
  const queries: OsvBatchQuery[] = [];
  const queryContext: { file: string; dep: DepRef; line: number }[] = [];

  for (const { file, deps, lineMap } of manifestDeps) {
    for (const dep of deps) {
      const line = lineMap.get(dep.name) ?? 1;
      queries.push({
        package: { name: dep.name, ecosystem: dep.ecosystem },
        version: dep.version,
      });
      queryContext.push({ file, dep, line });
    }
    scanned.push({ file, deps: deps.length, vulnerabilities: 0 });
  }

  if (queries.length === 0) return { findings, scanned };

  try {
    // Query in batches of MAX_QUERIES_PER_BATCH.
    const allVulnIds: { index: number; id: string }[] = [];
    for (let i = 0; i < queries.length; i += MAX_QUERIES_PER_BATCH) {
      const batch = queries.slice(i, i + MAX_QUERIES_PER_BATCH);
      const response = await queryBatch(batch);
      for (let j = 0; j < response.results.length; j++) {
        const result = response.results[j];
        if (result?.vulns) {
          for (const v of result.vulns) {
            allVulnIds.push({ index: i + j, id: v.id });
          }
        }
      }
    }

    // Fetch full details for each unique vulnerability.
    const uniqueIds = [...new Set(allVulnIds.map((v) => v.id))];
    const vulnDetails = new Map<string, OsvVulnerability | null>();
    await Promise.all(
      uniqueIds.map(async (id) => {
        vulnDetails.set(id, await queryVuln(id));
      }),
    );

    // Build findings.
    const seen = new Set<string>();
    for (const { index, id } of allVulnIds) {
      const ctx = queryContext[index];
      if (!ctx) continue;
      const vuln = vulnDetails.get(id);
      if (!vuln) continue;

      const key = `${ctx.file}:${ctx.dep.name}:${id}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const sev = osvSeverityToFinding(vuln);
      const cveAliases = vuln.aliases?.filter((a) => a.startsWith("CVE-")) ?? [];
      const cveLabel = cveAliases.length > 0 ? cveAliases.join(", ") : id;
      const advisoryUrl = vuln.references?.find((r) => r.type === "ADVISORY")?.url
        ?? `https://osv.dev/vulnerability/${id}`;

      // Update scanned count.
      const scanEntry = scanned.find((s) => s.file === ctx.file);
      if (scanEntry) scanEntry.vulnerabilities++;

      findings.push({
        file: ctx.file,
        line: ctx.line,
        problem: `${cveLabel}: ${ctx.dep.name}@${ctx.dep.version} has a known vulnerability (${sev.label}). ${vuln.summary || "See advisory for details."}`,
        example: `Dependency ${ctx.dep.name}@${ctx.dep.version} matches ${id} (${cveLabel}).`,
        suggestion: `Update ${ctx.dep.name} to a patched version. See ${advisoryUrl}`,
        fix_code: "",
        severity: sev.severity,
      });
    }
  } catch (error) {
    return {
      findings: [],
      scanned,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  return { findings, scanned };
}
