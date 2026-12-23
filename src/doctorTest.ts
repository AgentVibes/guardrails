import "./testIsolation.js";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { dropGitignored } from "./fileSloc.js";
import { collectFiles } from "./fileWalk.js";
import { packageRoot } from "./packagePaths.js";
import { sharedRun } from "./runCache.js";

// What keeps doctor fast without changing its answers: it asks for all the
// tool versions at once, lists the tree once, and does not ask git about the
// files of a folder that is ignored as a whole.

const CLI = join(packageRoot, "dist", "cli.js");
let failed = 0;

function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    console.log(`  ok  ${name}`);
    return;
  }
  failed += 1;
  console.error(`FAIL ${name}${detail === "" ? "" : `\n  ${detail}`}`);
}

const made: string[] = [];

function makeDir(tree: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "guardrails-doctor-"));
  made.push(dir);
  for (const [relPath, content] of Object.entries(tree)) {
    const full = join(dir, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

function git(cwd: string, ...args: string[]): void {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
}

function shim(dir: string, name: string, body: string): void {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

interface Tools {
  "ast-grep": { found: boolean };
  biome: { found: boolean };
  mise: boolean;
  rust: Record<string, { found: boolean; version?: string; hint?: string }>;
}

function doctor(root: string, path: string): Tools {
  const res = spawnSync(process.execPath, [CLI, "doctor", "--json"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PATH: path },
    maxBuffer: 64 * 1024 * 1024,
  });
  return (JSON.parse(res.stdout) as { tools: Tools }).tools;
}

const RUST_REPO = {
  "package.json": '{"name":"example-app","private":true}\n',
  "Cargo.toml": '[package]\nname = "example"\nversion = "0.1.0"\nedition = "2021"\n',
  "src/lib.rs": "pub fn one() -> u8 {\n    1\n}\n",
};

/** Six tools that answer only when all six have been asked. */
function versionsAreAskedAtOnce(): void {
  const root = makeDir(RUST_REPO);
  const bin = makeDir();
  const asked = makeDir();
  for (const name of ["ast-grep", "biome", "mise", "cargo"]) {
    shim(
      bin,
      name,
      [
        `: > "${asked}/${name}-$1"`,
        "i=0",
        `while [ "$(ls "${asked}" | wc -l)" -lt 6 ]; do`,
        `  i=$((i + 1)); [ "$i" -gt 600 ] && exit 1`,
        "  sleep 0.05",
        "done",
        `echo "${name} $*"`,
      ].join("\n"),
    );
  }
  const tools = doctor(root, `${bin}${delimiter}${process.env.PATH}`);
  const found = [
    tools["ast-grep"].found,
    tools.biome.found,
    tools.mise,
    ...Object.values(tools.rust).map((t) => t.found),
  ];
  check(
    "the version questions run at the same time",
    found.length === 6 && found.every(Boolean),
    `${JSON.stringify(tools)} asked: ${readdirSync(asked).join(", ")}`,
  );
}

function rustToolFailures(): void {
  const root = makeDir(RUST_REPO);
  const bin = makeDir();
  const state = makeDir();
  // clippy fails the first time only; rustfmt always.
  shim(
    bin,
    "cargo",
    [
      `if [ "$1" = clippy ] && [ ! -e "${state}/clippy" ]; then : > "${state}/clippy"; exit 1; fi`,
      `if [ "$1" = fmt ]; then echo "no rustfmt here" >&2; exit 1; fi`,
      `echo "cargo $*"`,
    ].join("\n"),
  );
  const { rust } = doctor(root, `${bin}${delimiter}${process.env.PATH}`);
  check(
    "a Rust tool that fails once is asked again",
    rust.clippy?.version === "cargo clippy --version",
    JSON.stringify(rust.clippy),
  );
  check(
    "a missing Rust tool keeps its reason in the hint",
    rust.rustfmt?.hint === "rustup component add rustfmt (no rustfmt here)",
    JSON.stringify(rust.rustfmt),
  );
}

function treeIsListedOnce(): void {
  const root = makeDir(RUST_REPO);
  git(root, "init", "-q");
  git(root, "add", "-A");
  const bin = makeDir();
  const log = join(makeDir(), "git.log");
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  shim(bin, "git", `echo "$*" >> "${log}"\nexec "${real}" "$@"`);
  doctor(root, `${bin}${delimiter}${process.env.PATH}`);
  const listings = readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line.includes("ls-files"));
  check(
    "doctor asks git for each listing once",
    listings.length > 0 && new Set(listings).size === listings.length,
    listings.join("\n  "),
  );
}

function answersAreSharedOnlyInsideARun(): void {
  const root = makeDir({ "a.ts": "" });
  const names = (): number => collectFiles([root], [".ts"]).length;
  const inside = sharedRun(() => {
    const before = names();
    writeFileSync(join(root, "b.ts"), "");
    return [before, names()];
  });
  writeFileSync(join(root, "c.ts"), "");
  check(
    "a walk is shared within a run and read again after it",
    inside.join() === "1,1" && names() === 3,
    `inside ${inside.join()}, after ${names()}`,
  );
}

function ignoredFoldersAreNotAskedAbout(): void {
  const root = makeDir({
    ".gitignore": "vendor/\ngenerated/\n*.gen.ts\n",
    "src/a.ts": "",
    "src/a.gen.ts": "",
    "vendor/tracked.ts": "",
    "vendor/dep/index.ts": "",
    "generated/one.ts": "",
    // git prints this name in quotes, and such a file has always stayed.
    "generated/é.ts": "",
  });
  git(root, "init", "-q");
  git(root, "add", "-f", "vendor/tracked.ts", "src/a.ts");
  const kept = dropGitignored(collectFiles([root], [".ts"]), root)
    .map((f) => f.slice(root.length + 1))
    .sort();
  check(
    "ignored files are dropped, a tracked one in an ignored folder stays",
    kept.join() === "generated/é.ts,src/a.ts,vendor/tracked.ts",
    kept.join(", "),
  );
}

try {
  versionsAreAskedAtOnce();
  rustToolFailures();
  treeIsListedOnce();
  answersAreSharedOnlyInsideARun();
  ignoredFoldersAreNotAskedAbout();
} finally {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
}
if (failed > 0) process.exitCode = 1;
