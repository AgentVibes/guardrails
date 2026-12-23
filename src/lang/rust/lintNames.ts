import { spawnSync } from "node:child_process";
import { LEVELS, type Level, type LintTables, lintName } from "./lintTable.js";

// Which lints there are, which groups they belong to and what level they have
// when nobody sets one: the answer of `clippy-driver -W help` for the toolchain
// of a Cargo root, so it is always the lints of the clippy that runs there.

/** A lint's name as findings carry it: rustc's help writes `-`, everything else `_`. */
export function canonicalLint(name: string): string {
  return name.replaceAll("-", "_");
}

export interface LintNames {
  defaults: ReadonlyMap<string, Level>;
  groups: ReadonlyMap<string, ReadonlySet<string>>;
}

/** Every lint that has a level above allow: rustc has no member list for this group. */
const WARNINGS = "warnings";

export function parseLintHelp(help: string): LintNames {
  const defaults = new Map<string, Level>();
  const groups = new Map<string, ReadonlySet<string>>();
  let inGroups = false;
  for (const line of help.split("\n")) {
    if (/^Lint (?:checks|groups) /.test(line)) inGroups = line.startsWith("Lint groups ");
    const [, name, rest = ""] = /^\s+([a-z][\w:-]*)\s{2,}(\S.*)$/.exec(line) ?? [];
    if (name === undefined || name === "name") continue;
    const id = canonicalLint(name);
    if (id === WARNINGS) continue;
    if (inGroups) {
      groups.set(id, new Set(rest.split(/,\s*/).map((l) => canonicalLint(l.trim()))));
      continue;
    }
    const level = LEVELS.find((l) => l === rest.split(/\s/)[0]);
    if (level !== undefined) defaults.set(id, level);
  }
  // `clippy::all` is printed as `clippy::default`.
  const all = groups.get("clippy::default");
  if (all !== undefined) groups.set("clippy::all", all);
  return { defaults, groups };
}

/** Throws when clippy does not answer: without its groups a lint list means nothing. */
export function readLintNames(cargoRoot: string): LintNames {
  const res = spawnSync("clippy-driver", ["-W", "help"], {
    cwd: cargoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const names = parseLintHelp(res.stdout ?? "");
  if (names.defaults.size === 0 || !names.groups.has("clippy::all"))
    throw new Error(
      `clippy-driver -W help did not list the lints: ${res.error?.message ?? res.stderr.trim().split("\n")[0]}`,
    );
  return names;
}

/** The lints a name stands for: those of a group, all for `warnings`, or the lint itself. */
export function membersOf(names: LintNames, name: string): string[] {
  const id = canonicalLint(name);
  if (id === WARNINGS) return [...names.defaults.keys()];
  return [...(names.groups.get(id) ?? [id])];
}

/** Whether an attribute or a table entry `name` sets the level of `lint`. */
export function coversLint(names: LintNames, name: string, lint: string): boolean {
  const id = canonicalLint(name);
  return id === lint || id === WARNINGS || names.groups.get(id)?.has(lint) === true;
}

/** Whether the lint reports when no attribute says otherwise. */
export function reportsByDefault(names: LintNames, tables: LintTables, lint: string): boolean {
  let level = names.defaults.get(lint) ?? "warn";
  const entries = Object.entries(tables)
    .flatMap(([tool, table]) =>
      Object.entries(table).map(([name, setting]) => ({ name: lintName(tool, name), ...setting })),
    )
    // Cargo passes them in this order, and the last one wins.
    .sort((a, b) => a.priority - b.priority);
  for (const e of entries) {
    // `warnings = "deny"` raises what warns; it does not switch on what is off.
    if (canonicalLint(e.name) === WARNINGS && e.level !== "allow") continue;
    if (coversLint(names, e.name, lint)) level = e.level;
  }
  return level !== "allow";
}
