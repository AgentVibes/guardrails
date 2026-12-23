import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { match } from "ts-pattern";
import type { Finding } from "../../findings.js";
import type { HiddenCheck, HiddenFinding, Suppression } from "../../hiddenFindings.js";
import { type CargoRoot, cargoRoots, type Manifest } from "./cargoManifest.js";
import { planCargoRuns } from "./cargoPlan.js";
import { foundAgain, type RustFinding, runClippy, withoutColumn } from "./clippy.js";
import { forcedLints } from "./forcedLints.js";
import { coversLint, type LintNames, readLintNames, reportsByDefault } from "./lintNames.js";
import { type LintTables, parseLintTables } from "./lintTable.js";
import { clippyTimeoutMs } from "./rustFindings.js";
import { type LevelAttribute, levelAttributes, macroLines, rustFiles } from "./rustOverrides.js";
import { maskRust } from "./rustSource.js";
import { governingLints } from "./rustWiring.js";

// The findings `#[allow]` and `#[expect]` hide.
//
// clippy runs a second time with `--force-warn` for every lint such an
// attribute names: a forced lint reports whatever the source says. What that
// run finds and the real one did not is hidden, or was never switched on: the
// attribute that covers it and the level the lint has without the attribute
// tell the two apart.

interface Attribute extends LevelAttribute {
  /** Absolute. */
  file: string;
}

/** Whether the attribute covers `f`: its item, its file, or a module that file declares. */
function covers(a: Attribute, f: RustFinding): boolean {
  const sameFile = a.file === f.file;
  return match(a.scope)
    .with({ kind: "lines" }, (s) => sameFile && f.line >= s.from && f.line <= s.to)
    .with(
      { kind: "file" },
      () =>
        sameFile ||
        f.crateRoots.includes(a.file) ||
        f.file.startsWith(submodules(a.file, false) + sep),
    )
    .with({ kind: "module" }, (s) => {
      const base = join(submodules(a.file, f.crateRoots.includes(a.file)), s.name);
      return f.file === `${base}.rs` || f.file.startsWith(base + sep);
    })
    .with({ kind: "moduleAt" }, (s) => {
      const file = resolve(dirname(a.file), s.path);
      // Such a file has its modules beside it, as mod.rs does; only that name says they are its own.
      return (
        f.file === file || (basename(file) === "mod.rs" && f.file.startsWith(dirname(file) + sep))
      );
    })
    .exhaustive();
}

/** The directory where the modules that `file` declares have their files. */
function submodules(file: string, crateRoot: boolean): string {
  return crateRoot || basename(file) === "mod.rs"
    ? dirname(file)
    : join(dirname(file), basename(file, ".rs"));
}

/** Narrowest first: rustc takes the level from the nearest attribute. */
function width(a: Attribute, f: RustFinding): number {
  const lines = match(a.scope)
    .with({ kind: "lines" }, (s) => s.to - s.from)
    .with({ kind: "module" }, { kind: "moduleAt" }, () => 1e7)
    .with({ kind: "file" }, () => 1e6)
    .exhaustive();
  // The farther up the module tree, the wider.
  return a.file === f.file ? lines : 1e9 - dirname(a.file).length * 1e3 + lines;
}

type Verdict =
  | { kind: "hidden"; by: Attribute }
  /** It would not report without the attribute either. */
  | { kind: "off" }
  | { kind: "unexplained" };

function judge(
  f: RustFinding,
  attributes: readonly Attribute[],
  names: LintNames,
  /** The levels of every package it was found in. */
  tables: readonly LintTables[],
): Verdict {
  const around = attributes
    .filter((a) => a.lints.some((l) => coversLint(names, l, f.rule)) && covers(a, f))
    .sort((a, b) => width(a, f) - width(b, f));
  const raised = around.findIndex((a) => !a.lowers);
  const hiding = around.slice(0, raised < 0 ? around.length : raised)[0];
  if (raised < 0 && !tables.some((t) => reportsByDefault(names, t, f.rule))) return { kind: "off" };
  return hiding === undefined ? { kind: "unexplained" } : { kind: "hidden", by: hiding };
}

/** The lint levels every package of the root sets, by the path of its manifest. */
function tablesOf(r: CargoRoot): Map<string, LintTables> {
  const governing = governingLints(r);
  const inherited = governing.status === "set" ? governing.raw : {};
  const raw = (m: Manifest): Parameters<typeof parseLintTables>[0] =>
    match(m.lints)
      .with({ kind: "own" }, (l) => l.tables)
      .with({ kind: "inherits" }, () => inherited)
      .with({ kind: "absent" }, () => ({}))
      .exhaustive();
  return new Map(
    [r.manifest, ...r.members].map((m) => [realpathSync(m.path), parseLintTables(raw(m)).tables]),
  );
}

/** Whether an attribute macro rewrites the item that `f` is in. */
function inMacroItem(f: Finding): boolean {
  return macroLines(readFileSync(f.file, "utf8")).some(
    ([from, to]) => f.line >= from && f.line <= to,
  );
}

