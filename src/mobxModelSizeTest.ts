import "./testIsolation.js";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { packageRoot } from "./packagePaths.js";
import { structureFindings } from "./structure.js";

// `mobx-model-too-large`: a class that calls make(Auto)Observable with more than
// 250 lines or more than 12 getters is one warning. Both sides of both limits,
// in .ts and .tsx, then the CLI in a git repo: the finding is printed, and
// neither `verify` nor `verify-diff` fails because of it.
//
// The sources are generated: a 251-line fixture file would hide which line count
// it stands for.

const RULE = "mobx-model-too-large";

interface Shape {
  lines: number;
  getters: number;
  head?: string;
  observable?: string;
  /** Extra class members, one per line. */
  members?: string[];
}

/** A class of exactly `lines` lines, from its first line to its closing brace. */
function model({
  lines,
  getters,
  head = "export class M {",
  observable = "makeAutoObservable(this);",
  members = [],
}: Shape): string {
  const own = [
    head,
    `  constructor() { ${observable} }`,
    ...Array.from({ length: getters }, (_, i) => `  get g${i}() { return ${i}; }`),
    ...members,
  ];
  const filler = Array.from({ length: lines - own.length - 1 }, (_, i) => `  f${i} = ${i};`);
  return `${[...own, ...filler, "}"].join("\n")}\n`;
}

const nestedGetters = `  static Row = class { ${Array.from({ length: 13 }, (_, i) => `get n${i}() { return 1; }`).join(" ")} };`;

const SILENT: Record<string, string> = {
  "250 lines and 12 getters are within the limits": model({ lines: 250, getters: 12 }),
  "a class that is not a model": model({ lines: 300, getters: 20, observable: "" }),
  "methods named get, setters and fields are not getters": model({
    lines: 60,
    getters: 12,
    members: ["  get(key: string) { return key; }", "  set g0(v: number) {}", "  get = 1;"],
  }),
  "the getters of a nested class are not the model's": model({
    lines: 60,
    getters: 12,
    members: [nestedGetters],
  }),
  "a model nested in a plain class does not make the outer one a model": model({
    lines: 300,
    getters: 0,
    observable: "",
    members: ["  static Row = class { constructor() { makeAutoObservable(this); } };"],
  }),
  "a suppression with a reason": `// ast-grep-ignore: ${RULE} -- one cohesive document model\n${model({ lines: 251, getters: 1 })}`,
};

const REPORTED: Record<string, string> = {
  "251 lines": model({ lines: 251, getters: 0 }),
  "13 getters": model({ lines: 40, getters: 13 }),
  "both limits, still one finding": model({ lines: 300, getters: 20 }),
  makeObservable: model({ lines: 251, getters: 0, observable: "makeObservable(this, {});" }),
  "an abstract class": model({ lines: 251, getters: 0, head: "export abstract class M {" }),
  "a class expression": model({ lines: 251, getters: 0, head: "export const M = class {" }),
  "a decorated class": model({ lines: 251, getters: 13, head: "@sealed export class M {" }),
  "a file with a syntax error, by its lines": `${model({ lines: 251, getters: 13 })}const = ;\n`,
};

let failures = 0;
function check(name: string, ok: boolean, detail: string): void {
  console.log(ok ? `  ok  ${name}` : `FAIL ${name}: ${detail}`);
  if (!ok) failures += 1;
}

function unitChecks(dir: string): void {
  for (const ext of ["ts", "tsx"]) {
    for (const [cases, expected] of [
      [SILENT, 0],
      [REPORTED, 1],
    ] as const) {
      for (const [name, source] of Object.entries(cases)) {
        const file = join(dir, `model.${ext}`);
        writeFileSync(file, source);
        const found = structureFindings([file]).filter((f) => f.rule === RULE);
        const warnings = found.filter((f) => f.severity === "warning").length;
        check(
          `.${ext} ${name} → ${expected}`,
          found.length === expected && warnings === expected,
          JSON.stringify(found),
        );
      }
    }
    const test = join(dir, `model.test.${ext}`);
    writeFileSync(test, model({ lines: 300, getters: 20 }));
    check(
      `${basename(test)} is out of scope → 0`,
      structureFindings([test]).length === 0,
      "reported in a test file",
    );
  }
}

function run(cwd: string, cmd: string, ...args: string[]): { status: number; out: string } {
  const res = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  if (res.error) throw res.error;
  return { status: res.status ?? -1, out: `${res.stdout}${res.stderr}` };
}

/** The warning is printed by `verify` and fails neither command. */
function cliChecks(dir: string): void {
  const cli = join(packageRoot, "dist", "cli.js");
  const git = (...args: string[]): void => {
    const res = run(dir, "git", "-c", "user.email=t@t", "-c", "user.name=t", ...args);
    if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.out}`);
  };
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  writeFileSync(join(dir, "big.ts"), model({ lines: 300, getters: 20 }));

  const verify = run(dir, "node", cli, "verify");
  check(
    "verify prints the warning and exits 0",
    verify.status === 0 && verify.out.includes(`warning[${RULE}]: big.ts:1`),
    `exit ${verify.status}\n${verify.out}`,
  );
  const diff = run(dir, "node", cli, "verify-diff");
  check(
    "verify-diff scans the new file and exits 0",
    diff.status === 0 && diff.out.includes("no new error-tier findings"),
    `exit ${diff.status}\n${diff.out}`,
  );

  // An attempt to turn it into a gate is refused as a config error, not ignored.
  mkdirSync(join(dir, ".agentvibes"));
  writeFileSync(join(dir, ".agentvibes", "project.toml"), `[severity]\n${RULE} = "error"\n`);
  const raised = run(dir, "node", cli, "verify");
  check(
    "[severity] cannot raise it",
    raised.status === 2 && raised.out.includes(`unknown rule '${RULE}'`),
    `exit ${raised.status}\n${raised.out}`,
  );
}

function main(): number {
  const units = mkdtempSync(join(tmpdir(), "guardrails-model-size-"));
  const repo = mkdtempSync(join(tmpdir(), "guardrails-model-size-cli-"));
  try {
    unitChecks(units);
    cliChecks(repo);
  } finally {
    rmSync(units, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
  if (failures > 0) {
    console.error(`mobx-model-size: ${failures} step(s) failed`);
    return 1;
  }
  console.log("mobx-model-size passed");
  return 0;
}

process.exit(main());
