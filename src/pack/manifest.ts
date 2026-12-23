import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { listWorkspacePackages } from "../workspaces.js";

const Ranges = z.record(z.string(), z.string()).default({});

/** `exports` nests conditions and arrays to any depth; `null` closes a subpath. */
export type ExportTarget = string | null | ExportTarget[] | { [key: string]: ExportTarget };
const ExportTargetSchema: z.ZodType<ExportTarget> = z.lazy(() =>
  z.union([
    z.string(),
    z.null(),
    z.array(ExportTargetSchema),
    z.record(z.string(), ExportTargetSchema),
  ]),
);

const ManifestSchema = z.looseObject({
  name: z.string(),
  version: z.string().default("0.0.0"),
  private: z.boolean().default(false),
  type: z.string().default("commonjs"),
  main: z.string().optional(),
  module: z.string().optional(),
  types: z.string().optional(),
  bin: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
  exports: ExportTargetSchema.optional(),
  dependencies: Ranges,
  peerDependencies: Ranges,
  optionalDependencies: Ranges,
  devDependencies: Ranges,
  publishConfig: z.looseObject({ registry: z.string().optional() }).default({}),
});
export type Manifest = z.infer<typeof ManifestSchema>;

export interface Pkg {
  dir: string;
  manifest: Manifest;
}

export function readManifest(dir: string): Manifest {
  return ManifestSchema.parse(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")));
}

/** Every package of the workspace that can be published; a single-package repository is its own. */
export function publishablePackages(root: string): Pkg[] {
  const dirs = [...new Set([root, ...listWorkspacePackages(root).map((p) => p.dir)])];
  return dirs
    .map((dir) => ({ dir, manifest: readRootless(dir) }))
    .filter((p): p is Pkg => p.manifest !== undefined && !p.manifest.private);
}

export class UnknownPackageError extends Error {}

/** The packages with these names or folder names; all of them when no name is given. */
export function selectPackages(all: Pkg[], names: string[]): Pkg[] {
  if (all.length === 0) throw new UnknownPackageError("no publishable package here");
  if (names.length === 0) return all;
  return names.map((name) => {
    const found = all.find((p) => p.manifest.name === name || basename(p.dir) === name);
    if (found === undefined) {
      const known = all.map((p) => p.manifest.name).join(", ");
      throw new UnknownPackageError(`no publishable package "${name}"; there are: ${known}`);
    }
    return found;
  });
}

/** A workspace root may have no name; that one is not a package. */
function readRootless(dir: string): Manifest | undefined {
  const raw: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const named = z.looseObject({ name: z.string() }).safeParse(raw);
  return named.success ? ManifestSchema.parse(raw) : undefined;
}

function isSubpathMap(e: ExportTarget): e is { [key: string]: ExportTarget } {
  return (
    typeof e === "object" &&
    e !== null &&
    !Array.isArray(e) &&
    Object.keys(e).some((k) => k.startsWith("."))
  );
}

/** Subpath (".", "./x") → its target. `main` counts as "." when there is no `exports`. */
export function entriesOf(m: Manifest): [string, ExportTarget][] {
  if (m.exports === undefined) return m.main === undefined ? [] : [[".", m.main]];
  return isSubpathMap(m.exports) ? Object.entries(m.exports) : [[".", m.exports]];
}

export function targetFiles(t: ExportTarget): string[] {
  if (t === null) return [];
  if (typeof t === "string") return [t];
  return (Array.isArray(t) ? t : Object.values(t)).flatMap(targetFiles);
}

/** Subpaths a consumer imports as code: no pattern, not closed, at least one JavaScript target. */
export function codeEntries(m: Manifest): string[] {
  return entriesOf(m)
    .filter(
      ([key, t]) => !key.includes("*") && targetFiles(t).some((f) => /\.[cm]?[jt]sx?$/.test(f)),
    )
    .map(([key]) => key);
}
