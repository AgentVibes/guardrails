import "./testIsolation.js";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { packageRoot } from "./packagePaths.js";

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

function makeFixture(tree: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "guardrails-typescript-"));
  for (const [relPath, content] of Object.entries(tree)) {
    const full = join(dir, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

function manifest(devDependencies: Record<string, string>): string {
  return JSON.stringify({ name: "example-app", devDependencies });
}

function installed(name: string, version: string): Record<string, string> {
  return { [`node_modules/${name}/package.json`]: JSON.stringify({ name, version }) };
}

const SPLIT = {
  typescript: "npm:@typescript/typescript6@^6.0.2",
  "@typescript/native": "npm:typescript@^7.0.2",
};

function doctor(dir: string, json: boolean): { status: number | null; out: string } {
  const res = spawnSync(process.execPath, [CLI, "doctor", ...(json ? ["--json"] : [])], {
    cwd: dir,
    encoding: "utf8",
  });
  return { status: res.status, out: `${res.stdout}${res.stderr}` };
}

interface Case {
  name: string;
  tree: Record<string, string>;
  error: boolean;
}

const CASES: readonly Case[] = [
  {
    name: "typescript 7.1.2 + dependency-cruiser 18.7.0 (declared)",
    tree: { "package.json": manifest({ typescript: "^7.1.2", "dependency-cruiser": "^18.7.0" }) },
    error: true,
  },
  {
    name: "installed versions win over the declared ranges",
    tree: {
      "package.json": manifest({ typescript: "^7.1.2", "dependency-cruiser": "^18.6.0" }),
      ...installed("typescript", "7.1.2"),
      ...installed("dependency-cruiser", "18.8.0"),
    },
    error: false,
  },
  {
    name: "typescript in the root, dependency-cruiser in a workspace package",
    tree: {
      "package.json": manifest({ typescript: "^7.1.2" }),
      "packages/a/package.json": manifest({ "dependency-cruiser": "18.6.0" }),
    },
    error: true,
  },
  {
    name: "typescript 7.1.2 + dependency-cruiser 18.8.0",
    tree: { "package.json": manifest({ typescript: "^7.1.2", "dependency-cruiser": "^18.8.0" }) },
    error: false,
  },
  {
    name: "the split + dependency-cruiser 18.6.0",
    tree: { "package.json": manifest({ ...SPLIT, "dependency-cruiser": "^18.6.0" }) },
    error: false,
  },
  {
    name: "typescript 6 + dependency-cruiser 18.6.0",
    tree: { "package.json": manifest({ typescript: "~6.0.0", "dependency-cruiser": "^18.6.0" }) },
    error: false,
  },
];

for (const c of CASES) {
  const dir = makeFixture(c.tree);
  try {
    const { out, status } = doctor(dir, true);
    const report = JSON.parse(out) as { silentDepcruise: { findings: unknown[] } };
    check(
      `${c.name}: ${c.error ? "error" : "no error"}`,
      report.silentDepcruise.findings.length === (c.error ? 1 : 0),
      out,
    );
    const text = doctor(dir, false);
    check(
      `${c.name}: text output`,
      /^ERROR .*dependency-cruiser/m.test(text.out) === c.error &&
        (!c.error || (status === 1 && text.status === 1)),
      `exit ${text.status}\n${text.out}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const splitRepo = makeFixture({ "package.json": manifest(SPLIT), "tsconfig.json": "{}" });
try {
  const { out } = doctor(splitRepo, false);
  for (const needle of [
    "once this repo's tools support 7.1",
    "tsdown 0.23.2",
    "next 16.3.0",
    "expo 56",
    "dependency-cruiser 18.8.0",
    "none for typescript-eslint and openapi-typescript",
  ]) {
    check(`split note says "${needle}"`, out.includes(needle), out);
  }
} finally {
  rmSync(splitRepo, { recursive: true, force: true });
}

if (failed > 0) {
  console.error(`\n${failed} typescript check(s) failed`);
  process.exit(1);
}
console.log("\nTypeScript checks passed");
