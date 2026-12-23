import "./testIsolation.js";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { type LintNames, parseLintHelp, reportsByDefault } from "./lang/rust/lintNames.js";
import { levelAttributes, macroLines } from "./lang/rust/rustOverrides.js";
import { packageRoot } from "./packagePaths.js";

// What `#[allow]` and `#[expect]` hide, in the report of `verify --sarif`, with
// real cargo and clippy. The measure is clippy itself: the same crate with the
// attributes blanked out reports exactly the shown and the hidden findings.

let failed = 0;
function expect(name: string, ok: boolean, detail: unknown = ""): void {
  if (ok) {
    console.log(`  ok  rust-hidden: ${name}`);
    return;
  }
  failed++;
  console.error(`FAIL rust-hidden: ${name}\n  ${JSON.stringify(detail, null, 2)}`);
}

const Place = z.object({
  physicalLocation: z.object({
    artifactLocation: z.object({ uri: z.string() }),
    region: z.object({ startLine: z.number() }).optional(),
  }),
});
const Log = z.object({
  runs: z.tuple([
    z.object({
      results: z.array(
        z.object({
          ruleId: z.string(),
          locations: z.tuple([Place]),
          suppressions: z
            .array(z.object({ justification: z.string().optional(), location: Place }))
            .optional(),
        }),
      ),
      properties: z.object({
        guardrails: z.object({
          suppressedFindings: z.array(
            z.object({ tools: z.array(z.string()), status: z.enum(["measured", "unavailable"]) }),
          ),
        }),
      }),
    }),
  ]),
});
type Run = z.infer<typeof Log>["runs"][0];
const Json = z.object({
  findings: z.array(z.object({ rule: z.string(), file: z.string(), line: z.number() })),
});