function placeOf(f: Finding): string {
  return [f.rule, f.file, f.line, f.region?.startColumn ?? 0].join("\0");
}

function hiddenInRoot(
  repoRoot: string,
  r: CargoRoot,
  attributes: readonly Attribute[],
  shown: readonly Finding[],
  wanted: (file: string) => boolean,
  sources: ReadonlySet<string>,
): HiddenFinding[] {
  const plan = planCargoRuns(repoRoot, [r]).get(r);
  if (plan === undefined || plan.runs.length === 0) return [];
  const names = readLintNames(r.manifest.dir);
  const tables = tablesOf(r);
  const forced = plan.runs.map((run) => ({
    run,
    forceWarn: forcedLints(r, run.selection, attributes, names, tables),
  }));
  if (forced.every((x) => x.forceWarn.length === 0)) return [];
  const found = new Map<string, RustFinding>();
  // Every run, one that forces nothing too: what it shows is compared below.
  for (const { run, forceWarn } of forced) {
    const result = runClippy(r.manifest.dir, repoRoot, {
      ...run,
      timeoutMs: clippyTimeoutMs("verify"),
      severity: "canon",
      forceWarn,
    });
    if (result.status === "unavailable") throw new Error(`the second clippy run: ${result.reason}`);
    for (const f of result.findings)
      if (!plan.dropped(f.file) && wanted(f.file)) {
        const same = found.get(placeOf(f));
        found.set(placeOf(f), same === undefined ? f : foundAgain(same, f));
      }
  }
  // Without this check a run that sees less would pass for "nothing hidden".
  const mine = shown.filter((f) => f.file.startsWith(r.manifest.dir + sep));
  const lost = mine.find((f) => f.source !== "rustfmt" && !found.has(placeOf(f)));
  if (lost !== undefined)
    throw new Error(`the second clippy run did not find ${lost.rule} at ${lost.file}:${lost.line}`);

  const known = new Set(mine.map(placeOf));
  const out: HiddenFinding[] = [];
  for (const [place, f] of found) {
    // Code that a build script wrote is not the project's: nobody can change it.
    if (known.has(place) || !sources.has(f.file)) continue;
    // Said about an attribute, not about code, and forcing its lint can cause it.
    if (f.rule === "unfulfilled_lint_expectations") continue;
    const verdict = judge(
      f,
      attributes,
      names,
      f.manifests.map((m) => tables.get(m) ?? {}),
    );
    if (verdict.kind === "off") continue;
    if (verdict.kind === "unexplained") {
      // An item with `#[allow(dead_code)]` keeps what it calls alive. Forcing the lint ends
      // that, and the callee is reported as well: it is used, and no attribute hides it.
      if (f.rule === "dead_code") continue;
      // A macro brings its own `#[allow]`: not an attribute in this code. The code that
      // `#[tokio::main]` writes has the place of the function, so the item tells it.
      if (f.fromMacro || inMacroItem(f)) continue;
      throw new Error(`no attribute explains why ${f.rule} at ${f.file}:${f.line} is hidden`);
    }
    const { file, line, reason } = verdict.by;
    const suppression: Suppression = { file, line, reason };
    out.push({ finding: withoutColumn(f), suppression });
  }
  return out;
}

export interface RustHidden {
  /** Absolute paths. */
  list: HiddenFinding[];
  checks: HiddenCheck[];
}

/**
 * `shown` are the findings of the real run in the files that are `wanted`, with
 * absolute paths. Never throws:
 * a check that could not be made says why.
 */
export function rustHidden(
  repoRoot: string,
  shown: readonly Finding[],
  wanted: (file: string) => boolean,
): RustHidden {
  const list: HiddenFinding[] = [];
  let clippy: string | undefined;
  let rustfmt: string | undefined;
  try {
    const attributes: Attribute[] = [];
    const sources = new Set(rustFiles(repoRoot, ["."]));
    for (const file of sources) {
      const text = readFileSync(file, "utf8");
      attributes.push(...levelAttributes(text).map((a) => ({ ...a, file })));
      if (text.includes("rustfmt") && /\brustfmt\s*::\s*skip|\brustfmt_skip\b/.test(maskRust(text)))
        rustfmt ??= `rustfmt does not report what #[rustfmt::skip] hides (${file.slice(repoRoot.length + 1)})`;
    }
    for (const r of cargoRoots(repoRoot)) {
      const own = attributes.filter((a) => a.file.startsWith(r.manifest.dir + sep));
      if (own.some((a) => a.lowers))
        list.push(...hiddenInRoot(repoRoot, r, own, shown, wanted, sources));
    }
  } catch (err) {
    clippy = err instanceof Error ? err.message : String(err);
  }
  return {
    list: clippy === undefined ? list : [],
    checks: [
      { tools: ["clippy", "rustc"], unavailable: clippy },
      { tools: ["rustfmt"], unavailable: rustfmt },
    ],
  };
}
