import { existsSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import { match } from "ts-pattern";
import type { Finding } from "../findings.js";
import { addedLinesByFile, changedFiles } from "../gitDiff.js";
import type { Rung } from "../verifyDiff.js";
import { verifyExcludeRe } from "../verifyExclude.js";
import { type NpmConfig, packageConfig, packageLinks, readNpmConfig } from "./config.js";
import { readmeFindings } from "./links.js";
import { type Pkg, publishablePackages } from "./manifest.js";
import { manifestFindings, registryFindings } from "./rules.js";

// The rules of `guardrails pack` that a package.json breaks by itself, on the
// lines a diff added: they answer right after the edit, without a build. Only in
// a repository with an [npm] table, and only for packages that can be published.

const PATHSPECS = ["package.json", "**/package.json"];

/** The line of `"key":` inside `"block": {`, else of `"key":` anywhere, else 1. */
function lineOf(text: string, key: string, blocks: string[]): number {
  const lines = text.split("\n");
  const at = (from: number): number =>
    lines.findIndex((l, i) => i >= from && l.includes(`"${key}":`));
  for (const block of blocks) {
    const start = lines.findIndex((l) => l.includes(`"${block}":`));
    if (start < 0) continue;
    const end = lines.findIndex((l, i) => i >= start && l.includes("}"));
    const found = at(start);
    if (found >= 0 && found <= end) return found + 1;
  }
  return Math.max(at(0), 0) + 1;
}

function findingsOf(pkg: Pkg, config: NpmConfig, siblings: ReadonlySet<string>): Finding[] {
  const file = `${pkg.dir}/package.json`;
  const text = readFileSync(file, "utf8");
  const { allow } = packageConfig(config, pkg.manifest.name);
  const finding = (rule: string, message: string, line: number): Finding => ({
    rule,
    severity: "error",
    file,
    line,
    // A JSON file has no comments, so the usual ignore line cannot be used here.
    message: `${message}; on purpose: [npm.packages."${pkg.manifest.name}".allow] ${rule} = "<why>"`,
    source: "structure",
  });
  return [
    ...manifestFindings(pkg.manifest, siblings).map((f) =>
      finding(f.rule, f.message, lineOf(text, f.dependency, [f.block])),
    ),
    ...registryFindings(pkg.manifest, config).map((f) =>
      finding(
        f.rule,
        f.message,
        lineOf(text, text.includes('"registry":') ? "registry" : "name", []),
      ),
    ),
  ].filter((f) => !(f.rule in allow));
}

/**
 * A README that lost step with [npm] is reported wherever the diff is: the edit
 * that breaks it is in project.toml, so the README has no added line to look at.
 */
function staleReadmes(packages: Pkg[], config: NpmConfig): Finding[] {
  return packages.flatMap((pkg) => {
    const { name } = pkg.manifest;
    if ("pack-readme-links" in packageConfig(config, name).allow) return [];
    return readmeFindings(pkg.dir, packageLinks(config, name)).map((f) => ({
      rule: f.rule,
      severity: "error" as const,
      file: `${pkg.dir}/README.md`,
      line: 1,
      message: `${name}: ${f.message}`,
      source: "structure" as const,
    }));
  });
}

export interface PackageJsonDiff {
  filesScanned: number;
  violations: Finding[];
}

export function packageJsonDiff(cwd: string, rung: Rung): PackageJsonDiff {
  const config = readNpmConfig(cwd);
  if (config === undefined || !existsSync(`${cwd}/package.json`)) {
    return { filesScanned: 0, violations: [] };
  }
  const exclude = verifyExcludeRe(cwd);
  const all = publishablePackages(cwd);
  const siblings = new Set(all.map((p) => p.manifest.name));
  const inScope = all.filter((p) => !exclude?.test(relative(cwd, `${p.dir}/package.json`)));
  const found = inScope.flatMap((pkg) => findingsOf(pkg, config, siblings));
  const readmes = staleReadmes(inScope, config);
  const diff = match(rung)
    .with({ kind: "whole-tree" }, () => ({ filesScanned: inScope.length, violations: found }))
    .with({ kind: "whole-file" }, ({ root }) => {
      const { tracked, untracked } = changedFiles(root, "HEAD", PATHSPECS);
      const files = new Set([...tracked, ...untracked]);
      return { filesScanned: files.size, violations: found.filter((f) => files.has(f.file)) };
    })
    .with({ kind: "added-lines" }, ({ root, mergeBase }) => {
      const { tracked, untracked } = changedFiles(root, mergeBase, PATHSPECS);
      const added = addedLinesByFile(root, mergeBase, PATHSPECS);
      const isNew = new Set(untracked);
      return {
        filesScanned: new Set([...tracked, ...untracked]).size,
        violations: found.filter(
          (f) => isNew.has(f.file) || added.get(f.file)?.has(f.line) === true,
        ),
      };
    })
    .exhaustive();
  // An old README counts as looked at: with 0 files verify-diff says there is nothing to gate.
  return {
    filesScanned: diff.filesScanned + readmes.length,
    violations: [...diff.violations, ...readmes],
  };
}
