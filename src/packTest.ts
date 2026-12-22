import "./testIsolation.js";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ownTypeErrors } from "./pack/consumer.js";
import { packageOf } from "./pack/imports.js";
import { packageRoot } from "./packagePaths.js";

// `guardrails pack` on real packages: each fixture is packed, installed and
// imported. The broken one breaks every rule once, so a rule that stops firing
// fails here. Needs the npm registry: the empty project installs typescript.

const CLI = join(packageRoot, "dist", "cli.js");
const PRIVATE = '[npm]\nvisibility = "private"\nregistry = "https://npm.example.invalid/"\n';
// Assembled from halves, so this file holds no credential-shaped string.
const TOKENISH = ["ghp_", "a".repeat(36)].join("");
let failed = 0;

function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    console.log(`  ok  pack: ${name}`);
    return;
  }
  failed += 1;
  console.error(`FAIL pack: ${name}${detail === "" ? "" : `\n  ${detail}`}`);
}

const roots: string[] = [];
function fixture(toml: string, files: Record<string, string>, linters = true): string {
  const root = mkdtempSync(join(tmpdir(), "guardrails-pack-test-"));
  roots.push(root);
  const tree = {
    "package.json": '{"private":true}',
    "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
    ".agentvibes/project.toml": toml,
    ...files,
  };
  for (const [path, content] of Object.entries(tree)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  // As `pnpm install` links a sibling: pnpm 10 packs `workspace:` ranges only then.
  for (const [path, content] of Object.entries(files)) {
    if (!path.endsWith("package.json") || !content.includes("workspace:")) continue;
    const scope = join(root, dirname(path), "node_modules", "@fixture");
    mkdirSync(scope, { recursive: true });
    symlinkSync(join(root, "packages", "base"), join(scope, "base"));
  }
  if (linters) symlinkSync(join(packageRoot, "node_modules"), join(root, "node_modules"));
  return root;
}

const manifest = (name: string, more: object = {}): string =>
  JSON.stringify({
    name,
    version: "1.0.0",
    type: "module",
    license: "MIT",
    sideEffects: false,
    exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } },
    files: ["dist"],
    publishConfig: { registry: "https://npm.example.invalid/" },
    ...more,
  });

interface Result {
  code: number;
  out: string;
}
function pack(cwd: string, ...args: string[]): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn("node", [CLI, "pack", ...args], { cwd });
    let out = "";
    child.stdout.on("data", (d) => {
      out += String(d);
    });
    child.stderr.on("data", (d) => {
      out += String(d);
    });
    child.on("close", (code) => resolve({ code: code ?? -1, out }));
  });
}

async function goodPackages(): Promise<void> {
  const root = fixture(PRIVATE, {
    "packages/base/package.json": manifest("@fixture/base"),
    "packages/base/dist/index.js": "export const one = 1;\n",
    "packages/base/dist/index.d.ts": "export declare const one: number;\n",
    // The sibling is on no registry: it must come from this repository's own tarball.
    "packages/top/package.json": manifest("@fixture/top", {
      dependencies: { "@fixture/base": "workspace:^" },
      exports: {
        ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
        "./types": { types: "./dist/types.d.ts", default: "./dist/types.js" },
      },
    }),
    "packages/top/dist/types.js": "export {};\n",
    "packages/top/dist/types.d.ts": "export type OnlyAType = string;\n",
    // Example code kept as text is not an import.
    "packages/top/dist/index.js":
      'export { one } from "@fixture/base";\nexport const example = `\nimport { Terminal } from "not-a-dependency";\n`;\n',
    "packages/top/dist/index.d.ts":
      'export { one } from "@fixture/base";\nexport declare const example: string;\n',
  });
  const res = await pack(root);
  check("two good packages pass", res.code === 0, res.out);
  check("both are named", /OK @fixture\/base@1\.0\.0[\s\S]*OK @fixture\/top@1\.0\.0/.test(res.out));
}

async function brokenPackage(): Promise<void> {
  const root = fixture(PRIVATE, {
    "packages/base/package.json": manifest("@fixture/base"),
    "packages/base/dist/index.js": "export const one = 1;\n",
    "packages/base/dist/index.d.ts": "export declare const one: number;\n",
    "packages/broken/package.json": manifest("@fixture/broken", {
      exports: {
        ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
        "./gone": "./dist/gone.js",
      },
      dependencies: { "@fixture/base": "workspace:*", mobx: "^6.13.0", clsx: "^2.1.1" },
      publishConfig: { registry: "https://other.example.invalid/" },
    }),
    "packages/broken/dist/index.js":
      'import "mobx";\nimport { one } from "@fixture/base";\nimport { z } from "zod";\nexport const two = [one, z];\n',
    "packages/broken/dist/index.d.ts": "export declare const two: Missing;\n",
    "packages/broken/dist/index.test.js": 'import "vitest";\n',
  });
  const res = await pack(root, "broken", "--json");
  check("a broken package exits 1", res.code === 1, res.out);
  for (const rule of [
    "pack-undeclared-dependency",
    "pack-unused-dependency",
    "pack-missing-file",
    "pack-ships-tests",
    "pack-exact-range",
    "pack-singleton-dependency",
    "pack-registry",
    "pack-publint",
    "pack-attw",
    "pack-import",
    "pack-types",
  ]) {
    check(`the broken package reports ${rule}`, res.out.includes(`"${rule}"`), res.out);
  }
  check("a shipped test's own import is not reported", !res.out.includes("vitest is imported"));
}

