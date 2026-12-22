import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import type { NpmConfig } from "./config.js";
import { importsOf, isCodeFile, isTypesFile } from "./imports.js";
import { entriesOf, type Manifest, targetFiles } from "./manifest.js";

export interface PackFinding {
  rule: string;
  message: string;
}

/** Two copies of these in one project break it: contexts, observables and schemas do not match. */
const SINGLETONS = ["react", "react-dom", "react-native", "mobx"];
const NPMJS = /^https:\/\/registry\.npmjs\.org\/?$/;
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;
const LOCAL_RANGE = /^(?:workspace|link|file|portal|catalog):/;
const EXACT = /^=?\d+\.\d+\.\d+$/;

export function walkFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return lstatSync(path).isDirectory() ? walkFiles(path) : [path];
  });
}

const typesPackage = (name: string): string =>
  `@types/${name.startsWith("@") ? name.slice(1).replace("/", "__") : name}`;

function importFindings(dir: string, m: Manifest): PackFinding[] {
  const code = new Map<string, string>();
  const types = new Map<string, string>();
  const out: PackFinding[] = [];
  for (const file of walkFiles(dir).filter(isCodeFile)) {
    const rel = relative(dir, file);
    // Shipped tests are reported by their own rule; what they import is not the package's need.
    if (TEST_FILE.test(rel)) continue;
    const { packages, error } = importsOf(file);
    if (error !== undefined)
      out.push({ rule: "pack-unreadable-file", message: `${rel}: ${error}` });
    for (const name of packages) (isTypesFile(file) ? types : code).set(name, rel);
  }
  const declared = { ...m.dependencies, ...m.peerDependencies, ...m.optionalDependencies };
  const imported = new Map([...types, ...code]);
  for (const [name, file] of imported) {
    if (name === m.name || name in declared) continue;
    // Types may come from the @types package alone; code cannot run on it.
    if (!code.has(name) && typesPackage(name) in declared) continue;
    out.push({
      rule: "pack-undeclared-dependency",
      message: `${name} is imported by ${file}, but not declared`,
    });
  }
  const used = new Set([...imported.keys()].flatMap((n) => [n, typesPackage(n)]));
  for (const name of Object.keys(m.dependencies)) {
    if (used.has(name) || name === "@types/node") continue;
    out.push({
      rule: "pack-unused-dependency",
      message: `${name} is a dependency, but no packed file imports it`,
    });
  }
  if ("zod" in m.dependencies && types.has("zod")) {
    out.push({
      rule: "pack-singleton-dependency",
      message: "zod is part of the public types, so it belongs in peerDependencies",
    });
  }
  return out;
}

function fileFindings(dir: string, m: Manifest): PackFinding[] {
  const files = walkFiles(dir).map((f) => relative(dir, f));
  const entries = entriesOf(m);
  const bins = typeof m.bin === "string" ? [m.bin] : Object.values(m.bin ?? {});
  const targets = [
    ...entries.flatMap(([, t]) => targetFiles(t)),
    ...[m.main, m.module, m.types].filter((t) => t !== undefined),
    ...bins,
  ];
  const isPacked = (target: string): boolean => {
    const path = target.replace(/^\.\//, "");
    const [head = "", tail = ""] = path.split("*");
    if (path.includes("*")) return files.some((f) => f.startsWith(head) && f.endsWith(tail));
    return existsSync(join(dir, path)) || existsSync(join(dir, `${path}.js`));
  };
  const tests = files.filter((f) => TEST_FILE.test(f));
  return [
    ...(targets.length === 0
      ? [{ rule: "pack-no-entry", message: "no exports, main or bin: nothing to use" }]
      : []),
    ...[...new Set(targets)]
      .filter((t) => !isPacked(t))
      .map((t) => ({ rule: "pack-missing-file", message: `${t} is not in the package` })),
    ...(tests.length === 0
      ? []
      : [
          {
            rule: "pack-ships-tests",
            message: `${tests.length} test file(s) in the package, e.g. ${tests[0]}`,
          },
        ]),
  ];
}

export interface ManifestFinding extends PackFinding {
  dependency: string;
  block: "dependencies" | "peerDependencies";
}

/** Rules a package.json breaks by itself, before anything is built. */
export function manifestFindings(m: Manifest, siblings: ReadonlySet<string>): ManifestFinding[] {
  const blocks = ["dependencies", "peerDependencies"] as const;
  const exact = blocks.flatMap((block) =>
    Object.entries(m[block])
      // `workspace:*` is packed as the sibling's exact version.
      .filter(([, range]) => EXACT.test(range) || range === "workspace:*")
      .filter(([name]) => siblings.has(name) || block === "peerDependencies")
      .map(([dependency, range]) => ({
        rule: "pack-exact-range",
        message:
          range === "workspace:*"
            ? `${dependency} is workspace:*, which is published as one exact version; use workspace:^`
            : `${dependency} is pinned to exactly ${range}; use a range such as ^${range.replace("=", "")}`,
        dependency,
        block,
      })),
  );
  const singletons = SINGLETONS.filter((name) => name in m.dependencies).map((dependency) => ({
    rule: "pack-singleton-dependency",
    message: `${dependency} must exist once in a project, so it belongs in peerDependencies`,
    dependency,
    block: "dependencies" as const,
  }));
  return [...exact, ...singletons];
}

export function registryFindings(m: Manifest, config: NpmConfig): PackFinding[] {
  const actual = m.publishConfig.registry;
  const finding = (message: string): PackFinding[] => [{ rule: "pack-registry", message }];
  if (config.visibility === "private" && (actual === undefined || NPMJS.test(actual))) {
    return finding("a private package must name its registry in publishConfig.registry");
  }
  if (config.registry !== undefined && actual !== config.registry) {
    return finding(
      `publishConfig.registry is ${actual ?? "not set"}, [npm] says ${config.registry}`,
    );
  }
  if (config.visibility === "public" && config.registry === undefined) {
    if (actual !== undefined && !NPMJS.test(actual)) {
      return finding(`a public package goes to npmjs, but publishConfig.registry is ${actual}`);
    }
  }
  return [];
}

export interface PackedPackage {
  /** The unpacked tarball. */
  dir: string;
  manifest: Manifest;
  config: NpmConfig;
  siblings: ReadonlySet<string>;
}

/** Everything the packed files show without installing them. */
export function packedFindings(p: PackedPackage): PackFinding[] {
  const m = p.manifest;
  const all = { ...m.dependencies, ...m.peerDependencies, ...m.optionalDependencies };
  return [
    ...fileFindings(p.dir, m),
    ...importFindings(p.dir, m),
    ...manifestFindings(m, p.siblings),
    ...registryFindings(m, p.config),
    ...Object.entries(all)
      .filter(([, range]) => LOCAL_RANGE.test(range))
      .map(([name, range]) => ({
        rule: "pack-local-range",
        message: `${name} has the range ${range}, which no other project can install`,
      })),
  ];
}
