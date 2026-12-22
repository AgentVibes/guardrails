import "./testIsolation.js";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIR_RULE } from "./componentDirFanout.js";
import type { Finding } from "./findings.js";
import { packageRoot } from "./packagePaths.js";
import { structureFindings } from "./structure.js";

// `component-dir-fanout`: more than 25 component files directly in one folder is
// one warning. Both sides of the limit, what does not count, then the CLI in a
// git repo: the finding is printed and fails neither `verify` nor `verify-diff`.

const component = (name: string): string => `export const ${name} = () => <p>${name}</p>;\n`;

let failures = 0;
function check(name: string, ok: boolean, detail: string): void {
  console.log(ok ? `  ok  ${name}` : `FAIL ${name}: ${detail}`);
  if (!ok) failures += 1;
}

/** C10.tsx, C11.tsx …: two digits, so that the sorted order is the numeric one. */
function fill(dir: string, count: number): void {
  mkdirSync(dir, { recursive: true });
  for (let i = 10; i < 10 + count; i += 1)
    writeFileSync(join(dir, `C${i}.tsx`), component(`C${i}`));
}

const found = (dir: string): Finding[] =>
  structureFindings([dir]).filter((f) => f.rule === DIR_RULE);

function unitChecks(root: string): void {
  const dir = join(root, "ui");
  fill(dir, 25);
  check("25 component files → 0", found(root).length === 0, JSON.stringify(found(root)));

  writeFileSync(join(dir, "useThing.tsx"), "export const useThing = () => 1;\n");
  writeFileSync(join(dir, "C10.test.tsx"), component("Test"));
  writeFileSync(join(dir, "C10.stories.tsx"), component("Story"));
  writeFileSync(join(dir, "helper.ts"), "export const helper = 1;\n");
  writeFileSync(join(dir, "C10.tsx"), component("C10") + component("Second"));
  fill(join(dir, "parts"), 25);
  check(
    "hooks, tests, stories, .ts files, a second component and a subfolder do not count → 0",
    found(root).length === 0,
    JSON.stringify(found(root)),
  );

  writeFileSync(join(dir, "C10.tsx"), `// a comment\n${component("C10")}`);
  writeFileSync(join(dir, "Zed.tsx"), component("Zed"));
  const over = found(root);
  const [finding] = over;
  check(
    "26 component files → 1 warning on the first file's component",
    over.length === 1 &&
      finding?.severity === "warning" &&
      finding.file === join(dir, "C10.tsx") &&
      finding.line === 2 &&
      finding.message.includes("26 component files"),
    JSON.stringify(over),
  );
  check(
    "one file of that folder on its own → 0",
    found(join(dir, "Zed.tsx")).length === 0,
    "reported from a single file",
  );
}

function run(cwd: string, cmd: string, ...args: string[]): { status: number; out: string } {
  const res = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  if (res.error) throw res.error;
  return { status: res.status ?? -1, out: `${res.stdout}${res.stderr}` };
}

function cliChecks(dir: string): void {
  const cli = join(packageRoot, "dist", "cli.js");
  const git = (...args: string[]): void => {
    const res = run(dir, "git", "-c", "user.email=t@t", "-c", "user.name=t", ...args);
    if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.out}`);
  };
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  fill(join(dir, "ui"), 26);

  const verify = run(dir, "node", cli, "verify");
  check(
    "verify prints the warning and exits 0",
    verify.status === 0 && verify.out.includes(`warning[${DIR_RULE}]: ui/C10.tsx:1`),
    `exit ${verify.status}\n${verify.out}`,
  );
  const diff = run(dir, "node", cli, "verify-diff");
  check(
    "verify-diff exits 0",
    diff.status === 0 && diff.out.includes("no new error-tier findings"),
    `exit ${diff.status}\n${diff.out}`,
  );

  // A comment without a rule id hides the marker too, so these 26 are not counted.
  // The SARIF report's second scan reads only files with such a comment, sees 26
  // of them in one folder, and must not report that as a finding a comment hides.
  for (let i = 10; i < 36; i += 1)
    writeFileSync(
      join(dir, "ui", `A${i}.tsx`),
      `// ast-grep-ignore -- test\n${component(`A${i}`)}`,
    );
  const sarif = run(dir, "node", cli, "verify", "--sarif", "-");
  const results = sarif.out.split(`"ruleId": "${DIR_RULE}"`).length - 1;
  check(
    "the SARIF report has it once, not again as a hidden finding",
    sarif.status === 0 && results === 1,
    `exit ${sarif.status}, ${results} result(s)`,
  );
}

function main(): number {
  const units = mkdtempSync(join(tmpdir(), "guardrails-component-dir-"));
  const repo = mkdtempSync(join(tmpdir(), "guardrails-component-dir-cli-"));
  try {
    unitChecks(units);
    cliChecks(repo);
  } finally {
    rmSync(units, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
  if (failures > 0) {
    console.error(`component-dir-fanout: ${failures} step(s) failed`);
    return 1;
  }
  console.log("component-dir-fanout passed");
  return 0;
}

process.exit(main());