function write(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

function verify(cwd: string, ...args: string[]): { status: number; stdout: string } {
  const res = spawnSync("node", [join(packageRoot, "dist", "cli.js"), "verify", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (res.error) throw res.error;
  return { status: res.status ?? -1, stdout: res.stdout };
}

function report(cwd: string, ...targets: string[]): Run {
  const out = join(cwd, "target", "report.sarif");
  rmSync(out, { force: true });
  mkdirSync(dirname(out), { recursive: true });
  verify(cwd, "--sarif", out, ...targets);
  return Log.parse(JSON.parse(readFileSync(out, "utf8"))).runs[0];
}

const at = (p: z.infer<typeof Place>): string =>
  `${p.physicalLocation.artifactLocation.uri}:${p.physicalLocation.region?.startLine ?? 0}`;
const hidden = (run: Run): string[] =>
  run.results
    .flatMap((r) =>
      (r.suppressions ?? []).map(
        (s) =>
          `${r.ruleId} ${at(r.locations[0])} <- ${at(s.location)} (${s.justification ?? "none"})`,
      ),
    )
    .sort();
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const clippyOnly = (rules: string[]): string[] =>
  [...new Set(rules)].filter((r) => r.startsWith("clippy::") || r.startsWith("dead_code")).sort();

const FILES: Record<string, string> = {
  "Cargo.toml": `[package]
name = "example"
version = "0.1.0"
edition = "2021"

[lints.clippy]
pedantic = { level = "deny", priority = -1 }
unwrap_used = "deny"
allow_attributes = "allow"
`,
  "src/lib.rs": `#![allow(clippy::needless_pass_by_value, reason = "the whole crate")]
mod inner;
#[allow(clippy::unwrap_used, reason = "that module")]
mod far;
mod level;

#[expect(clippy::unwrap_used, reason = "an item")]
#[must_use]
pub fn item(x: Option<i32>) -> i32 {
    x.unwrap()
}

#[must_use]
pub fn shown(x: Option<i32>) -> i32 {
    x.unwrap()
}

#[allow(unused)]
fn group() {}

#[allow(clippy::pedantic)]
pub fn pedantic(x: u64) -> i32 {
    x as i32
}

#[cfg_attr(all(), allow(clippy::unwrap_used))]
#[must_use]
pub fn conditional(x: Option<i32>) -> i32 {
    x.unwrap()
}

#[allow(clippy::print_stdout)]
pub fn never_on() {
    println!("print_stdout is off in this crate, so this hides nothing");
}

pub mod inline {
    #![allow(clippy::unwrap_used)]

    #[must_use]
    pub fn quiet(x: Option<i32>) -> i32 {
        x.unwrap()
    }

    #[deny(clippy::unwrap_used)]
    #[must_use]
    pub fn loud(x: Option<i32>) -> i32 {
        x.unwrap()
    }
}

#[cfg(test)]
mod tests {
    #[test]
    #[allow(clippy::cast_possible_truncation, reason = "small numbers")]
    fn narrow() {
        let n = 3_u64;
        assert_eq!(n as u8, 3);
    }
}
`,
  "src/inner.rs": "pub fn length(s: String) -> usize {\n    s.len()\n}\n",
  "src/far.rs": "pub mod deep;\n",
  "src/far/deep.rs": "#[must_use]\npub fn first(x: Option<i32>) -> i32 {\n    x.unwrap()\n}\n",
  "src/level.rs": `#![allow(dead_code, reason = "this file")]

fn unused() {}

#[warn(clippy::print_stdout)]
mod raised {
    #[allow(clippy::print_stdout, reason = "raised above")]
    fn say() {
        println!("on here");
    }
}
`,
};

/** Every attribute that lowers a level replaced by spaces: lines stay where they are. */
function withoutAttributes(files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(files).map(([name, text]) => [
      name,
      name.endsWith(".rs")
        ? text.replace(/#!?\[(?:allow|expect|cfg_attr)\([^\n]*\)\]/g, (a) => " ".repeat(a.length))
        : text,
    ]),
  );
}

function calledByAllowed(tmp: string): void {
  const dir = join(tmp, "called");
  write(dir, {
    "Cargo.toml": '[package]\nname = "called"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/lib.rs":
      "#[allow(dead_code)]\nfn kept() -> u8 {\n    helper()\n}\n\nfn helper() -> u8 {\n    1\n}\n",
  });
  const run = report(dir);
  const got = hidden(run);
  expect(
    "code that only allowed dead code calls is not hidden itself",
    same(
      got.filter((l) => l.startsWith("dead_code")),
      ["dead_code src/lib.rs:2 <- src/lib.rs:1 (none)"],
    ) && run.properties.guardrails.suppressedFindings.every((c) => c.status === "measured"),
    [got, run.properties.guardrails.suppressedFindings],
  );
}

function everyForm(tmp: string): void {
  const dir = join(tmp, "example");
  write(dir, FILES);
  const before = verify(dir, "--json");
  const run = report(dir);
  const got = hidden(run);
  expect(
    "each hidden finding with the attribute that hides it, in another file too",
    [
      "clippy::unwrap_used src/lib.rs:10 <- src/lib.rs:7 (an item)",
      "clippy::unwrap_used src/lib.rs:29 <- src/lib.rs:26 (none)",
      "clippy::unwrap_used src/lib.rs:42 <- src/lib.rs:38 (none)",
      "clippy::unwrap_used src/far/deep.rs:3 <- src/lib.rs:3 (that module)",
      "clippy::needless_pass_by_value src/inner.rs:1 <- src/lib.rs:1 (the whole crate)",
      "clippy::cast_possible_truncation src/lib.rs:23 <- src/lib.rs:21 (none)",
      "clippy::cast_possible_truncation src/lib.rs:58 <- src/lib.rs:55 (small numbers)",
      "dead_code src/level.rs:3 <- src/level.rs:1 (this file)",
      "dead_code src/lib.rs:19 <- src/lib.rs:18 (none)",
      "clippy::print_stdout src/level.rs:9 <- src/level.rs:7 (raised above)",
    ].every((want) => got.includes(want)),
    got,
  );
  expect(
    "a lint that is off anyway hides nothing",
    !got.some((l) => l.includes("print_stdout src/lib.rs")),
    got,
  );
  expect(
    "a finding that is shown is not hidden as well",
    !got.some((l) => l.includes("src/lib.rs:15 ") || l.includes("src/lib.rs:48 ")),
    got,
  );
  expect(
    "all three tools were asked",
    run.properties.guardrails.suppressedFindings.every((c) => c.status === "measured"),
    run.properties.guardrails.suppressedFindings,
  );
  expect("--json and the exit code do not change", same(before, verify(dir, "--json")));
  expect(
    "only the paths that were asked for",
    same(
      hidden(report(dir, "src/inner.rs")),
      got.filter((l) => l.includes(" src/inner.rs:")),
    ),
  );

  const bare = join(tmp, "bare");
  write(bare, withoutAttributes(FILES));
  cpSync(join(dir, "Cargo.lock"), join(bare, "Cargo.lock"));
  const place = (rule: string, file: string, line: number): string => `${rule} ${file}:${line}`;
  const all = Json.parse(JSON.parse(verify(bare, "--json").stdout)).findings;
  expect(
    "shown and hidden together are what clippy finds without the attributes",
    same(
      clippyOnly(all.map((f) => place(f.rule, f.file, f.line))),
      clippyOnly(run.results.map((r) => `${r.ruleId} ${at(r.locations[0])}`)),
    ),
    [all, run.results.map((r) => `${r.ruleId} ${at(r.locations[0])}`)],
  );
}

/** Two packages with different lint levels, and an attribute macro that writes `#[allow]` itself. */
function workspace(tmp: string): void {
  const dir = join(tmp, "workspace");
  const manifest = (name: string, rest: string): string =>
    `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${rest}`;
  const cast = "pub fn cast(x: u64) -> i32 {\n    x as i32\n}\n";
  write(dir, {
    "Cargo.toml": '[workspace]\nmembers = ["strict", "plain", "makes"]\nresolver = "2"\n',
    "strict/Cargo.toml": manifest(
      "strict",
      '[dependencies]\nmakes = { path = "../makes" }\n[lints.clippy]\ncast_possible_truncation = "warn"\nunwrap_used = "warn"\n',
    ),
    "strict/src/lib.rs": `#[allow(clippy::cast_possible_truncation)]\n${cast}
#[allow(clippy::unwrap_used, reason = "said here")]
pub fn said(x: Option<i32>) -> i32 {
    x.unwrap()
}

#[allow(clippy::unwrap_used, reason = "shared")]
#[path = "../shared.rs"]
pub mod shared;

#[makes::quiet]
pub fn by_macro(x: Option<i32>) -> i32 {
    x.unwrap()
}
`,
    "strict/shared.rs": "pub fn far(x: Option<i32>) -> i32 {\n    x.unwrap()\n}\n",
    "plain/Cargo.toml": manifest("plain", ""),
    "plain/src/lib.rs": `#![allow(clippy::pedantic)]\n${cast}
#[allow(clippy::cast_possible_truncation, reason = "never on here")]
#[path = "../../strict/shared.rs"]
pub mod shared;

#[allow(clippy::unwrap_used)]
mod written {
    include!(concat!(env!("OUT_DIR"), "/written.rs"));
}
`,
    "plain/build.rs": `fn main() {
    let out = std::env::var("OUT_DIR").unwrap_or_default();
    let code = "#[deny(clippy::unwrap_used)] pub mod inner { #[allow(clippy::unwrap_used)] pub fn f(x: Option<i32>) -> i32 { x.unwrap() } }";
    let _ = std::fs::write(out + "/written.rs", code);
}
`,
    ".gitignore": "target\n",
    "makes/Cargo.toml": manifest("makes", "[lib]\nproc-macro = true\n"),
    "makes/src/lib.rs": `use proc_macro::TokenStream;

#[proc_macro_attribute]
pub fn quiet(_: TokenStream, item: TokenStream) -> TokenStream {
    let mut out: TokenStream = "#[allow(clippy::unwrap_used)]".parse().unwrap_or_default();
    out.extend(item);
    out
}
`,
  });
  const run = report(dir);
  expect(
    "each package by its own levels, and nothing for the #[allow] a macro writes",
    same(hidden(run), [
      "clippy::cast_possible_truncation strict/src/lib.rs:3 <- strict/src/lib.rs:1 (none)",
      "clippy::unwrap_used strict/shared.rs:2 <- strict/src/lib.rs:11 (shared)",
      "clippy::unwrap_used strict/src/lib.rs:8 <- strict/src/lib.rs:6 (said here)",
    ]) && run.properties.guardrails.suppressedFindings.every((c) => c.status === "measured"),
    [hidden(run), run.properties.guardrails],
  );
}

function notMeasured(tmp: string): void {
  const dir = join(tmp, "broken");
  write(dir, {
    "Cargo.toml": '[package]\nname = "broken"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/lib.rs":
      '#[allow(dead_code)]\nfn a() -> i32 {\n    "text"\n}\n\n#[rustfmt::skip]\nfn b( ) {}\n',
  });
  const run = report(dir);
  expect(
    "a build that fails and a skipped format are said not to be measured",
    same(
      run.properties.guardrails.suppressedFindings.map((c) => [c.tools[0], c.status]),
      [
        ["ast-grep", "measured"],
        ["clippy", "unavailable"],
        ["rustfmt", "unavailable"],
      ],
    ) && hidden(run).length === 0,
    run,
  );
}

function names(): void {
  const lints: LintNames = parseLintHelp(
    [
      "Lint checks provided by rustc:",
      "      name  default  meaning",
      "      ----  -------  -------",
      "      dead-code  warn     detect unused",
      "      warnings  warn     mass-change",
      "Lint checks loaded by this crate:",
      "      clippy::unwrap-used  allow    using unwrap",
      "      clippy::len-zero  warn     checking len",
      "Lint groups loaded by this crate:",
      "      name  sub-lints",
      "      clippy::default  clippy::len-zero",
      "      clippy::restriction  clippy::unwrap-used",
    ].join("\n"),
  );
  const on = (tables: Parameters<typeof reportsByDefault>[1], lint: string): boolean =>
    reportsByDefault(lints, tables, lint);
  const set = (level: "allow" | "deny", priority = 0) => ({ level, priority });
  expect(
    "the level without attributes: the default, then the table in order of priority",
    same(
      [
        on({}, "dead_code"),
        on({}, "clippy::unwrap_used"),
        on({ clippy: { restriction: set("deny", -1) } }, "clippy::unwrap_used"),
        on(
          { clippy: { unwrap_used: set("allow"), restriction: set("deny", -1) } },
          "clippy::unwrap_used",
        ),
        on({ clippy: { all: set("allow", -1) } }, "clippy::len_zero"),
        on({ rust: { warnings: set("deny") } }, "clippy::unwrap_used"),
      ],
      [true, false, true, false, false, false],
    ),
  );
  expect(
    "an attribute after a quote in quotes is seen",
    levelAttributes("const Q: char = '\\'';\n#[allow(a)]\nfn f() { let q = '\"'; }\n")[0]?.line ===
      2,
  );
  expect(
    "which items a macro rewrites",
    same(
      macroLines(
        "#[tokio::main]\nasync fn main() {\n}\n#[inline]\nfn f() {}\n#[rustfmt::skip]\nfn g() {}\n#[derive(Debug)]\nstruct S;\n",
      ),
      [
        [1, 3],
        [8, 9],
      ],
    ),
  );
  expect(
    "what an attribute covers",
    same(
      levelAttributes(
        "#![allow(a)]\n#[allow(b)]\npub mod x;\nmod y {\n    #![deny(c)]\n    fn f() {}\n}\n#[expect(d)]\nfn g() {\n}\n",
      ).map((a) => [a.lints[0], a.lowers, a.scope]),
      [
        ["a", true, { kind: "file" }],
        ["b", true, { kind: "module", name: "x" }],
        ["c", false, { kind: "lines", from: 4, to: 7 }],
        ["d", true, { kind: "lines", from: 8, to: 10 }],
      ],
    ),
  );
}

function main(): number {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "guardrails-rust-hidden-")));
  try {
    names();
    everyForm(tmp);
    calledByAllowed(tmp);
    workspace(tmp);
    notMeasured(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return failed === 0 ? 0 : 1;
}

process.exitCode = main();