async function otherRuntimeAndLeak(): Promise<void> {
  const root = fixture(
    '[npm]\nvisibility = "public"\n[npm.packages."@fixture/web"]\nruntime = "browser"\n',
    {
      "packages/web/package.json": manifest("@fixture/web", { publishConfig: {} }),
      "packages/web/dist/index.js": `export const el = document.body;\nexport const t = "${TOKENISH}";\n`,
      "packages/web/dist/index.d.ts":
        "export declare const el: HTMLElement;\nexport declare const t: string;\n",
    },
  );
  const res = await pack(root);
  check("a token inside dist of a public package fails", res.code === 1, res.out);
  check(
    "the leak names the file",
    /error\[leak:[^\]]+\].*dist\/index\.js:2/.test(res.out),
    res.out,
  );
  check("a browser package is not imported, and says so", /not run: .*browser/.test(res.out));
  check("a browser package gives no import error", !res.out.includes("pack-import"), res.out);
}

async function cannotRun(): Promise<void> {
  const files = {
    "packages/a/package.json": manifest("@fixture/a"),
    "packages/a/dist/index.js": "export const a = 1;\n",
    "packages/a/dist/index.d.ts": "export declare const a: number;\n",
  };
  const [noTable, badTable, noLinters, unknown] = await Promise.all([
    pack(fixture("", files)),
    pack(fixture('[npm]\nvisibility = "secret"\n', files)),
    pack(fixture(PRIVATE, files, false)),
    pack(fixture(PRIVATE, files), "nope"),
  ]);
  check("no [npm] table exits 2", noTable.code === 2 && noTable.out.includes("[npm]"), noTable.out);
  check("a wrong visibility exits 2", badTable.code === 2, badTable.out);
  check("missing publint exits 2, not 0", noLinters.code === 2, noLinters.out);
  check("an unknown name exits 2", unknown.code === 2 && unknown.out.includes("@fixture/a"));
}

async function allowed(): Promise<void> {
  const root = fixture(
    `${PRIVATE}[npm.packages."@fixture/meta".allow]\npack-exact-range = "one matching set"\n`,
    {
      "packages/base/package.json": manifest("@fixture/base"),
      "packages/base/dist/index.js": "export const one = 1;\n",
      "packages/base/dist/index.d.ts": "export declare const one: number;\n",
      "packages/meta/package.json": manifest("@fixture/meta", {
        dependencies: { "@fixture/base": "workspace:*" },
      }),
      "packages/meta/dist/index.js": 'export * from "@fixture/base";\n',
      "packages/meta/dist/index.d.ts": 'export * from "@fixture/base";\n',
    },
  );
  const res = await pack(root, "@fixture/meta");
  check("an allowed rule passes and prints its reason", res.code === 0, res.out);
  check("the reason is shown", /allowed\[pack-exact-range\].*one matching set/.test(res.out));
}

/** The package.json rules of verify-diff: new lines only, and only with an [npm] table. */
function diffRules(): void {
  const lines = (deps: string): string =>
    `{\n  "name": "@fixture/a",\n  "publishConfig": { "registry": "https://npm.example.invalid/" },\n  "dependencies": {\n${deps}\n  }\n}\n`;
  const verifyDiff = (toml: string): Result => {
    const root = fixture(toml, {
      "packages/a/package.json": lines('    "react": "^19.0.0"'),
      "packages/b/package.json": '{"name":"@fixture/b"}',
      "tsconfig.json": "{}",
    });
    const git = (...args: string[]): void => {
      const id = ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null"];
      const r = spawnSync("git", ["-C", root, ...id, ...args], { encoding: "utf8" });
      if (r.status !== 0) throw new Error(r.stderr);
    };
    git("init", "-q");
    git("add", "packages", "package.json", "pnpm-workspace.yaml", "tsconfig.json", ".agentvibes");
    git("commit", "-qm", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const more = ['    "mobx": "^6.0.0"', '    "@fixture/b": "1.0.0"', '    "react": "^19.0.0"'];
    writeFileSync(join(root, "packages/a/package.json"), lines(more.join(",\n")));
    const r = spawnSync("node", [CLI, "verify-diff"], { cwd: root, encoding: "utf8" });
    return { code: r.status ?? -1, out: r.stdout + r.stderr };
  };
  const on = verifyDiff(PRIVATE);
  check("verify-diff exits 1 on new package.json lines", on.code === 1, on.out);
  check("it names the line of each", /json:5/.test(on.out) && /json:6/.test(on.out), on.out);
  check(
    "mobx and the exact sibling are reported",
    /mobx must/.test(on.out) && /pinned/.test(on.out),
  );
  check("an old line is not reported", !on.out.includes("react must"), on.out);
  const off = verifyDiff("");
  check("without [npm] nothing changes", off.code === 0, off.out);
}

function units(): void {
  const names = ["./a", "#x", "node:fs", "fs/promises", "@s/p/deep", "p/deep", "https://x.y/z"];
  const got = names.map((n) => packageOf(n) ?? "-").join(" ");
  check("import → package name", got === "- - - - @s/p p -", got);
  const out = [
    "index.ts(1,1): error TS1: x",
    "node_modules/@s/p/dist/a.d.ts(1,1): error TS2: x",
    "node_modules/.pnpm/@s+p@1/node_modules/@s/p/a.d.ts(1,1): error TS3: x",
    "node_modules/.pnpm/o@1/node_modules/o/a.d.ts(1,1): error TS4: x",
  ].join("\n");
  const own = ownTypeErrors(out, "@s/p").length;
  check("another package's type errors are not this one's", own === 3, String(own));
}

try {
  units();
  diffRules();
  await Promise.all([
    goodPackages(),
    brokenPackage(),
    otherRuntimeAndLeak(),
    cannotRun(),
    allowed(),
  ]);
} finally {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
}
process.exit(failed === 0 ? 0 : 1);
