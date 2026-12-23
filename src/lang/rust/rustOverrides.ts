import { readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { match } from "ts-pattern";
import { dropGitignored } from "../../fileSloc.js";
import { collectFiles } from "../../fileWalk.js";
import { isPlaceholderReason } from "../../overrideDeclarations.js";
import type { Configured, Override, OverrideReason } from "../../overrides.js";
import { CARGO_CONFIG_KEY } from "./cargoConfig.js";
import { type CargoRoot, cargoRoots, type Manifest } from "./cargoManifest.js";
import { planCargoRuns } from "./cargoPlan.js";
import { canonLints, compareLints, lintLine, lintName, parseLintTables } from "./lintTable.js";
import { closingBracket, lineAt, maskRust, splitArgs, stringValue } from "./rustSource.js";
import { governingLints } from "./rustWiring.js";

// Rust overrides, on the same model as the TypeScript ones (overrides.ts):
//
//   rust-allow — every lint named in `#[allow(...)]`, `#![allow(...)]`,
//                `#[expect(...)]` (and the same inside `#[cfg_attr(…, …)]`)
//                is one override. Its reason is `reason = "…"` in the same
//                attribute.
//   cargo-lint — a canon lint set weaker than the canon, or any lint set to
//                `allow`, in the lint table that governs a crate. Its reason
//                is declared in .agentvibes/project.toml:
//                [[override]] kind = "cargo-lint", rule = "clippy::x",
//                paths = ["Cargo.toml"], reason = "…".
//
// Test code is relaxed narrowly. In a `#[cfg(test)]` or `#[test]` item, a
// `cfg_attr(test, …)`, or a file under `tests/`, `benches/` or `examples/`,
// an allow WITH a reason is not an override (tests may relax a lint when they
// say why); an allow WITHOUT a reason is listed as usual. Unwrap, expect and
// panic in tests need no attribute at all: the shipped clippy.toml allows
// them there.

const TEST_DIRS = new Set(["tests", "benches", "examples"]);

function rel(root: string, path: string): string {
  return relative(root, resolve(root, path)).split(sep).join("/");
}

function reasonOf(text: string | undefined): OverrideReason {
  const t = (text ?? "").trim();
  // `reason = "<explanation>"` is a placeholder someone forgot to fill in.
  return t === "" || isPlaceholderReason(t) ? { status: "missing" } : { status: "given", text: t };
}

interface Attribute {
  /** Offset of `#`. */
  start: number;
  /** Offset just past `]`. */
  end: number;
  inner: boolean;
  /** Offsets of the attribute's content between `[` and `]`. */
  body: [number, number];
}

function attributes(masked: string): Attribute[] {
  const out: Attribute[] = [];
  const re = /#(!?)\s*\[/g;
  for (let m = re.exec(masked); m !== null; m = re.exec(masked)) {
    const open = m.index + m[0].length - 1;
    const close = closingBracket(masked, open);
    out.push({ start: m.index, end: close + 1, inner: m[1] === "!", body: [open + 1, close] });
    re.lastIndex = close + 1;
  }
  return out;
}

/** `name(args)` of a meta item: the path and the offsets inside its parentheses. */
function metaCall(
  masked: string,
  from: number,
  to: number,
): { name: string; args: [number, number] } | undefined {
  const text = masked.slice(from, to);
  const m = /^\s*([A-Za-z_][\w:]*)\s*\(/.exec(text);
  if (m === null || m[1] === undefined) return undefined;
  const open = from + m[0].length - 1;
  const close = closingBracket(masked, open);
  return { name: m[1], args: [open + 1, Math.min(close, to)] };
}

function mentionsTest(cond: string): boolean {
  return /\btest\b/.test(cond) && !/\bnot\s*\(/.test(cond);
}

interface Allow {
  /** `allow` or `expect`; false for `warn`, `deny` and `forbid`. */
  lowers: boolean;
  lints: string[];
  reason: OverrideReason;
  /** The attribute only applies when compiling tests (`cfg_attr(test, …)`). */
  testOnly: boolean;
}

/** Every lint-level call in an attribute, `cfg_attr` ones included. */
function levelsIn(
  masked: string,
  original: string,
  from: number,
  to: number,
  testOnly: boolean,
): Allow[] {
  const call = metaCall(masked, from, to);
  if (call === undefined) return [];
  if (call.name === "cfg_attr") {
    const [cond, ...rest] = splitArgs(masked, call.args[0], call.args[1]);
    if (cond === undefined) return [];
    const isTest = testOnly || mentionsTest(masked.slice(cond[0], cond[1]));
    return rest.flatMap(([a, b]) => levelsIn(masked, original, a, b, isTest));
  }
  const lowers = call.name === "allow" || call.name === "expect";
  if (!lowers && !["warn", "deny", "forbid"].includes(call.name)) return [];
  const lints: string[] = [];
  let reason: string | undefined;
  for (const [a, b] of splitArgs(masked, call.args[0], call.args[1])) {
    const piece = masked.slice(a, b).trim();
    const eq = /^reason\s*=/.exec(piece);
    if (eq !== null) {
      const offset = masked.indexOf("=", a) + 1;
      reason = stringValue(original.slice(offset, b));
      continue;
    }
    lints.push(piece.replace(/\s+/g, ""));
  }
  return lints.length === 0 ? [] : [{ lowers, lints, reason: reasonOf(reason), testOnly }];
}

/** [start, end) offsets of the item an outer attribute at `attrEnd` applies to. */
function itemRange(masked: string, attrEnd: number): number {
  let depth = 0;
  for (let i = attrEnd; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === "#" && depth === 0) {
      // A following attribute on the same item: skip over it.
      const open = masked.indexOf("[", i);
      if (
        open >= 0 &&
        masked
          .slice(i + 1, open)
          .trim()
          .replace("!", "") === ""
      ) {
        i = closingBracket(masked, open);
        continue;
      }
    }
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (depth === 0 && ch === ";") return i + 1;
    else if (depth === 0 && ch === "{") return closingBracket(masked, i) + 1;
  }
  return masked.length;
}

/** Offset ranges of test-only code: `#[cfg(test)]` and `#[test]` items, or the whole file. */
function testRanges(masked: string, attrs: readonly Attribute[]): [number, number][] {
  const out: [number, number][] = [];
  for (const a of attrs) {
    const body = masked.slice(a.body[0], a.body[1]).trim();
    const cfgTest = /^cfg\s*\(/.test(body) && mentionsTest(body);
    const testAttr = /^(?:[\w:]+::)?test\s*$/.test(body) || /^(?:[\w:]+::)?test\s*\(/.test(body);
    if (!cfgTest && !testAttr) continue;
    if (a.inner) out.push([0, masked.length]);
    else out.push([a.start, itemRange(masked, a.end)]);
  }
  return out;
}

/** How many `{` are open at `offset` in masked text (0 = file level). */
function braceDepth(masked: string, offset: number): number {
  let depth = 0;
  for (let i = 0; i < offset; i++) {
    if (masked[i] === "{") depth++;
    else if (masked[i] === "}") depth--;
  }
  return depth;
}

function inTestDir(relPath: string): boolean {
  return relPath.split("/").some((s) => TEST_DIRS.has(s));
}

/** The rust-allow overrides in one file's text. */
export function rustAllowOverrides(relPath: string, text: string): Override[] {
  if (!text.includes("allow") && !text.includes("expect")) return [];
  const masked = maskRust(text);
  const attrs = attributes(masked);
  const tests = testRanges(masked, attrs);
  const testFile = inTestDir(relPath);
  const out: Override[] = [];
  for (const a of attrs) {
    const inTest = testFile || tests.some(([s, e]) => a.start >= s && a.start < e);
    // A file-level `#![allow]`/`#![expect]` switches the lint off for the
    // whole file (for tests/*.rs, the whole test crate): never narrow, so it
    // is listed even in test code, with its reason.
    const fileLevel = a.inner && braceDepth(masked, a.start) === 0;
    for (const allow of levelsIn(masked, text, a.body[0], a.body[1], false)) {
      if (!allow.lowers) continue;
      const relaxed = (inTest || allow.testOnly) && !fileLevel;
      // Narrow test relaxation: a test may switch a lint off when it says why.
      if (relaxed && allow.reason.status === "given") continue;
      const line = lineAt(text, a.start);
      for (const rule of allow.lints) {
        out.push({
          kind: "rust-allow",
          rule,
          where: `${relPath}:${line}`,
          file: relPath,
          line,
          reason: allow.reason,
        });
      }
    }
  }
  return out;
}

/** What a lint-level attribute applies to. */
export type AttributeScope =
  /** An item, or the block an inner attribute is in: 1-based, both ends included. */
  | { kind: "lines"; from: number; to: number }
  /** `#![allow]` at the top of a file: that file and the modules below it. */
  | { kind: "file" }
  /** `#[allow] mod name;`: the file of that module. */
  | { kind: "module"; name: string }
  /** The same with `#[path = "…"]`, as written there. */
  | { kind: "moduleAt"; path: string };

export interface LevelAttribute {
  /** `allow` or `expect`; false for `warn`, `deny` and `forbid`. */
  lowers: boolean;
  lints: string[];
  reason: string | undefined;
  /** 1-based */
  line: number;
  scope: AttributeScope;
}

// The attributes of the language and its tools; any other one is a macro.
const BUILT_IN = new Set(
  (
    "allow expect warn deny forbid cfg cfg_attr doc inline cold must_use deprecated test ignore " +
    "should_panic bench repr non_exhaustive path macro_use macro_export proc_macro proc_macro_derive " +
    "proc_macro_attribute no_mangle export_name link link_name link_section link_ordinal used " +
    "target_feature track_caller instruction_set global_allocator panic_handler automatically_derived " +
    "feature no_std no_main no_implicit_prelude recursion_limit type_length_limit crate_name " +
    "crate_type windows_subsystem debugger_visualizer unsafe"
  ).split(" "),
);

/** First and last line (1-based) of every item that a macro in an attribute, `derive` too, rewrites or adds to. */
export function macroLines(text: string): [number, number][] {
  const masked = maskRust(text);
  return attributes(masked).flatMap((a): [number, number][] => {
    const path = /^\s*([\w:]+)/.exec(masked.slice(a.body[0], a.body[1]))?.[1];
    if (a.inner || path === undefined || BUILT_IN.has(path)) return [];
    if (/^(?:clippy|rustfmt|diagnostic|miri)::/.test(path)) return [];
    return [[lineAt(masked, a.start), lineAt(masked, itemRange(masked, a.end) - 1)]];
  });
}

/** Offset of the `{` around `offset`, or undefined at file level. */
function enclosingBrace(masked: string, offset: number): number | undefined {
  let depth = 0;
  for (let i = offset - 1; i >= 0; i--) {
    if (masked[i] === "}") depth++;
    else if (masked[i] === "{" && depth-- === 0) return i;
  }
  return undefined;
}

/** The value of `#[path = "…"]` on the item that ends at `end`. */
function pathOf(
  masked: string,
  original: string,
  attrs: readonly Attribute[],
  end: number,
): string | undefined {
  for (const a of attrs) {
    const [from, to] = a.body;
    if (a.inner || a.end > end || !/^\s*path\s*=/.test(masked.slice(from, to))) continue;
    if (itemRange(masked, a.end) === end)
      return stringValue(original.slice(masked.indexOf("=", from) + 1, to));
  }
  return undefined;
}

function scopeOf(
  masked: string,
  original: string,
  attrs: readonly Attribute[],
  a: Attribute,
): AttributeScope {
  if (a.inner) {
    const open = enclosingBrace(masked, a.start);
    return open === undefined
      ? { kind: "file" }
      : {
          kind: "lines",
          from: lineAt(masked, open),
          to: lineAt(masked, closingBracket(masked, open)),
        };
  }
  const end = itemRange(masked, a.end);
  const module = /\bmod\s+(?:r#)?(\w+)\s*;$/.exec(masked.slice(a.end, end));
  const path = module === null ? undefined : pathOf(masked, original, attrs, end);
  if (path !== undefined) return { kind: "moduleAt", path };
  return module?.[1] === undefined
    ? { kind: "lines", from: lineAt(masked, a.start), to: lineAt(masked, end - 1) }
    : { kind: "module", name: module[1] };
}

/** Every attribute in a file that sets a lint level, test code included. */
export function levelAttributes(text: string): LevelAttribute[] {
  if (!/\b(?:allow|expect|warn|deny|forbid)\s*\(/.test(text)) return [];
  const masked = maskRust(text);
  const attrs = attributes(masked);
  return attrs.flatMap((a) =>
    levelsIn(masked, text, a.body[0], a.body[1], false).map((l) => ({
      lowers: l.lowers,
      lints: l.lints,
      reason: l.reason.status === "given" ? l.reason.text : undefined,
      line: lineAt(text, a.start),
      scope: scopeOf(masked, text, attrs, a),
    })),
  );
}

/** The .rs files under `targets`, absolute; gitignored files (build output) are not the project's. */
export function rustFiles(root: string, targets: string[]): string[] {
  return dropGitignored(
    collectFiles(
      targets.map((t) => resolve(root, t)),
      [".rs"],
    ),
    root,
  ).filter((f) => !rel(root, f).split("/").includes("target"));
}

/** Inline Rust overrides under `targets`. */
export function rustInlineOverrides(root: string, targets: string[]): Override[] {
  const out: Override[] = [];
  for (const file of rustFiles(root, targets)) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      // ast-grep-ignore: catch-empty -- a file deleted between the walk and the read has no attributes left to inventory
      continue;
    }
    out.push(...rustAllowOverrides(rel(root, file), text));
  }
  return out;
}

function manifestRel(m: Manifest): string {
  return m.rel === "" ? "Cargo.toml" : `${m.rel}/Cargo.toml`;
}

function tableOverrides(
  m: Manifest,
  prefix: string,
  raw: Record<string, Record<string, unknown>>,
): Configured[] {
  const { tables } = parseLintTables(raw);
  const text = readFileSync(m.path, "utf8");
  const file = manifestRel(m);
  return compareLints(tables, canonLints()).overrides.map((o) => {
    const rule = lintName(o.tool, o.name);
    return {
      kind: "cargo-lint" as const,
      rule,
      where: `${file} [${prefix}.${o.tool}] ${o.name} = "${o.level}"${o.canon === undefined ? "" : ` (canon: ${o.canon})`}`,
      file,
      line: lintLine(text, prefix, o.tool, o.name),
      paths: [file],
    };
  });
}

function rootOverrides(r: CargoRoot): Configured[] {
  const governing = match(governingLints(r))
    .with({ status: "set" }, (l) => tableOverrides(r.manifest, l.prefix, l.raw))
    .with({ status: "absent" }, () => [])
    .exhaustive();
  // A member with its own [lints] instead of inheriting runs its own table.
  const members = r.members.flatMap((m) =>
    match(m.lints)
      .with({ kind: "own" }, (l) => tableOverrides(m, "lints", l.tables))
      .with({ kind: "absent" }, { kind: "inherits" }, () => [])
      .exhaustive(),
  );
  return [...governing, ...members];
}

/**
 * Members that no `[[rust.cargo]]` run checks: clippy never looks at them,
 * so each is a weakening of the canon (verify-scope `rust.cargo`), declared
 * like `[verify] exclude`. Throws OverrideConfigError on a bad entry.
 */
export function cargoRunOverrides(root: string): Configured[] {
  const roots = cargoRoots(root);
  const plan = planCargoRuns(root, roots);
  return roots.flatMap((r) =>
    (plan.get(r)?.unchecked ?? []).map((m) => ({
      kind: "verify-scope" as const,
      rule: CARGO_CONFIG_KEY,
      where: `[[${CARGO_CONFIG_KEY}]] root = "${r.rel || "."}" leaves out ${m.packageName ?? m.rel} (${manifestRel(m)}): clippy does not check it`,
      file: ".agentvibes/project.toml",
      line: 0,
      paths: [],
    })),
  );
}

/** Every cargo-lint override in the checkout, each still without its reason. */
export function cargoLintOverrides(root: string): Configured[] {
  return cargoRoots(root).flatMap(rootOverrides);
}
