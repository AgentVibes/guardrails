import "./testIsolation.js";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { packageRoot } from "./packagePaths.js";

// Regression fixtures: in a repository with no TypeScript, `verify` and
// `verify-diff` skipped the repo's own sgconfig.yml, so a `language: rust`
// rule at error severity gated nothing while `doctor` listed it. The repo's
// rules now run in every language. The fixture is a Rust crate (real cargo,
// as in rustCliTest.ts) whose sgconfig.yml lists ONLY a local rust rule: the
// canon is TypeScript, so it is not part of this scan.
//
// cargo is required: without it this test FAILS rather than skipping.

let failed = 0;
function expect(name: string, ok: boolean, detail: unknown): void {
  if (ok) {
    console.log(`  ok  ${name}`);
    return;
  }
  failed++;
  console.error(`FAIL ${name}\n  ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
}

interface Ran {
  status: number;
  out: string;
  stdout: string;
}

let env: NodeJS.ProcessEnv = process.env;

function run(cwd: string, cmd: string, args: string[], input?: string): Ran {
  const res = spawnSync(cmd, args, { cwd, encoding: "utf8", env, input, timeout: 600_000 });
  if (res.error) throw res.error;
  return { status: res.status ?? -1, out: `${res.stdout}${res.stderr}`, stdout: res.stdout };
}

const cli = (cwd: string, ...args: string[]): Ran =>
  run(cwd, "node", [join(packageRoot, "dist", "cli.js"), ...args]);

function git(cwd: string, ...args: string[]): void {
  const r = run(cwd, "git", args);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.out}`);
}

function write(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

const CARGO = '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n';
const CLEAN = "#[must_use]\npub const fn add(x: i32, y: i32) -> i32 {\n    x + y\n}\n";
// Clippy-clean, and the only thing the local rule matches.
const FORBIDDEN = 'pub const NAME: &str = "FORBIDDEN";\n';

const rule = (severity: string): string => `id: no-forbidden-literal
language: rust
severity: ${severity}
message: |
  This repo forbids the FORBIDDEN literal. Repo-local rule, written for Rust.
rule:
  pattern: '"FORBIDDEN"'
`;

const SGCONFIG = "ruleDirs:\n  - .ast-grep/rules\n";

function makeRepo(root: string, severity: string, libTail: string): void {
  write(root, {
    "Cargo.toml": CARGO,
    "src/lib.rs": CLEAN + libTail,
    "sgconfig.yml": SGCONFIG,
    ".ast-grep/rules/no-forbidden-literal.yml": rule(severity),
    ".gitignore": "target/\n",
  });
}

function initGit(root: string): void {
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "test");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
}

function ruleFindings(r: Ran): { rule: string; severity: string; file: string }[] {
  try {
    const parsed = JSON.parse(r.stdout) as {
      findings?: { rule: string; severity: string; file: string }[];
      violations?: { rule: string; severity: string; file: string }[];
    };
    return (parsed.findings ?? parsed.violations ?? []).filter(
      (f) => f.rule === "no-forbidden-literal",
    );
    // ast-grep-ignore: catch-empty -- non-JSON stdout is the answer for a failing run; every assertion that wanted findings fails with the raw output attached
  } catch {
    return [];
  }
}

