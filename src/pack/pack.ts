import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { LeakScanError, scanPacked } from "../leaks.js";
import { NpmConfigError, packageConfig, readNpmConfig } from "./config.js";
import { tryInConsumer } from "./consumer.js";
import { inParallel, localBin, run } from "./exec.js";
import {
  entriesOf,
  type Manifest,
  type Pkg,
  publishablePackages,
  readManifest,
  targetFiles,
} from "./manifest.js";
import { type PackFinding, packedFindings } from "./rules.js";

// `guardrails pack [names…]`: checks a package the way another project gets it.
// It packs the built package, reads the tarball, installs it into an empty
// project and imports it there. Publishing is left to the project.

class PackError extends Error {}

/** Packages checked at once: each one runs an install, a compiler and two linters. */
const PARALLEL = 4;

export interface PackOptions {
  names: string[];
  json: boolean;
  /** Also fail when this version is already in the registry. */
  release: boolean;
  /** Extra leak patterns, as for `guardrails leaks --patterns`. */
  patternsFile: string | undefined;
}

interface PackReport {
  name: string;
  version: string;
  findings: PackFinding[];
  /** Broken on purpose, with the reason from `allow`. */
  allowed: (PackFinding & { reason: string })[];
  notRun: string[];
}

function select(all: Pkg[], names: string[]): Pkg[] {
  if (names.length === 0) return all;
  return names.map((name) => {
    const found = all.find((p) => p.manifest.name === name || basename(p.dir) === name);
    if (found === undefined) {
      const known = all.map((p) => p.manifest.name).join(", ");
      throw new PackError(`no publishable package "${name}"; there are: ${known}`);
    }
    return found;
  });
}

/** The packages and every sibling they need, directly or through another sibling. */
function withSiblings(chosen: Pkg[], all: Pkg[]): Pkg[] {
  const seen = new Set<Pkg>();
  const visit = (pkg: Pkg): void => {
    if (seen.has(pkg)) return;
    seen.add(pkg);
    const { dependencies, peerDependencies } = pkg.manifest;
    for (const other of all) {
      if (other.manifest.name in { ...dependencies, ...peerDependencies }) visit(other);
    }
  };
  chosen.forEach(visit);
  return [...seen];
}

/** Packs into a folder of its own and returns the tarball's path. */
async function pack(pkg: Pkg, tmp: string): Promise<string> {
  const dir = mkdtempSync(join(tmp, "tarball-"));
  const packed = await run("pnpm", ["pack", "--pack-destination", dir], pkg.dir);
  const file = readdirSync(dir).find((f) => f.endsWith(".tgz"));
  if (!packed.ok || file === undefined) {
    throw new PackError(`pnpm pack failed for ${pkg.manifest.name}:\n${packed.output}`);
  }
  return join(dir, file);
}

const hasRequire = (m: Manifest): boolean => JSON.stringify(m.exports ?? "").includes('"require"');

async function linters(pkg: Pkg, tarball: string, m: Manifest): Promise<PackFinding[]> {
  const publint = localBin("publint", pkg.dir);
  const attw = localBin("attw", pkg.dir);
  if (publint === undefined || attw === undefined) {
    throw new PackError(
      "publint and attw are needed: add publint and @arethetypeswrong/cli to devDependencies",
    );
  }
  const profile = m.type === "module" && !hasRequire(m) ? "esm-only" : "node16";
  // Stylesheets and JSON have no types to resolve.
  const plain = entriesOf(m)
    .filter(
      ([, t]) =>
        targetFiles(t).length > 0 && targetFiles(t).every((f) => /\.(?:css|json)$/.test(f)),
    )
    .map(([key]) => key);
  const exclude = plain.length > 0 ? ["--exclude-entrypoints", ...plain] : [];
  const [lint, types] = await Promise.all([
    run(publint, ["run", tarball, "--strict"], pkg.dir),
    run(attw, [tarball, "--profile", profile, "--no-emoji", ...exclude], pkg.dir),
  ]);
  return [
    ...(lint.ok ? [] : [{ rule: "pack-publint", message: lint.output.trim() }]),
    ...(types.ok ? [] : [{ rule: "pack-attw", message: types.output.trim() }]),
  ];
}

