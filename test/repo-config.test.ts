import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  compileIgnore,
  ignorePathspecs,
  loadRepoConfig,
  parseRepoConfig,
  parseYamlSubset,
  RepoConfigError,
  validIgnorePattern,
} from "../src/repo-config.ts";
import { diffRevisions, parseDiff } from "../src/git.ts";
import { runReview } from "../src/pipeline.ts";
import { main } from "../src/cli.ts";
import { FakeProvider, git, LIMITS_BASE, LIMITS_HEAD, makeRepo, VALID_FINDING } from "./helpers.ts";

const FULL = `# NTReview configuration
version: 1
models:
  review: mistral-large-4-0
  verify: zai-glm-5-3-flash
deepseek:
  threshold: 120 # lines
max_findings: 3
skills: [java, minecraft]
rules:
  - "Les API publiques restent rétrocompatibles"
  - 'Ne jamais bloquer le thread serveur'
  - Plain rule # a trailing comment, as in YAML
  - "Quoted # is kept"
ignore:
  - generated/**
  - "**/*.min.js"
  - docs
`;

describe("YAML subset", () => {
  test("parses the documented configuration", () => {
    expect(parseRepoConfig(FULL)).toEqual({
      models: { review: "mistral-large-4-0", verify: "zai-glm-5-3-flash" },
      rules: [
        "Les API publiques restent rétrocompatibles",
        "Ne jamais bloquer le thread serveur",
        "Plain rule",
        "Quoted # is kept",
      ],
      ignore: ["generated/**", "**/*.min.js", "docs"],
      skills: ["java", "minecraft"],
      deepseekThreshold: 120,
      maxFindings: 3,
    });
    expect(parseRepoConfig("version: 1\n")).toEqual({ models: {}, rules: [], ignore: [], skills: [] });
  });

  test("accepts plain apostrophes and commas inside quoted flow items", () => {
    expect(parseRepoConfig("version: 1\nrules:\n  - N'accepte jamais les régressions\n").rules)
      .toEqual(["N'accepte jamais les régressions"]);
    expect(parseRepoConfig('version: 1\nrules: ["Virgule, conservée", "Deux"]\n').rules)
      .toEqual(["Virgule, conservée", "Deux"]);
    expect(parseRepoConfig("version: 1\nrules:\n  - l'un, 'deux # commentaire\n").rules)
      .toEqual(["l'un, 'deux"]);
    expect(parseRepoConfig("version: 1\nrules:\n  - a:'b # commentaire\n").rules)
      .toEqual(["a:'b"]);
    expect(parseRepoConfig("version: 1\nrules: [\"a # b\", 'c # d']\n").rules)
      .toEqual(["a # b", "c # d"]);
  });

  test("rejects unsupported YAML features", () => {
    for (const text of [
      "version: &a 1\n",
      "version: *a\n",
      "version: !!int 1\n",
      "rules: |\n  multi\n",
      "rules: >\n  folded\n",
      "version: 1\nversion: 1\n",
      "\tversion: 1\n",
      "version: 1\n---\nversion: 1\n",
      "models: {review: x}\n",
      "rules:\n  - [nested]\n",
      "version: 1\n   bad: indent\n",
      'rules:\n  - "unterminated\n',
      "rules:\n  - \"bad \\n escape\"\n",
      "<<: *base\n",
    ]) {
      expect(() => parseYamlSubset(text)).toThrow();
    }
  });
});

describe("validation", () => {
  const invalid = (text: string, limits = {}) => {
    try {
      parseRepoConfig(text, limits);
    } catch (error) {
      expect(error).toBeInstanceOf(RepoConfigError);
      return (error as RepoConfigError).errors.join(" | ");
    }
    throw new Error("expected an error");
  };

  test("rejects unknown keys, models and out-of-range values", () => {
    expect(invalid("version: 2\n")).toContain("version");
    expect(invalid("version: 1\npublish: true\n")).toContain('unknown key "publish"');
    expect(invalid("version: 1\nmodels:\n  review: gpt-5\n")).toContain("models.review");
    expect(invalid("version: 1\nmodels:\n  verify: mistral-5-0-flash\n")).toContain("GLM");
    expect(invalid("version: 1\nmodels:\n  fallback: x\n")).toContain("models.fallback");
    expect(invalid("version: 1\nskills: [python]\n")).toContain("unknown skill");
    expect(invalid("version: 1\ndeepseek:\n  threshold: 0\n")).toContain("threshold");
    expect(invalid("version: 1\nmax_findings: 50\n")).toContain("max_findings");
    expect(invalid("version: 1\nexecution: yes\n")).toContain('"execution" must be true or false');
    expect(invalid("version: 1\nrules:\n" + "  - r\n".repeat(21))).toContain("at most 20");
    expect(invalid("version: 1\nrules:\n  - " + "x".repeat(301) + "\n")).toContain("300");
    expect(invalid("version: 1\nrules: oops\n")).toContain("must be a list");
    expect(invalid("version: 1\n" + "#\n".repeat(400))).toContain("lines");
    expect(invalid("version: 1\n# " + "x".repeat(17_000) + "\n")).toContain("bytes");
  });

  test("rejects Unicode line separators in rules", () => {
    expect(invalid("version: 1\nrules:\n  - \"bad\u0085rule\"\n")).toContain("single-line");
    expect(invalid("version: 1\nrules:\n  - \"bad\u2028rule\"\n")).toContain("single-line");
  });

  test("operator allowlist and global caps win", () => {
    expect(invalid("version: 1\nmodels:\n  review: mistral-large-4-0\n", { allowedModels: ["mistral-5-0-flash", "zai-glm-5-3"] }))
      .toContain("models.review");
    expect(parseRepoConfig("version: 1\nmax_findings: 8\n", { maxFindings: 5 }).maxFindings).toBe(5);
  });

  test("ignore patterns are strictly limited", () => {
    for (const ok of ["generated/**", "**/*.min.js", "a/b?c.ts", "src/**/fixtures", "docs"]) {
      expect(validIgnorePattern(ok)).toBe(true);
    }
    for (const bad of ["/abs", "../x", "a/../b", "!keep", "a/[ab]", "{a,b}", "a\\b", "a//b", "dir/", "a**b", "./x", ""]) {
      expect(validIgnorePattern(bad)).toBe(false);
    }
  });
});

