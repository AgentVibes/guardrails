import "./testIsolation.js";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { packageRoot } from "./packagePaths.js";

// The findings a comment hides, in the report of `guardrails verify --sarif`:
// all of them, each with its comment and reason, none that is not hidden, and
// never "nothing hidden" when they could not be looked for.

let failed = 0;
function expect(name: string, ok: boolean, detail: unknown = ""): void {
  if (ok) {
    console.log(`  ok  sarif-hidden: ${name}`);
    return;
  }
  failed++;
  console.error(`FAIL sarif-hidden: ${name}\n  ${JSON.stringify(detail, null, 2)}`);
}

const Place = z.object({
  artifactLocation: z.object({ uri: z.string() }),
  // A config entry has no line.
  region: z
    .object({ startLine: z.number(), snippet: z.object({ text: z.string() }).optional() })
    .optional(),
});
const Result = z.object({
  ruleId: z.string(),
  locations: z.tuple([z.object({ physicalLocation: Place })]),
  partialFingerprints: z.object({ "guardrailsFinding/v1": z.string() }),
  suppressions: z
    .array(
      z.object({
        kind: z.literal("inSource"),
        justification: z.string().optional(),
        location: z.object({ physicalLocation: Place.required() }),
      }),
    )
    .max(1)
    .optional(),
});
const Log = z.object({
  runs: z.tuple([
    z.object({
      results: z.array(Result),
      properties: z.object({
        guardrails: z.object({
          suppressedFindings: z.array(
            z.object({
              tools: z.array(z.string()),
              status: z.enum(["measured", "unavailable"]),
              reasons: z.array(z.string()).optional(),
            }),
          ),
        }),
      }),
    }),
  ]),
});
type Run = z.infer<typeof Log>["runs"][0];
type SarifResult = z.infer<typeof Result>;

const JsonReport = z.object({
  findings: z.array(z.object({ rule: z.string(), file: z.string(), line: z.number() })),
});

function write(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

const CLI = join(packageRoot, "dist", "cli.js");

/** Its own temp directory shows whether the copy of the code is removed. */
function verify(tmp: string, cwd: string, ...args: string[]): { status: number; stdout: string } {
  const res = spawnSync("node", [CLI, "verify", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, TMPDIR: join(tmp, "tmpdir") },
  });
  if (res.error) throw res.error;
  return { status: res.status ?? -1, stdout: res.stdout };
}

function report(tmp: string, cwd: string, ...targets: string[]): Run {
  const out = join(tmp, "report.sarif");
  rmSync(out, { force: true });
  verify(tmp, cwd, "--sarif", out, ...targets);
  return Log.parse(JSON.parse(readFileSync(out, "utf8"))).runs[0];
}

const uri = (r: SarifResult): string => r.locations[0].physicalLocation.artifactLocation.uri;
const line = (r: SarifResult): number => r.locations[0].physicalLocation.region?.startLine ?? 0;
const hidden = (run: Run): SarifResult[] =>
  run.results.filter((r) => (r.suppressions?.length ?? 0) > 0);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** `rule file:line <- comment's line (reason)`, sorted. */
const listed = (run: Run): string[] =>
  hidden(run)
    .map((r) => {
      const [by] = r.suppressions ?? [];
      const at = by?.location.physicalLocation.region.startLine;
      return `${r.ruleId} ${uri(r)}:${line(r)} <- ${at} (${by?.justification ?? "none"})`;
    })
    .sort();

const CATCH = "try { f(); } catch {}";
const long = (name: string): string =>
  `export const ${name} = () => {\n${"  // a line\n".repeat(130)}  return <div />;\n};\n`;

const FILES: Record<string, string> = {
  "package.json": '{"name":"example-app"}\n',
  ".gitignore": "generated.ts\n",
  "generated.ts": `// ast-grep-ignore\n${CATCH}\n`,
  // The same directory name as the rules' own, so the globs below have to match.
  "sgconfig.yml": "ruleDirs:\n  - tools/rules # ours\n",
  "tools/rules/no-foo.yml":
    'id: no-foo\nlanguage: ts\nseverity: error\nmessage: no foo\nfiles: ["src/**"]\nrule: { pattern: foo($$$) }\n',
  "tools/foo.ts": "// ast-grep-ignore\nfoo(1);\n",
  "src/foo.ts": "// ast-grep-ignore: no-foo -- the only place\nfoo(1);\nfoo(2);\n",
  "src/lines.ts": [
    "f();",
    "// ast-grep-ignore: catch-empty -- é😀 is fine",
    `const face = "é😀"; ${CATCH}`,
    "// ast-grep-ignore",
    CATCH,
    `${CATCH} // ast-grep-ignore: catch-empty`,
    "// ast-grep-ignore: other-rule -- does not cover the next line",
    CATCH,
    "/* ast-grep-ignore: catch-empty",
    "   -- over two lines */",
    CATCH,
    'const text = "ast-grep-ignore";',
    CATCH,
    "",
  ].join("\n"),
  "src/whole.ts": `// ast-grep-ignore: catch-empty -- the whole file\n\n${CATCH}\nf();\n${CATCH}\n`,
  "src/Page.tsx": `// ast-grep-ignore: react-component-too-long -- one long form\n${long("Page")}`,
  "src/Row.tsx": [
    "export const Row = ({ on }: { on: boolean }) => (",
    "  <div>",
    "    {/* ast-grep-ignore: jsx-ternary -- why not */}",
    "    {on ? <b /> : null}",
    "    {/* ast-grep-ignore: jsx-ternary */}",
    "    {on ? <i /> : null}",
    "  </div>",
    ");",
    "",
  ].join("\n"),
  "page.html": "<style>a { color: red }</style>\n<script>f();</script>\n<!-- ast-grep-ignore -->\n",
};

