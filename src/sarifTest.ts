import "./testIsolation.js";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { remoteUri } from "./checkoutState.js";
import { packageRoot } from "./packagePaths.js";

// `guardrails verify --sarif FILE` on checkouts made in a temp directory.
// The report has to say exactly what `--json` says, point at the exact code,
// name the checkout and its state, and never pass off "not measured" as "no
// findings". cargo is required, as in rustCliTest: the last part breaks a real
// Rust build.

let failed = 0;
function expect(name: string, ok: boolean, detail: unknown = ""): void {
  if (ok) {
    console.log(`  ok  sarif: ${name}`);
    return;
  }
  failed++;
  console.error(
    `FAIL sarif: ${name}\n  ${typeof detail === "string" ? detail : JSON.stringify(detail, null, 2)}`,
  );
}

const Region = z.object({
  startLine: z.number(),
  startColumn: z.number().optional(),
  endLine: z.number().optional(),
  endColumn: z.number().optional(),
  snippet: z.object({ text: z.string() }).optional(),
});
const Result = z.object({
  ruleId: z.string(),
  level: z.enum(["error", "warning", "note"]),
  locations: z.tuple([
    z.object({
      physicalLocation: z.object({
        artifactLocation: z.object({ uri: z.string(), uriBaseId: z.string().optional() }),
        region: Region.optional(),
        contextRegion: Region.optional(),
      }),
    }),
  ]),
  suppressions: z.array(z.unknown()).length(0),
  partialFingerprints: z.object({ "guardrailsFinding/v1": z.string() }),
  properties: z.object({
    tool: z.string(),
    excerpt: z.object({ startLine: z.number(), text: z.string() }).optional(),
  }),
});
const Log = z.object({
  version: z.literal("2.1.0"),
  runs: z.tuple([
    z.object({
      versionControlProvenance: z
        .array(
          z.object({
            repositoryUri: z.string(),
            revisionId: z.string().optional(),
            branch: z.string().optional(),
          }),
        )
        .optional(),
      invocations: z.tuple([
        z.object({
          executionSuccessful: z.boolean(),
          exitCode: z.number(),
          toolExecutionNotifications: z.array(
            z.object({ message: z.object({ text: z.string() }) }),
          ),
        }),
      ]),
      artifacts: z.array(z.object({ hashes: z.object({ "sha-256": z.string() }).optional() })),
      results: z.array(Result).optional(),
      properties: z.object({
        guardrails: z.object({
          scope: z.string(),
          checkout: z.object({
            root: z.string(),
            repository: z.string(),
            commit: z.string().optional(),
            branch: z.string().optional(),
            uncommittedChanges: z.boolean().optional(),
          }),
          checks: z.array(z.object({ language: z.string(), status: z.string() })),
        }),
      }),
    }),
  ]),
});
type Run = z.infer<typeof Log>["runs"][0];
type SarifResult = z.infer<typeof Result>;

const JsonReport = z.object({
  findings: z.array(z.looseObject({ rule: z.string(), file: z.string(), line: z.number() })),
});

interface Ran {
  status: number;
  stdout: string;
  stderr: string;
}