async function versionFindings(m: Manifest, root: string): Promise<PackFinding[]> {
  const registry = m.publishConfig.registry ?? "https://registry.npmjs.org/";
  const args = ["view", `${m.name}@${m.version}`, "version", "--json", `--registry=${registry}`];
  const seen = await run("npm", args, root);
  if (!seen.ok && !/E404/.test(seen.output)) {
    throw new PackError(`the registry did not answer for ${m.name}:\n${seen.output}`);
  }
  // A package without this version answers with an empty success or with E404.
  return seen.ok && seen.stdout.trim() !== ""
    ? [{ rule: "pack-version-taken", message: `${m.version} is already published` }]
    : [];
}

function print(report: PackReport): void {
  const id = `${report.name}@${report.version}`;
  for (const f of report.findings) console.log(`error[${f.rule}]: ${report.name}: ${f.message}`);
  for (const f of report.allowed) {
    console.log(`allowed[${f.rule}]: ${report.name}: ${f.message} (${f.reason})`);
  }
  for (const skipped of report.notRun) console.log(`not run: ${report.name}: ${skipped}`);
  if (report.findings.length === 0) {
    console.log(`guardrails pack: OK ${id}${report.notRun.length > 0 ? " (see «not run»)" : ""}`);
  }
}

async function checkAll(root: string, opts: PackOptions, tmp: string): Promise<PackReport[]> {
  const config = readNpmConfig(root);
  if (config === undefined) {
    throw new PackError(
      'no [npm] table in .agentvibes/project.toml; add one with visibility = "private" or "public"',
    );
  }
  const all = publishablePackages(root);
  const chosen = select(all, opts.names);
  if (chosen.length === 0) throw new PackError("no publishable package here");
  const siblings = new Set(all.map((p) => p.manifest.name));

  const tarballs = new Map<string, string>();
  for (const pkg of withSiblings(chosen, all))
    tarballs.set(pkg.manifest.name, await pack(pkg, tmp));

  const queue = chosen.map((pkg, i) => ({ pkg, work: join(tmp, `check-${i}`) }));
  const check = async ({ pkg, work }: (typeof queue)[number]): Promise<PackReport> => {
    const { name } = pkg.manifest;
    const tarball = tarballs.get(name) ?? "";
    mkdirSync(work);
    const untar = await run("tar", ["xzf", tarball, "-C", work], work);
    if (!untar.ok) throw new PackError(`cannot unpack ${tarball}: ${untar.output}`);
    const dir = join(work, "package");
    const packed = readManifest(dir);
    const own = packageConfig(config, name);
    const consumer = { root, pkg, packed, own, tarballs, dir: join(work, "consumer") };
    const [lint, installed, version, leaks] = await Promise.all([
      linters(pkg, tarball, packed),
      tryInConsumer(consumer),
      opts.release ? versionFindings(packed, root) : [],
      config.visibility === "public" ? scanPacked(root, dir, opts.patternsFile) : [],
    ]);
    const found = [
      ...packedFindings({ dir, manifest: packed, config, siblings }),
      ...lint,
      ...installed.findings,
      ...version,
      ...leaks.map((l) => ({ rule: `leak:${l.patternId}`, message: `${l.file}:${l.line}` })),
    ];
    return {
      name,
      version: packed.version,
      findings: found.filter((f) => !(f.rule in own.allow)),
      allowed: found
        .filter((f) => f.rule in own.allow)
        .map((f) => ({ ...f, reason: own.allow[f.rule] ?? "" })),
      notRun: installed.notRun,
    };
  };
  return inParallel(queue, PARALLEL, check);
}

export async function runPack(opts: PackOptions): Promise<number> {
  const tmp = mkdtempSync(join(tmpdir(), "guardrails-pack-"));
  try {
    const reports = await checkAll(process.cwd(), opts, tmp);
    const ok = reports.every((r) => r.findings.length === 0);
    if (opts.json) console.log(JSON.stringify({ command: "pack", ok, packages: reports }, null, 2));
    else reports.forEach(print);
    return ok ? 0 : 1;
  } catch (err) {
    if (err instanceof PackError || err instanceof NpmConfigError || err instanceof LeakScanError) {
      console.error(`guardrails pack: ${err.message}`);
      return 2;
    }
    throw err;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
