import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * cargo-nextest does not run doctests (https://github.com/nextest-rs/nextest/issues/16), so
 * `guardrails test` with the nextest provider runs `cargo test --doc` after it, the way plain
 * `cargo test` would. It is skipped when the selected packages have no library target (cargo
 * would refuse with "no library targets found") or when no doc comment in them has a code block.
 */

/** Flags that take a value and mean the same to `cargo test --doc`: packages, features, manifest. */
const VALUE_FLAGS = new Set([
  "-p",
  "--package",
  "--exclude",
  "-F",
  "--features",
  "--manifest-path",
]);
/** Flags without a value that mean the same to `cargo test --doc`. */
const BARE_FLAGS = new Set([
  "--workspace",
  "--all",
  "--all-features",
  "--no-default-features",
  "--locked",
  "--offline",
  "--frozen",
]);
const LIB_KINDS = new Set(["lib", "rlib", "dylib", "proc-macro"]);

export interface Selection {
  /** The flags of the nextest call that `cargo test --doc` understands, package flags left out. */
  shared: string[];
  packages: string[];
  exclude: string[];
  workspace: boolean;
}

/** Splits the user's `guardrails test` arguments; test-name filters and nextest-only flags are dropped. */
export function selection(args: readonly string[]): Selection {
  const out: Selection = { shared: [], packages: [], exclude: [], workspace: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    const eq = arg.indexOf("=");
    const flag = arg.startsWith("--") && eq > 0 ? arg.slice(0, eq) : arg;
    if (BARE_FLAGS.has(flag)) {
      if (flag === "--workspace" || flag === "--all") out.workspace = true;
      else out.shared.push(arg);
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) continue;
    const value = flag === arg ? args[++i] : arg.slice(eq + 1);
    if (value === undefined) break;
    if (flag === "-p" || flag === "--package") out.packages.push(value);
    else if (flag === "--exclude") out.exclude.push(value);
    else out.shared.push(flag, value);
  }
  return out;
}

interface CargoTarget {
  kind: string[];
  src_path: string;
}
interface CargoPackage {
  id: string;
  name: string;
  targets: CargoTarget[];
}
export interface CargoMetadata {
  packages: CargoPackage[];
  workspace_members: string[];
  workspace_default_members?: string[];
}

/** The selected packages that have a library target, with the folders of their library sources. */
export function libPackages(
  meta: CargoMetadata,
  sel: Selection,
): { name: string; dirs: string[] }[] {
  const members = new Set(meta.workspace_members);
  const defaults = new Set(meta.workspace_default_members ?? meta.workspace_members);
  const chosen = meta.packages.filter((p) => {
    if (!members.has(p.id)) return false;
    if (sel.packages.length > 0) return sel.packages.includes(p.name);
    if (sel.exclude.includes(p.name)) return false;
    return sel.workspace || defaults.has(p.id);
  });
  return chosen
    .map((p) => ({
      name: p.name,
      dirs: p.targets
        .filter((t) => t.kind.some((k) => LIB_KINDS.has(k)))
        .map((t) => dirname(t.src_path)),
    }))
    .filter((p) => p.dirs.length > 0);
}

/** A doc comment with a code fence, or docs pulled in from a file (`#![doc = include_str!(…)]`). */
function lineHasDocCode(line: string): boolean {
  const t = line.trimStart();
  if ((t.startsWith("///") || t.startsWith("//!")) && (t.includes("```") || t.includes("~~~")))
    return true;
  return (t.startsWith("#[doc") || t.startsWith("#![doc")) && t.includes("include_str!");
}

/** True when a `.rs` file under `dir` (not under `target` or a hidden folder) may hold a doctest. */
export function hasDocCode(dir: string): boolean {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    console.error(`guardrails test: cannot read ${dir}: ${(e as Error).message}`);
    return true; // unsure: let cargo decide
  }
  for (const e of entries) {
    if (e.name.startsWith(".") || e.name === "target") continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (hasDocCode(full)) return true;
    } else if (e.isFile() && e.name.endsWith(".rs")) {
      if (readFileSync(full, "utf8").split("\n").some(lineHasDocCode)) return true;
    }
  }
  return false;
}

export type Spawn = (
  file: string,
  args: string[],
  opts: { cwd: string; capture: boolean },
) => { status: number | null; stdout: string; error?: Error };

const realSpawn: Spawn = (file, args, opts) => {
  const r = spawnSync(file, args, {
    cwd: opts.cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: opts.capture ? ["ignore", "pipe", "inherit"] : "inherit",
  });
  return { status: r.status, stdout: r.stdout ?? "", ...(r.error ? { error: r.error } : {}) };
};

/** Runs `cargo test --doc` for the selected library packages; 0 when there is nothing to run. */
export function runCargoDoctests(
  root: string,
  args: readonly string[],
  spawn: Spawn = realSpawn,
): number {
  const sel = selection(args);
  const manifest = sel.shared.indexOf("--manifest-path");
  const metaArgs = ["metadata", "--no-deps", "--format-version", "1"];
  if (manifest >= 0) metaArgs.push("--manifest-path", sel.shared[manifest + 1] ?? "");
  const meta = spawn("cargo", metaArgs, { cwd: root, capture: true });
  if (meta.error !== undefined || meta.status !== 0) {
    console.error(
      `guardrails test: cargo metadata failed (${meta.error?.message ?? `exit ${meta.status}`}), doctests not run`,
    );
    return meta.status ?? 2;
  }
  const libs = libPackages(JSON.parse(meta.stdout) as CargoMetadata, sel);
  if (libs.length === 0) {
    console.error("guardrails test: no library target selected, so no doctests");
    return 0;
  }
  if (!libs.some((p) => p.dirs.some(hasDocCode))) {
    console.error("guardrails test: no code block in any doc comment, doctests skipped");
    return 0;
  }
  console.error("guardrails test: nextest does not run doctests; running cargo test --doc");
  const pkgArgs = libs.flatMap((p) => ["-p", p.name]);
  const res = spawn("cargo", ["test", "--doc", ...pkgArgs, ...sel.shared], {
    cwd: root,
    capture: false,
  });
  if (res.error !== undefined) {
    console.error(`guardrails test: failed to run cargo test --doc: ${res.error.message}`);
    return 2;
  }
  return res.status ?? 1;
}
