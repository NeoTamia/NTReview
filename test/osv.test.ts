import { describe, expect, test } from "bun:test";
import { extractDepsFromDiff, scanDependencies } from "../src/osv.ts";
import { splitDiff } from "../src/git.ts";

/** Build a unified diff section for a single file with the given added lines. */
function diffSection(path: string, addedLines: string[]): string {
  const lines = addedLines.map((l) => `+${l}`).join("\n");
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1,${addedLines.length} @@\n${lines}\n`;
}

describe("OSV manifest parsing", () => {
  test("parses package.json dependency additions", () => {
    const diff = diffSection("package.json", [
      '  "dependencies": {',
      '    "express": "^4.18.2",',
      '    "lodash": "4.17.21"',
      "  }",
    ]);
    const sections = splitDiff(diff);
    const result = extractDepsFromDiff(sections);
    expect(result).toHaveLength(1);
    expect(result[0].file).toBe("package.json");
    const names = result[0].deps.map((d) => d.name);
    expect(names).toContain("express");
    expect(names).toContain("lodash");
    expect(result[0].deps.find((d) => d.name === "express")?.ecosystem).toBe("npm");
  });

  test("skips non-dependency package.json fields", () => {
    const diff = diffSection("package.json", [
      '  "name": "my-project",',
      '  "version": "1.0.0",',
      '  "description": "A project",',
      '  "main": "index.js",',
    ]);
    const sections = splitDiff(diff);
    const result = extractDepsFromDiff(sections);
    expect(result).toHaveLength(0);
  });

  test("parses requirements.txt additions", () => {
    const diff = diffSection("requirements.txt", [
      "requests==2.31.0",
      "flask>=2.0.0",
      "django~=4.2.0",
    ]);
    const sections = splitDiff(diff);
    const result = extractDepsFromDiff(sections);
    expect(result).toHaveLength(1);
    const names = result[0].deps.map((d) => d.name);
    expect(names).toContain("requests");
    expect(names).toContain("flask");
    expect(names).toContain("django");
    expect(result[0].deps[0].ecosystem).toBe("PyPI");
  });

  test("parses Cargo.toml additions", () => {
    const diff = diffSection("Cargo.toml", [
      "[dependencies]",
      'serde = "1.0.0"',
      'tokio = { version = "1.35.0", features = ["full"] }',
    ]);
    const sections = splitDiff(diff);
    const result = extractDepsFromDiff(sections);
    expect(result).toHaveLength(1);
    const names = result[0].deps.map((d) => d.name);
    expect(names).toContain("serde");
    expect(names).toContain("tokio");
    expect(result[0].deps[0].ecosystem).toBe("crates.io");
  });

  test("parses go.mod additions", () => {
    const diff = diffSection("go.mod", [
      "module example.com/app",
      "go 1.22",
      "require (",
      "\tgithub.com/gin-gonic/gin v1.9.1",
      "\tgithub.com/stretchr/testify v1.8.4",
      ")",
    ]);
    const sections = splitDiff(diff);
    const result = extractDepsFromDiff(sections);
    expect(result).toHaveLength(1);
    const names = result[0].deps.map((d) => d.name);
    expect(names).toContain("github.com/gin-gonic/gin");
    expect(result[0].deps[0].ecosystem).toBe("Go");
  });

  test("parses build.gradle additions", () => {
    const diff = diffSection("build.gradle", [
      "dependencies {",
      "    implementation 'org.springframework.boot:spring-boot-starter:3.2.0'",
      "    testImplementation 'junit:junit:4.13.2'",
      "    api 'com.google.guava:guava:33.0.0-jre'",
      "}",
    ]);
    const sections = splitDiff(diff);
    const result = extractDepsFromDiff(sections);
    expect(result).toHaveLength(1);
    const names = result[0].deps.map((d) => d.name);
    expect(names).toContain("org.springframework.boot:spring-boot-starter");
    expect(names).toContain("junit:junit");
    expect(names).toContain("com.google.guava:guava");
    expect(result[0].deps[0].ecosystem).toBe("Maven");
  });

  test("parses Gemfile additions", () => {
    const diff = diffSection("Gemfile", [
      "source 'https://rubygems.org'",
      "gem 'rails', '~> 7.1.0'",
      "gem 'rspec', '3.12.0'",
    ]);
    const sections = splitDiff(diff);
    const result = extractDepsFromDiff(sections);
    expect(result).toHaveLength(1);
    const names = result[0].deps.map((d) => d.name);
    expect(names).toContain("rails");
    expect(names).toContain("rspec");
    expect(result[0].deps[0].ecosystem).toBe("RubyGems");
  });

  test("ignores non-manifest files", () => {
    const diff = diffSection("src/index.ts", [
      'import express from "express";',
      "const app = express();",
    ]);
    const sections = splitDiff(diff);
    const result = extractDepsFromDiff(sections);
    expect(result).toHaveLength(0);
  });

  test("ignores manifest files with no added dependency lines", () => {
    const diff = diffSection("package.json", [
      "{",
      "}",
    ]);
    const sections = splitDiff(diff);
    const result = extractDepsFromDiff(sections);
    expect(result).toHaveLength(0);
  });

  test("tracks line numbers for dependencies", () => {
    const diff = diffSection("package.json", [
      "{",
      '  "dependencies": {',
      '    "express": "4.18.2"',
      "  }",
      "}",
    ]);
    const sections = splitDiff(diff);
    const result = extractDepsFromDiff(sections);
    expect(result).toHaveLength(1);
    expect(result[0].lineMap.get("express")).toBe(3);
  });
});

describe("OSV scanDependencies", () => {
  test("returns empty when no manifest changed", async () => {
    const diff = diffSection("src/index.ts", ["const x = 1;"]);
    const sections = splitDiff(diff);
    const result = await scanDependencies(sections);
    expect(result.findings).toHaveLength(0);
    expect(result.scanned).toHaveLength(0);
    expect(result.error).toBeUndefined();
  });
});
