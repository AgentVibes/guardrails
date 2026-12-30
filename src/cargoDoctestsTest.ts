import "./testIsolation.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hasDocCode, runCargoDoctests, type Spawn, selection } from "./tasks/cargoDoctests.js";
import { cargoNextestProvider } from "./tasks/test.js";

let failed = 0;

function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    console.log(`  ok  ${name}`);
    return;
  }
  failed += 1;
  console.error(`FAIL ${name}${detail === "" ? "" : `\n  ${detail}`}`);
}

function makeFixture(tree: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "guardrails-doctests-"));
  for (const [relPath, content] of Object.entries(tree)) {
    const full = join(dir, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

function selectionCases(): void {
  check("the nextest provider runs doctests after it", cargoNextestProvider.after !== undefined);
  const sel = selection([
    "-p",
    "a",
    "--package=b",
    "--exclude",
    "c",
    "--features",
    "x",
    "--locked",
    "-E",
    "test(foo)",
    "name",
    "--",
    "--nocapture",
  ]);
  check(
    "doctests keep package, feature and lockfile flags and drop nextest-only ones",
    JSON.stringify(sel) ===
      JSON.stringify({
        shared: ["--features", "x", "--locked"],
        packages: ["a", "b"],
        exclude: ["c"],
        workspace: false,
      }),
    JSON.stringify(sel),
  );
}

function runCases(): void {
  const dir = makeFixture({
    "with/src/lib.rs": "//! Adds.\n//! ```\n//! assert_eq!(2, 1 + 1);\n//! ```\npub fn f() {}\n",
    "readme/src/lib.rs": '#![doc = include_str!("../README.md")]\n',
    "plain/src/lib.rs": "/// Adds one.\npub fn f() {}\n",
    "plain/target/x.rs": "/// ```\n",
    "bin/src/main.rs": "/// ```\nfn main() {}\n",
  });
  try {
    check("doc comment with a code block counts", hasDocCode(join(dir, "with/src")));
    check("docs from include_str count", hasDocCode(join(dir, "readme/src")));
    check("prose doc comments and target/ do not count", !hasDocCode(join(dir, "plain")));

    const pkg = (name: string, kinds: string[], src: string) => ({
      id: `path+file:///${name}`,
      name,
      targets: [{ kind: kinds, src_path: join(dir, src) }],
    });
    const meta = (pkgs: ReturnType<typeof pkg>[]) =>
      JSON.stringify({ packages: pkgs, workspace_members: pkgs.map((p) => p.id) });
    const calls: string[][] = [];
    const fake =
      (metadata: string): Spawn =>
      (_file, args) => {
        calls.push(args);
        return { status: 0, stdout: args[0] === "metadata" ? metadata : "" };
      };
    const both = meta([
      pkg("with", ["lib"], "with/src/lib.rs"),
      pkg("bin", ["bin"], "bin/src/main.rs"),
    ]);

    const code = runCargoDoctests(dir, ["--workspace", "--locked"], fake(both));
    check(
      "nextest is followed by cargo test --doc for the library packages only",
      code === 0 &&
        JSON.stringify(calls[1]) === JSON.stringify(["test", "--doc", "-p", "with", "--locked"]),
      JSON.stringify(calls),
    );

    calls.length = 0;
    runCargoDoctests(dir, ["-p", "bin"], fake(both));
    check(
      "no library target selected: cargo test --doc is not run",
      calls.length === 1,
      JSON.stringify(calls),
    );

    calls.length = 0;
    runCargoDoctests(dir, [], fake(meta([pkg("plain", ["lib"], "plain/src/lib.rs")])));
    check(
      "no code block in doc comments: cargo test --doc is not run",
      calls.length === 1,
      JSON.stringify(calls),
    );

    const failing: Spawn = (_f, args) => ({
      status: args[0] === "metadata" ? 0 : 101,
      stdout: both,
    });
    check("a failing doctest fails the task", runCargoDoctests(dir, [], failing) === 101);

    const noMeta: Spawn = () => ({ status: 101, stdout: "" });
    check("cargo metadata failing fails the task", runCargoDoctests(dir, [], noMeta) === 101);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main(): number {
  selectionCases();
  runCases();
  if (failed > 0) {
    console.error(`\n${failed} cargo doctests check(s) failed`);
    return 1;
  }
  console.log("\ncargo doctests passed");
  return 0;
}

process.exitCode = main();