function everyForm(tmp: string, dir: string): void {
  const run = report(tmp, dir);
  const got = listed(run);
  const lines = got.filter((l) => l.includes("src/lines.ts"));
  expect(
    "a comment above, without a rule, and on the same line; a wrong rule hides nothing",
    same(lines, [
      "catch-empty src/lines.ts:3 <- 2 (é😀 is fine)",
      "catch-empty src/lines.ts:5 <- 4 (none)",
      "catch-empty src/lines.ts:6 <- 6 (none)",
    ]),
    got,
  );
  expect(
    "a first line followed by an empty one hides in the whole file",
    same(
      got.filter((l) => l.includes("src/whole.ts")),
      [
        "catch-empty src/whole.ts:3 <- 1 (the whole file)",
        "catch-empty src/whole.ts:5 <- 1 (the whole file)",
      ],
    ),
    got,
  );
  expect(
    "a structure finding",
    got.includes("react-component-too-long src/Page.tsx:2 <- 1 (one long form)"),
    got,
  );
  expect(
    "the JSX form hides with a reason and does not without one",
    same(
      got.filter((l) => l.includes("src/Row.tsx")),
      ["jsx-ternary src/Row.tsx:4 <- 3 (why not)"],
    ) && run.results.some((r) => uri(r) === "src/Row.tsx" && line(r) === 6),
    run.results.filter((r) => uri(r) === "src/Row.tsx"),
  );
  expect(
    "a rule of the repo, only where its globs apply; an ignored file is not scanned",
    same(
      got.filter((l) => /foo|generated/.test(l)),
      ["no-foo src/foo.ts:2 <- 1 (the only place)"],
    ),
    got,
  );
  const emoji = hidden(run).find((r) => uri(r) === "src/lines.ts" && line(r) === 3);
  expect(
    "the code of a hidden finding is the real one",
    emoji?.locations[0].physicalLocation.region?.snippet?.text.endsWith("catch {}") === true &&
      !JSON.stringify(run).includes("ast-grep-ignor_"),
    emoji,
  );
  expect("the copy of the code is removed", readdirSync(join(tmp, "tmpdir")).length === 0);
  expect(
    "the same with an absolute target behind a symlink",
    same(listed(report(tmp, dir, dir)), got),
  );
  expect(
    "only the paths that were asked for",
    same(
      listed(report(tmp, dir, "src/whole.ts")),
      got.filter((l) => l.includes("src/whole.ts")),
    ),
  );
}

function restUnchanged(tmp: string, dir: string): void {
  const out = join(tmp, "both.sarif");
  const json = verify(tmp, dir, "--json");
  expect(
    "--json and the exit code do not change",
    same(json, verify(tmp, dir, "--json", "--sarif", out)),
  );
  const run = Log.parse(JSON.parse(readFileSync(out, "utf8"))).runs[0];
  const shown = run.results.filter((r) => r.suppressions?.length === 0);
  const count = hidden(run).length;
  expect(
    "the results that are not hidden are the findings of --json, and come first",
    count > 0 &&
      same(
        shown.map((r) => [r.ruleId, uri(r)]),
        JsonReport.parse(JSON.parse(json.stdout)).findings.map((f) => [f.rule, f.file]),
      ) &&
      same(run.results.slice(0, shown.length), shown),
  );
}

function sameOrder(tmp: string): void {
  const dir = join(tmp, "order");
  const names = Array.from({ length: 80 }, (_, i) => `src/f${String(i).padStart(2, "0")}.ts`);
  write(dir, {
    "package.json": "{}\n",
    ...Object.fromEntries(names.map((n) => [n, `f();\n${CATCH}\n${CATCH}\n`])),
  });
  const got = JsonReport.parse(JSON.parse(verify(tmp, dir, "--json").stdout)).findings;
  const files = got.filter((f) => f.rule === "catch-empty").map((f) => f.file);
  expect(
    "findings are in the order of the files, not the order they were read in",
    same(
      files,
      names.flatMap((n) => [n, n]),
    ),
    files,
  );
}