function steps(base: string): void {
  // 1. An error-tier violation gates verify.
  const bad = join(base, "bad");
  makeRepo(bad, "error", FORBIDDEN);
  const v = cli(bad, "verify", "--json");
  const f = ruleFindings(v);
  expect(
    "rust repo: an error-severity repo rule reports and verify exits 1",
    v.status === 1 && f.length === 1 && f[0]?.file.endsWith("src/lib.rs") === true,
    `exit ${v.status}\n${v.out}`,
  );
  const text = cli(bad, "verify");
  expect(
    "rust repo: the text output names the rule, file and line like any finding",
    text.out.includes("error[no-forbidden-literal]: ") && text.out.includes("src/lib.rs:5"),
    text.out,
  );

  // 2. Without the violation, exit 0.
  const clean = join(base, "clean");
  makeRepo(clean, "error", "");
  const c = cli(clean, "verify");
  expect("rust repo: the same rule with nothing to flag exits 0", c.status === 0, c.out);

  // 3. A warning-tier rule reports but does not gate.
  const warn = join(base, "warn");
  makeRepo(warn, "warning", FORBIDDEN);
  const w = cli(warn, "verify", "--json");
  expect(
    "rust repo: a warning-severity repo rule reports a warning and exits 0",
    w.status === 0 && ruleFindings(w).length === 1 && ruleFindings(w)[0]?.severity === "warning",
    `exit ${w.status}\n${w.out}`,
  );

  // 4. [verify] exclude holds for repo rules.
  const excluded = join(base, "excluded");
  makeRepo(excluded, "error", FORBIDDEN);
  write(excluded, { ".agentvibes/project.toml": '[verify]\nexclude = "^src/"\n' });
  const e = cli(excluded, "verify");
  expect("rust repo: [verify] exclude drops repo-rule findings", e.status === 0, e.out);

  // 5. An sgconfig.yml ast-grep cannot load exits 2, never 0.
  const broken = join(base, "broken");
  makeRepo(broken, "error", "");
  write(broken, { "sgconfig.yml": "ruleDirs: [\n" });
  const b = cli(broken, "verify");
  expect(
    "rust repo: an unparsable sgconfig.yml exits 2 with the reason",
    b.status === 2 && b.out.includes("ast-grep exited"),
    `exit ${b.status}\n${b.out}`,
  );

  // 6. verify-diff: a violation already on main is not new; an added one is.
  const diff = join(base, "diff");
  makeRepo(diff, "error", FORBIDDEN);
  initGit(diff);
  git(diff, "checkout", "-qb", "feat");
  const same = cli(diff, "verify-diff", "--base", "main");
  expect(
    "rust repo: verify-diff ignores a repo-rule violation the branch did not add",
    same.status === 0,
    same.out,
  );
  write(diff, { "src/lib.rs": `${CLEAN + FORBIDDEN}pub const OTHER: &str = "FORBIDDEN";\n` });
  const d = cli(diff, "verify-diff", "--base", "main", "--json");
  const added = ruleFindings(d);
  expect(
    "rust repo: verify-diff catches a newly added repo-rule violation and exits 1",
    d.status === 1 && added.length === 1,
    `exit ${d.status}\n${d.out}`,
  );

  // 7. hook-postedit reports it on the edited .rs file.
  const hook = run(
    diff,
    "node",
    [join(packageRoot, "dist", "cli.js"), "hook-postedit"],
    JSON.stringify({ tool_name: "Edit", tool_input: { file_path: join(diff, "src/lib.rs") } }),
  );
  expect(
    "rust repo: hook-postedit blocks on a repo-rule error in an edited .rs file",
    hook.out.includes('"decision":"block"') && hook.out.includes("no-forbidden-literal"),
    hook.out,
  );
}

function main(): number {
  const base = mkdtempSync(join(tmpdir(), "guardrails-repo-rules-any-"));
  try {
    env = { ...process.env, CARGO_TARGET_DIR: join(base, "target"), CARGO_TERM_COLOR: "never" };
    const cargo = spawnSync("cargo", ["clippy", "--version"], { encoding: "utf8", env });
    if (cargo.error !== undefined || cargo.status !== 0) {
      console.error("FAIL repo-rules-any-language: cargo clippy is not available (mise.toml)");
      return 1;
    }
    steps(base);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
  if (failed > 0) {
    console.error(`\n${failed} repo-rules-any-language check(s) failed`);
    return 1;
  }
  console.log("\nrepo-rules-any-language checks passed");
  return 0;
}

process.exit(main());