describe("ignore matching", () => {
  test("matches anchored globs and everything below a matched directory", () => {
    const ignored = compileIgnore(["generated/**", "**/*.min.js", "docs", "src/*.gen.ts"]);
    expect(ignored("generated/a/b.ts")).toBe(true);
    expect(ignored("web/lib/app.min.js")).toBe(true);
    expect(ignored("app.min.js")).toBe(true);
    expect(ignored("docs/guide.md")).toBe(true);
    expect(ignored("docs")).toBe(true);
    expect(ignored("src/a.gen.ts")).toBe(true);
    expect(ignored("src/sub/a.gen.ts")).toBe(false);
    expect(ignored("docsite/x.md")).toBe(false);
    expect(ignored("src/generated/x.ts")).toBe(false);
  });

  test("? follows Git UTF-8 byte semantics", () => {
    const ignored = compileIgnore(["secret/?.txt"]);
    expect(ignored("secret/a.txt")).toBe(true);
    expect(ignored("secret/é.txt")).toBe(false);
    expect(ignored("secret/😀.txt")).toBe(false);
  });

  test("ignore globs match LF and CR in paths", () => {
    for (const pattern of ["gen", "gen/**"]) {
      const ignored = compileIgnore([pattern]);
      expect(ignored("gen/a\nb.ts")).toBe(true);
      expect(ignored("gen/a\rb.ts")).toBe(true);
    }
  });

  test("Git pathspecs and the local matcher agree on a real diff", async () => {
    const files = {
      "src/a.ts": "a\n", "src/sub/a.gen.ts": "g\n", "src/a.gen.ts": "g\n", "generated/x/y.ts": "y\n",
      "web/app.min.js": "m\n", "docs/readme.md": "d\n", "docsite/x.md": "x\n",
      "secret/a.txt": "a\n", "secret/é.txt": "e\n", "gen/a\nb.ts": "n\n",
    };
    const { dir, base, head } = await makeRepo({}, files);
    const patterns = ["generated/**", "**/*.min.js", "docs", "src/*.gen.ts", "secret/?.txt", "gen"];
    const diff = await diffRevisions(dir, base, head, undefined, ignorePathspecs(patterns));
    const ignored = compileIgnore(patterns);
    const kept = parseDiff(diff.text).files.sort();
    expect(kept).toEqual(Object.keys(files).filter((f) => !ignored(f)).sort());
    expect(kept).toEqual(["docsite/x.md", "secret/é.txt", "src/a.ts", "src/sub/a.gen.ts"]);
    await expect(diffRevisions(dir, base, head, undefined, ["--output=/tmp/x"])).rejects.toThrow("Invalid pathspec");
  });
});

