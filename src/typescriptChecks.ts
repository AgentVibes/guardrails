import { dirname, join } from "node:path";
import { installedPackageVersion } from "./tasks/resolveBinary.js";
import { readPackageJson, trackedPackageJsons } from "./toolchain.js";

/** Printed by `doctor` in a repo that keeps the split. */
export const TS_SPLIT_NOTE =
  "tsc7 split (typescript -> @typescript/typescript6, tsc from @typescript/native). Temporary: replace it with typescript ^7.1.2 once this repo's tools support 7.1. Lowest versions: tsdown 0.23.2, next 16.3.0, expo 56, dependency-cruiser 18.8.0; none for typescript-eslint and openapi-typescript. Own code importing `typescript` needs the split too.";

export interface SilentDepcruiseFinding {
  file: string;
  typescript: string;
  dependencyCruiser: string;
  detail: string;
}

type Version = readonly [major: number, minor: number, patch: number];

// The first version that transpiles with TypeScript 7.
const DEPCRUISE_FIXED: Version = [18, 8, 0];

/** The first version named by a spec; for an `npm:` alias, the one after the last `@`. */
function firstVersion(spec: string): Version | undefined {
  const range = spec.startsWith("npm:") ? spec.slice(spec.lastIndexOf("@") + 1) : spec;
  const m = range.match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (m === null) return undefined;
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

function isBelow(a: Version, b: Version): boolean {
  if (a[0] !== b[0]) return a[0] < b[0];
  if (a[1] !== b[1]) return a[1] < b[1];
  return a[2] < b[2];
}

/**
 * dependency-cruiser below 18.8.0 cannot load TypeScript 7 and still exits 0, so
 * its rules check nothing. Looked up per package that declares it: the installed
 * version first, else the declared one.
 */
export function silentDepcruise(root: string): SilentDepcruiseFinding[] {
  const rootDeps = dependenciesOf(join(root, "package.json"));
  return trackedPackageJsons(root).flatMap((file) => {
    const deps = dependenciesOf(join(root, file));
    if (deps["dependency-cruiser"] === undefined) return [];
    const dir = dirname(join(root, file));
    const resolved = (name: string): string | undefined =>
      installedPackageVersion(dir, name) ?? deps[name] ?? rootDeps[name];
    const dependencyCruiser = resolved("dependency-cruiser");
    const typescript = resolved("typescript");
    if (dependencyCruiser === undefined || typescript === undefined) return [];
    const cruiser = firstVersion(dependencyCruiser);
    const ts = firstVersion(typescript);
    if (cruiser === undefined || ts === undefined) return [];
    if (ts[0] < 7 || !isBelow(cruiser, DEPCRUISE_FIXED)) return [];
    return [
      {
        file,
        typescript,
        dependencyCruiser,
        detail: `${file}: dependency-cruiser ${dependencyCruiser} with typescript ${typescript} passes without checking anything; upgrade dependency-cruiser to >= 18.8.0`,
      },
    ];
  });
}

function dependenciesOf(packageJson: string): Record<string, string> {
  const pkg = readPackageJson(packageJson);
  return { ...pkg?.dependencies, ...pkg?.devDependencies };
}