function keepsFingerprints(tmp: string): void {
  const dir = join(tmp, "prints");
  const code = (comment: string): Record<string, string> => ({
    "package.json": "{}\n",
    "a.ts": `f();\n${comment}\n${CATCH}\n${CATCH}\n`,
  });
  const prints = (run: Run): string[] =>
    run.results
      .filter((r) => r.ruleId === "catch-empty")
      .sort((a, b) => line(a) - line(b))
      .map((r) => r.partialFingerprints["guardrailsFinding/v1"]);
  write(dir, code("// nothing"));
  const open = report(tmp, dir);
  write(dir, code("// ast-grep-ignore: catch-empty -- why"));
  const closed = report(tmp, dir);
  expect(
    "hiding one of two identical findings changes no fingerprint",
    hidden(open).length === 0 &&
      hidden(closed).length === 1 &&
      prints(open).length === 2 &&
      same(prints(open), prints(closed)),
    { open: prints(open), closed: prints(closed) },
  );
}

function outOfScope(tmp: string): void {
  const dir = join(tmp, "scope");
  write(dir, {
    "package.json": "{}\n",
    ".agentvibes/project.toml": '[verify]\nexclude = "^vendor/"\n',
    "vendor/a.ts": `// ast-grep-ignore\n${CATCH}\n`,
    "a.ts": `// ast-grep-ignore\n${CATCH}\n`,
  });
  expect(
    "nothing from an excluded path",
    same(listed(report(tmp, dir)), ["catch-empty a.ts:2 <- 1 (none)"]),
  );
}

/** Several comments near one finding: the one that hides it is named, not the nearest. */
function rightComment(tmp: string): void {
  const dir = join(tmp, "right");
  const part = (name: string): string => `export const ${name} = () => <div />;\n`;
  write(dir, {
    "package.json": "{}\n",
    "above.ts": `f();\n// ast-grep-ignore: other-rule -- not this\n${CATCH} // ast-grep-ignore\n`,
    "whole.ts": `// ast-grep-ignore -- all of it\n\nf();\n// ast-grep-ignore: other-rule -- not this\n${CATCH}\n`,
    "crlf.ts": `f();\r\n// ast-grep-ignore: catch-empty -- windows\r\n${CATCH}\r\n`,
    "components/Two.tsx": `${part("One")}// ast-grep-ignore: react-multi-component -- a pair\n${part("Two")}`,
  });
  const run = report(tmp, dir);
  expect(
    "the comment that hides the finding, with its reason",
    same(listed(run), [
      "catch-empty above.ts:3 <- 3 (none)",
      "catch-empty crlf.ts:3 <- 2 (windows)",
      "catch-empty whole.ts:5 <- 1 (all of it)",
      "react-component-needs-folder components/Two.tsx:3 <- 2 (a pair)",
      "react-multi-component components/Two.tsx:3 <- 2 (a pair)",
    ]),
    [listed(run), run.properties.guardrails.suppressedFindings],
  );
}

/** The copy cannot use this repo's config: relative rule directories in a form we do not read. */
function notLookedFor(tmp: string): void {
  const dir = join(tmp, "unread");
  write(dir, {
    "package.json": "{}\n",
    "sgconfig.yml": "ruleDirs: [rules]\n",
    "rules/no-foo.yml":
      "id: no-foo\nlanguage: ts\nseverity: error\nmessage: no foo\nrule: { pattern: foo($$$) }\n",
    "a.ts": `// ast-grep-ignore\n${CATCH}\nfoo(1);\n`,
  });
  const run = report(tmp, dir);
  const [check] = run.properties.guardrails.suppressedFindings;
  expect(
    "a second scan that fails: the findings stay, no result claims to be unhidden, the reason is given",
    run.results.some((r) => r.ruleId === "no-foo") &&
      run.results.every((r) => r.suppressions === undefined) &&
      check?.status === "unavailable" &&
      check.reasons?.length === 1,
    run,
  );
}

function rustOnly(tmp: string): void {
  const dir = join(tmp, "rust");
  write(dir, {
    "Cargo.toml": '[package]\nname = "example"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/lib.rs": "// ast-grep-ignore: no-one -- why\npub fn one() -> i32 {\n    1\n}\n",
    "sgconfig.yml": "ruleDirs:\n  - rules\n",
    "rules/no-one.yml":
      "id: no-one\nlanguage: rust\nseverity: error\nmessage: no one\nrule: { kind: function_item }\n",
  });
  const run = report(tmp, dir);
  expect(
    "a Rust repo: its own rules are looked at, and the Rust tools",
    same(listed(run), ["no-one src/lib.rs:2 <- 1 (why)"]) &&
      same(
        run.properties.guardrails.suppressedFindings.map((c) => [c.tools[0], c.status]),
        [
          ["ast-grep", "measured"],
          ["clippy", "measured"],
          ["rustfmt", "measured"],
        ],
      ),
    run,
  );
}

function main(): number {
  const tmp = mkdtempSync(join(tmpdir(), "guardrails-sarif-hidden-"));
  try {
    mkdirSync(join(tmp, "tmpdir"));
    const dir = join(tmp, "app");
    write(dir, FILES);
    const git = spawnSync("git", ["init", "-q", dir]);
    if (git.status !== 0) throw new Error("git init failed");
    everyForm(tmp, dir);
    restUnchanged(tmp, dir);
    sameOrder(tmp);
    keepsFingerprints(tmp);
    outOfScope(tmp);
    rightComment(tmp);
    notLookedFor(tmp);
    rustOnly(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return failed === 0 ? 0 : 1;
}

process.exitCode = main();