describe("loading from the trusted base", () => {
  test("absent, regular file and refused symlink", async () => {
    const { dir, base, head } = await makeRepo({ "a.ts": "1\n" }, { "a.ts": "2\n", ".ntreview.yml": "version: 1\n" });
    expect(await loadRepoConfig(dir, base)).toEqual({ status: "absent", revision: base });
    expect((await loadRepoConfig(dir, head)).status).toBe("loaded");
    await expect(loadRepoConfig(dir, "HEAD")).rejects.toThrow("resolved SHA");
    execFileSync("git", ["-C", dir, "rm", "-q", ".ntreview.yml"]);
    await symlink("a.ts", join(dir, ".ntreview.yml"));
    git(dir, "add", ".ntreview.yml");
    git(dir, "commit", "-q", "-m", "symlink");
    const linked = git(dir, "rev-parse", "HEAD").trim();
    await expect(loadRepoConfig(dir, linked)).rejects.toThrow("regular file");
  });

  test("the pipeline applies the base configuration and ignores the head one", async () => {
    const baseConfig = [
      "version: 1",
      "models:",
      "  review: mistral-large-4-0",
      "skills: [kotlin]",
      "rules:",
      "  - Keep the seat limit inclusive",
      "ignore:",
      "  - generated/**",
      "",
    ].join("\n");
    const { dir, base, head } = await makeRepo(
      { ...LIMITS_BASE, ".ntreview.yml": baseConfig, "generated/secret.ts": "export const KEY = 'old';\n" },
      {
        ...LIMITS_HEAD,
        // The PR tries to drop the exclusion and change the model.
        ".ntreview.yml": "version: 1\nmodels:\n  review: mistral-5-0-nano\n",
        "generated/secret.ts": "export const KEY = 'new-secret-value';\n",
      },
    );
    const snapshots: string[] = [];
    const provider = new FakeProvider({
      onSession: async (req) => {
        snapshots.push(await readFile(join(req.workDir, "snapshot.json"), "utf8"));
      },
      review: () => [VALID_FINDING],
      verify: () => [{ file: VALID_FINDING.file, line: VALID_FINDING.line, verdict: "confirm", evidence: "direct", reason: "ok" }],
    });
    const report = await runReview({ repo: dir, base, head, providerFactory: () => provider });
    expect(report.status).toBe("ok");
    expect(report.model).toBe("mistral-large-4-0");
    expect(report.repoConfig).toMatchObject({ status: "loaded", revision: base, skills: ["kotlin"], rules: 1, ignore: 1 });
    expect(report.diff.files).not.toContain("generated/secret.ts");
    expect(report.snapshot.ignored).toBe(1);
    const review = provider.requests.find((r) => r.mode === "review")!;
    expect(review.model).toBe("mistral-large-4-0");
    expect(review.prompt).toContain("Keep the seat limit inclusive");
    expect(review.prompt).toContain("data classes");
    const verify = provider.requests.find((r) => r.mode === "verify")!;
    expect(verify.prompt).toContain("Keep the seat limit inclusive");
    for (const req of provider.requests) expect(req.prompt).not.toContain("secret-value");
    for (const text of snapshots) expect(text).not.toContain("generated/secret.ts");

    // Explicit operator flags still win over the file.
    const explicit = await runReview({ repo: dir, base, head, model: "mistral-5-0-flash", providerFactory: () => new FakeProvider() });
    expect(explicit.model).toBe("mistral-5-0-flash");
  });

  test("an invalid base configuration fails closed before any session", async () => {
    const { dir, base, head } = await makeRepo(
      { ...LIMITS_BASE, ".ntreview.yml": "version: 1\nignore:\n  - ../escape\n" },
      LIMITS_HEAD,
    );
    const provider = new FakeProvider();
    const report = await runReview({ repo: dir, base, head, providerFactory: () => provider });
    expect(report.status).toBe("error");
    expect(report.error).toContain(".ntreview.yml");
    expect(report.repoConfig?.status).toBe("invalid");
    expect(provider.requests).toHaveLength(0);
    const disabled = await runReview({ repo: dir, base, head, repoConfig: false, providerFactory: () => provider });
    expect(disabled.status).toBe("ok");
    expect(disabled.repoConfig?.status).toBe("disabled");
  });

  test("the DeepSeek threshold comes from the configuration", async () => {
    const { dir, base, head } = await makeRepo(
      { ".ntreview.yml": "version: 1\ndeepseek:\n  threshold: 5\n" },
      { ".ntreview.yml": "version: 1\ndeepseek:\n  threshold: 5\n", "lib.ts": "x\n".repeat(6) },
    );
    const provider = new FakeProvider();
    const report = await runReview({ repo: dir, base, head, providerFactory: () => provider });
    expect(report.review.routing).toMatchObject({ threshold: 5, secondPass: "complex" });
    expect(provider.requests.filter((r) => r.mode === "review")).toHaveLength(2);
  });

  test("the CLI reads the base configuration and can opt out", async () => {
    const { dir, base, head } = await makeRepo(
      { ...LIMITS_BASE, ".ntreview.yml": "version: 1\nmodels:\n  review: nope\n" },
      LIMITS_HEAD,
    );
    const out: string[] = [];
    const deps = { providerFactory: () => new FakeProvider(), stdout: (t: string) => out.push(t), stderr: () => {} };
    expect(await main(["review", "--repo", dir, "--base", base, "--head", head], deps)).toBe(1);
    expect(JSON.parse(out.join("")).repoConfig.status).toBe("invalid");
    out.length = 0;
    expect(await main(["review", "--repo", dir, "--base", base, "--head", head, "--no-repo-config"], deps)).toBe(0);
    expect(await main(["review", "--repo", dir, "--base", base, "--head", head, "--config-rev", head], deps)).toBe(0);
  });
});

test("a repository opts in to sandboxed execution with execution: true", () => {
  expect(parseRepoConfig("version: 1\nexecution: true\n").execution).toBe(true);
  expect(parseRepoConfig("version: 1\nexecution: false\n").execution).toBe(false);
  expect(parseRepoConfig("version: 1\n").execution).toBeUndefined();
});