function sh(cwd: string, cmd: string, args: string[], env: NodeJS.ProcessEnv = {}): Ran {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  return { status: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

function git(cwd: string, ...args: string[]): string {
  const res = sh(cwd, "git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

const CLI = join(packageRoot, "dist", "cli.js");
const cli = (cwd: string, ...args: string[]): Ran => sh(cwd, "node", [CLI, ...args]);

function write(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

const parse = (text: string): Run => Log.parse(JSON.parse(text)).runs[0];

/** Runs verify with a report outside the checkout and returns it. */
function report(tmp: string, cwd: string, ...targets: string[]): Run {
  const out = join(tmp, "report.sarif");
  rmSync(out, { force: true });
  cli(cwd, "verify", "--sarif", out, ...targets);
  return parse(readFileSync(out, "utf8"));
}

const place = (r: SarifResult) => r.locations[0].physicalLocation;
const results = (run: Run): SarifResult[] => run.results ?? [];
const prints = (run: Run): string[] =>
  results(run)
    .map((r) => r.partialFingerprints["guardrailsFinding/v1"])
    .sort();
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

// Two identical empty catches (their fingerprints must differ), one after an
// emoji on its line, one over several lines, one over 30; a text-grep hit after an emoji;
// a component too long to quote whole.
const CODE = [
  "export function run(f: () => void): void {",
  '  const face = "é😀"; try { f(); } catch {}',
  "  try { f(); } catch {}",
  "  try { f(); } catch {}",
  "  try {",
  "    f();",
  "  } catch {",
  "  }",
  "  console.log(face);",
  "}",
  `try { console.log(1); } catch {${"\n".repeat(30)}}`,
  "",
].join("\n");
const SUPPRESSED = 'export const s = "é😀"; // @ts-ignore\n';
const LONG = `export const Long = () => {\n${"  // a line\n".repeat(130)}  return <div />;\n};\n`;

function makeCheckout(dir: string): void {
  write(dir, {
    "package.json": '{"name":"example-app"}\n',
    "src/run.ts": CODE,
    "src/[id] page.ts": SUPPRESSED,
    "src/Long.tsx": LONG,
  });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "one");
}

function sameAsJson(tmp: string, dir: string): void {
  const json = cli(dir, "verify", "--json");
  const withSarif = cli(dir, "verify", "--json", "--sarif", join(tmp, "both.sarif"));
  expect("--json and the exit code are the same with --sarif", same(json, withSarif));
  const listed = JsonReport.parse(JSON.parse(json.stdout)).findings;
  expect(
    "--json has no new keys",
    listed.every((f) => !("region" in f)),
  );
  const run = parse(readFileSync(join(tmp, "both.sarif"), "utf8"));
  const fromSarif = results(run).map((r) => [
    r.ruleId,
    decodeURIComponent(place(r).artifactLocation.uri),
    place(r).region?.startLine ?? 0,
  ]);
  expect(
    "the results are the findings of --json, in order",
    listed.length > 5 &&
      same(
        fromSarif,
        listed.map((f) => [f.rule, f.file, f.line]),
      ),
    { fromSarif, listed },
  );
  expect("the exit code is in the report", run.invocations[0].exitCode === json.status);
  expect(
    "every file with a finding has a hash",
    run.artifacts.length > 0 && run.artifacts.every((a) => a.hashes?.["sha-256"].length === 64),
    run.artifacts,
  );
}

function exactPlaces(run: Run): void {
  const catches = results(run).filter((r) => place(r).artifactLocation.uri === "src/run.ts");
  const onLine = (n: number) => catches.find((r) => place(r).region?.startLine === n);
  const line = CODE.split("\n")[1] ?? "";
  const emoji = onLine(2);
  const region = emoji && place(emoji).region;
  const cut = Array.from(line)
    .slice((region?.startColumn ?? 0) - 1, (region?.endColumn ?? 0) - 1)
    .join("");
  expect(
    "columns count code points: the place after an emoji is the snippet",
    cut !== "" && cut === region?.snippet?.text && cut.endsWith("catch {}"),
    { region, cut },
  );
  const many = catches.find((r) => place(r).region?.endLine === 8);
  const text = many && place(many).region?.snippet?.text;
  expect(
    "a place over several lines has its end and its whole text",
    text?.endsWith("catch {\n  }") === true,
    many,
  );
  const tall = catches.find((r) => place(r).region?.startLine === 11);
  expect(
    "a place too long to quote has an excerpt instead of its text",
    tall !== undefined &&
      place(tall).region?.snippet === undefined &&
      place(tall).contextRegion === undefined &&
      tall.properties.excerpt?.startLine === 11 &&
      tall.properties.excerpt.text.split("\n").length === 20,
    tall,
  );
  const grep = results(run).find((r) => r.ruleId === "ts-suppression");
  expect(
    "a text-grep place is exact and its file name is percent-encoded",
    grep !== undefined &&
      place(grep).region?.startColumn === 27 &&
      place(grep).region?.snippet?.text === "@ts-ignore" &&
      place(grep).artifactLocation.uri === "src/%5Bid%5D%20page.ts",
    grep,
  );
  const long = results(run).find((r) => r.ruleId === "react-component-too-long");
  expect(
    "a structure finding points at the declaration line only",
    long !== undefined &&
      place(long).region?.startLine === 1 &&
      place(long).region?.snippet?.text === "export const Long = () => {",
    long,
  );
}

function fingerprints(tmp: string, dir: string, first: Run): void {
  const before = prints(first);
  expect("identical lines have different fingerprints", new Set(before).size === before.length);
  expect("the same from a subdirectory", same(prints(report(tmp, join(dir, "src"))), before));
  expect("the same with an absolute target", same(prints(report(tmp, dir, dir)), before));
  write(dir, {
    "src/run.ts": `// a new first line\n\n${CODE.replace("  try {\n", "    try {\n")}`,
    "src/Long.tsx": LONG.replace("  // a line\n", "  // a line\n  // one more\n"),
  });
  const after = report(tmp, dir);
  expect("the same after lines move, the indent and a size change", same(prints(after), before));
  git(dir, "checkout", "-q", "--", ".");
}

/** Config entries have no line: each keeps its fingerprint when the one before it goes. */
function configFingerprints(tmp: string): void {
  const dir = join(tmp, "config");
  const off = (path: string, rule: string) => ({
    includes: [path],
    linter: { rules: { suspicious: { [rule]: "off" } } },
  });
  const both = [off("a/**", "noConsole"), off("b/**", "noConsole")];
  const biome = (overrides: object[]): string =>
    JSON.stringify({ extends: ["@agentvibes/guardrails/biome"], overrides });
  write(dir, {
    "package.json": "{}\n",
    "a.ts": "export const x = 1;\n",
    "biome.json": biome(both),
  });
  const all = report(tmp, dir);
  write(dir, { "biome.json": biome(both.slice(1)) });
  const rest = report(tmp, dir);
  const of = (run: Run) => results(run).filter((r) => r.ruleId === "canon-overridden");
  const print = (r: SarifResult | undefined) => r?.partialFingerprints["guardrailsFinding/v1"];
  expect(
    "a config override keeps its fingerprint when the one before it is removed",
    of(all).length === 2 && of(rest).length === 1 && print(of(rest)[0]) === print(of(all)[1]),
    { all, rest },
  );
  expect(
    "a config override points at the file, not at a line",
    of(rest).every((r) => place(r).region === undefined),
  );
}

function checkoutStates(tmp: string, dir: string, first: Run): void {
  const clean = first.properties.guardrails.checkout;
  const head = git(dir, "rev-parse", "HEAD");
  expect(
    "a clean checkout: commit, branch, no uncommitted changes",
    clean.commit === head && clean.branch === "main" && clean.uncommittedChanges === false,
    clean,
  );
  expect("no remote: no provenance entry", first.versionControlProvenance === undefined);

  cli(dir, "verify", "--sarif", "report.sarif");
  // By absolute path: the temp directory is behind a symlink on macOS.
  cli(dir, "verify", "--sarif", join(dir, "report.sarif"));
  const own = parse(readFileSync(join(dir, "report.sarif"), "utf8"));
  rmSync(join(dir, "report.sarif"));
  expect(
    "the report itself is not an uncommitted change",
    own.properties.guardrails.checkout.uncommittedChanges === false,
  );
  write(dir, { "new.ts": "export const x = 1;\n" });
  const dirty = report(tmp, dir).properties.guardrails.checkout;
  rmSync(join(dir, "new.ts"));
  expect("an untracked file is an uncommitted change", dirty.uncommittedChanges === true, dirty);

  const other = join(tmp, "worktree");
  git(dir, "worktree", "add", "-q", "-b", "fix", other);
  write(other, { "src/run.ts": "export const x = 1;\n" });
  git(other, "commit", "-qam", "two");
  const fixed = report(tmp, other);
  const state = fixed.properties.guardrails.checkout;
  expect(
    "another worktree is another checkout with its own findings",
    state.root !== clean.root &&
      state.repository !== undefined &&
      state.branch === "fix" &&
      state.commit === git(other, "rev-parse", "HEAD") &&
      results(fixed).length < results(first).length,
    state,
  );
  git(other, "checkout", "-q", "--detach");
  const detached = report(tmp, other).properties.guardrails.checkout;
  expect("a detached HEAD has a commit and no branch", !("branch" in detached), detached);

  git(
    dir,
    "remote",
    "add",
    "origin",
    "https://someone:secret@example.com/owner/app.git?key=secret",
  );
  const text = JSON.stringify(report(tmp, dir));
  const remote = parse(JSON.stringify({ version: "2.1.0", runs: [JSON.parse(text)] }));
  expect(
    "the remote is in the provenance, its credentials nowhere in the report",
    remote.versionControlProvenance?.[0]?.repositoryUri === "https://example.com/owner/app.git" &&
      remote.versionControlProvenance[0].revisionId === head &&
      !readFileSync(join(tmp, "report.sarif"), "utf8").includes("secret"),
    remote.versionControlProvenance,
  );
}

function remotes(): void {
  const cases: [string, string | undefined][] = [
    ["git@example.com:owner/app.git", "ssh://example.com/owner/app.git"],
    ["ssh://git@example.com:2222/owner/app.git", "ssh://example.com:2222/owner/app.git"],
    ["https://example.com/owner/app", "https://example.com/owner/app"],
    ["/srv/git/app.git", undefined],
    ["../app.git", undefined],
  ];
  for (const [remote, want] of cases)
    expect(`remote ${remote} → ${want}`, remoteUri(remote) === want, remoteUri(remote));
}

function scopesAndOutputs(tmp: string, dir: string): void {
  const part = report(tmp, dir, "src/Long.tsx");
  expect("a run on some paths says so", part.properties.guardrails.scope === "paths");

  const plain = join(tmp, "plain");
  write(plain, { "package.json": "{}\n", "a.ts": "try { f(); } catch {}\n" });
  const noGit = report(tmp, plain);
  expect(
    "outside git: findings, and no commit",
    results(noGit).length > 0 && !("commit" in noGit.properties.guardrails.checkout),
    noGit,
  );

  const many = join(tmp, "many");
  write(many, { "package.json": "{}\n", "a.ts": "try { f(); } catch {}\n".repeat(400) });
  const piped = sh(many, "sh", ["-c", `node "${CLI}" verify --sarif - | cat`]);
  expect(
    "--sarif - prints the whole report through a pipe and nothing else",
    piped.stdout.length > 64 * 1024 && results(parse(piped.stdout)).length >= 400,
    piped.stdout.slice(0, 300),
  );

  const usage: [string, string[]][] = [
    ["--sarif without a file", ["verify", "--sarif"]],
    ["--sarif followed by an option", ["verify", "--sarif", "--base", "x"]],
    ["--sarif - with --json", ["verify", "--sarif", "-", "--json"]],
    ["--sarif on another command", ["verify-diff", "--sarif", "x.sarif"]],
    ["a report that cannot be written", ["verify", "--sarif", "no/such/dir/x.sarif"]],
  ];
  for (const [name, args] of usage) {
    const res = cli(dir, ...args);
    expect(
      `${name}: exit 2, no stack trace`,
      res.status === 2 && !/\n\s+at /.test(res.stderr),
      res,
    );
  }
}

/** A run that checked nothing replaces the old report with one that says so. */
function notMeasured(tmp: string, dir: string): void {
  const out = join(tmp, "stale.sarif");
  const attempt = (args: string[] = []): { status: number; run: Run } => {
    writeFileSync(out, "the report of an earlier run");
    const { status } = cli(dir, "verify", "--sarif", out, ...args);
    return { status, run: parse(readFileSync(out, "utf8")) };
  };
  const failedRun = ({ status, run }: ReturnType<typeof attempt>): boolean =>
    status === 2 &&
    run.results === undefined &&
    !run.invocations[0].executionSuccessful &&
    run.invocations[0].toolExecutionNotifications.length === 1;

  const broken: [string, Record<string, string>][] = [
    ["a bad language config", { ".agentvibes/project.toml": '[languages]\nenabled = "x"\n' }],
    [
      "a bad severity table",
      { ".agentvibes/project.toml": '[severity]\nno-such-rule = "error"\n' },
    ],
    ["a rule file that does not load", { "sgconfig.yml": "ruleDirs: [nowhere]\n" }],
    ["preset drift", { "biome.json": '{"linter":{"enabled":true}}\n' }],
  ];
  for (const [name, files] of broken) {
    write(dir, files);
    const got = attempt();
    expect(`${name}: no results, the reason instead`, failedRun(got), got);
    for (const f of Object.keys(files)) rmSync(join(dir, f));
  }
  const missing = attempt(["no-such-dir"]);
  expect("a missing path: no results, the reason instead", failedRun(missing), missing);
}

function brokenRustBuild(tmp: string): void {
  const dir = join(tmp, "mixed");
  write(dir, {
    "package.json": "{}\n",
    "a.ts": "try { f(); } catch {}\n",
    "Cargo.toml": '[package]\nname = "example"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/lib.rs": 'pub fn len(v: &[u8]) -> bool {\n    let _s = "é😀"; v.len() == 0\n}\n',
  });
  git(dir, "init", "-q", "-b", "main");
  const env = { CARGO_TARGET_DIR: join(tmp, "target") };
  const out = join(tmp, "rust.sarif");
  const verify = (): { status: number; run: Run } => {
    // A TERM as in a real terminal: rustfmt used to colour its diff then.
    const { status } = sh(dir, "node", [CLI, "verify", "--sarif", out], {
      ...env,
      TERM: "xterm-256color",
    });
    return { status, run: parse(readFileSync(out, "utf8")) };
  };
  const built = verify().run;
  const lint = results(built).find((r) => r.ruleId === "clippy::len_zero");
  expect(
    "a clippy finding after an emoji has its exact place",
    lint !== undefined &&
      place(lint).region?.snippet?.text === "v.len() == 0" &&
      lint.properties.tool === "clippy",
    built,
  );
  expect(
    "unformatted Rust is a rustfmt finding, not a check that could not run",
    results(built).some((r) => r.ruleId === "rustfmt") && built.invocations[0].executionSuccessful,
    built,
  );
  write(dir, { "src/lib.rs": "pub fn broken() -> i32 {\n    missing()\n}\n" });
  const { run } = verify();
  const status = Object.fromEntries(
    run.properties.guardrails.checks.map((c) => [c.language, c.status]),
  );
  expect(
    "a Rust build that fails: rust is not measured, the TypeScript results stay",
    same(status, { typescript: "measured", rust: "unavailable" }) &&
      results(run).some((r) => place(r).artifactLocation.uri === "a.ts") &&
      !run.invocations[0].executionSuccessful,
    run,
  );
}

function main(): number {
  const tmp = mkdtempSync(join(tmpdir(), "guardrails-sarif-"));
  try {
    const dir = join(tmp, "app");
    makeCheckout(dir);
    const first = report(tmp, dir);
    sameAsJson(tmp, dir);
    exactPlaces(first);
    fingerprints(tmp, dir, first);
    checkoutStates(tmp, dir, first);
    remotes();
    configFingerprints(tmp);
    scopesAndOutputs(tmp, dir);
    notMeasured(tmp, dir);
    brokenRustBuild(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return failed === 0 ? 0 : 1;
}

process.exitCode = main();
