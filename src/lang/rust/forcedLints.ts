import { realpathSync } from "node:fs";
import { sep } from "node:path";
import { match } from "ts-pattern";
import type { CargoSelection } from "./cargoConfig.js";
import type { CargoRoot, Manifest } from "./cargoManifest.js";
import { coversLint, type LintNames, membersOf, reportsByDefault } from "./lintNames.js";
import type { LintTables } from "./lintTable.js";
import type { LevelAttribute } from "./rustOverrides.js";

// The lints the second clippy run is told to report (rustHidden.ts).

/** Lints no clippy run reports: rustdoc has its own command. */
function clippyReports(lint: string): boolean {
  return !lint.startsWith("rustdoc::");
}

function selected(selection: CargoSelection, m: Manifest): boolean {
  const name = m.packageName;
  if (name === undefined) return false;
  return match(selection)
    .with({ kind: "workspace" }, (s) => !s.exclude.includes(name))
    .with({ kind: "packages" }, (s) => s.names.includes(name))
    .exhaustive();
}

/**
 * The lints that attributes silence in the packages of one run and that would
 * report without them. A lint that is off anyway stays out, and that is asked
 * for each package: `#![allow(clippy::pedantic)]` over a large crate that never
 * had pedantic on would otherwise give more answers than there is room for.
 */
export function forcedLints(
  r: CargoRoot,
  selection: CargoSelection,
  attributes: readonly (LevelAttribute & { file: string })[],
  names: LintNames,
  tables: ReadonlyMap<string, LintTables>,
): string[] {
  // Deepest first: the directory of the root package holds its members.
  const packages = [r.manifest, ...r.members].sort((a, b) => b.dir.length - a.dir.length);
  const packageOf = (file: string): Manifest | undefined =>
    packages.find((m) => file.startsWith(m.dir + sep));
  const forced = new Set<string>();
  for (const m of packages.filter((p) => selected(selection, p))) {
    const own = attributes.filter((a) => packageOf(a.file) === m);
    const table = tables.get(realpathSync(m.path)) ?? {};
    const raising = own.filter((a) => !a.lowers).flatMap((a) => a.lints);
    const silenced = own.filter((a) => a.lowers).flatMap((a) => a.lints);
    for (const lint of silenced.flatMap((name) => membersOf(names, name)))
      if (
        clippyReports(lint) &&
        (reportsByDefault(names, table, lint) ||
          raising.some((name) => coversLint(names, name, lint)))
      )
        forced.add(lint);
  }
  return [...forced];
}
