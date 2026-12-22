import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { z } from "zod";
import type { PackageConfig } from "./config.js";
import { type RunResult, run } from "./exec.js";
import { codeEntries, type Manifest, type Pkg } from "./manifest.js";
import type { PackFinding } from "./rules.js";

// An empty project outside the workspace, the way a stranger gets the package:
// nothing the repository happens to have installed can hide a missing dependency.

const WithVersion = z.looseObject({ version: z.string() });

/** The repository's own TypeScript, so the types are judged by the compiler it is written for. */
function typescriptRange(pkg: Pkg): string {
  try {
    const path = createRequire(join(pkg.dir, "package.json")).resolve("typescript/package.json");
    return WithVersion.parse(JSON.parse(readFileSync(path, "utf8"))).version;
  } catch {
    return "latest";
  }
}

export interface ConsumerInput {
  root: string;
  pkg: Pkg;
  /** The manifest inside the tarball: `workspace:` ranges are already real ones there. */
  packed: Manifest;
  own: PackageConfig;
  /** Tarballs of this repository's packages, so an unreleased sibling is what gets installed. */
  tarballs: ReadonlyMap<string, string>;
  dir: string;
}

function writeProject(c: ConsumerInput, entries: string[]): void {
  const { packed, pkg, tarballs } = c;
  const overrides = Object.fromEntries([...tarballs].map(([name, file]) => [name, `file:${file}`]));
  const peers = Object.entries(packed.peerDependencies);
  // An application that uses a typed framework has its @types; the package's own dev ones tell which.
  const peerTypes = Object.entries(pkg.manifest.devDependencies).filter(
    ([name, range]) => peers.some(([peer]) => name === `@types/${peer}`) && !range.includes(":"),
  );
  const packageManager = z
    .looseObject({ packageManager: z.string().optional() })
    .parse(JSON.parse(readFileSync(join(c.root, "package.json"), "utf8"))).packageManager;
  const project = {
    name: "consumer",
    private: true,
    type: "module",
    ...(packageManager?.startsWith("pnpm@") ? { packageManager } : {}),
    dependencies: {
      typescript: typescriptRange(pkg),
      ...Object.fromEntries(peers),
      ...Object.fromEntries(peerTypes),
      ...Object.fromEntries(
        Object.entries(overrides).filter(
          ([n]) => n === packed.name || n in packed.peerDependencies,
        ),
      ),
    },
    // pnpm 10 reads overrides here, pnpm 11 and later from pnpm-workspace.yaml.
    pnpm: { overrides },
  };
  mkdirSync(c.dir);
  writeFileSync(join(c.dir, "package.json"), JSON.stringify(project, null, 2));
  const yaml = Object.entries(overrides).map(([n, f]) => `  "${n}": ${JSON.stringify(f)}\n`);
  writeFileSync(
    join(c.dir, "pnpm-workspace.yaml"),
    `packages: []\nstrictDepBuilds: false\noverrides:\n${yaml.join("")}`,
  );
  const npmrc = join(c.root, ".npmrc");
  if (existsSync(npmrc)) copyFileSync(npmrc, join(c.dir, ".npmrc"));
  const names = entries.map((e) => JSON.stringify(packed.name + e.slice(1)));
  writeFileSync(
    join(c.dir, "index.ts"),
    names.map((n, i) => `import * as m${i} from ${n};\nvoid m${i};\n`).join(""),
  );
  writeFileSync(
    join(c.dir, "index.mjs"),
    // A types-only entry is an empty module, so only a package empty as a whole is wrong.
    `const all = await Promise.all([${names.map((n) => `import(${n})`).join(", ")}]);
if (all.every((m) => Object.keys(m).length === 0)) throw new Error("the package exports nothing");
`,
  );
  const node = c.own.runtime === "node";
  const compilerOptions = {
    module: node ? "NodeNext" : "ESNext",
    moduleResolution: node ? "NodeNext" : "Bundler",
    target: "ES2023",
    lib: ["ES2023", "DOM", "DOM.Iterable"],
    jsx: "react-jsx",
    strict: true,
    types: [],
    noEmit: true,
  };
  writeFileSync(
    join(c.dir, "tsconfig.json"),
    JSON.stringify({ compilerOptions, include: ["index.ts"] }),
  );
}

/** Errors in the consumer or in the package's own types; other packages' types are not its fault. */
export function ownTypeErrors(output: string, name: string): string[] {
  const own = new RegExp(
    `(?:^|/)node_modules/${name.replace(/[.+]/g, "\\$&")}/(?!.*node_modules/)`,
  );
  return output.split("\n").filter((line) => {
    if (!/error TS\d+/.test(line)) return false;
    return !line.includes("node_modules/") || own.test(line.split("(")[0] ?? "");
  });
}

const tail = (r: RunResult): string => r.output.trim().split("\n").slice(-15).join("\n    ");

export interface ConsumerResult {
  findings: PackFinding[];
  /** Checks that did not run, with the reason; never counted as passed. */
  notRun: string[];
}

export async function tryInConsumer(c: ConsumerInput): Promise<ConsumerResult> {
  const entries = codeEntries(c.packed);
  writeProject(c, entries);
  const install = await run("pnpm", ["install", "--no-frozen-lockfile"], c.dir);
  if (!install.ok) {
    return {
      findings: [
        {
          rule: "pack-install",
          message: `an empty project cannot install it\n    ${tail(install)}`,
        },
      ],
      notRun: ["import", "typecheck"],
    };
  }
  if (entries.length === 0)
    return { findings: [], notRun: ["import and typecheck: no code exports"] };
  const node = c.own.runtime === "node";
  const [imported, typed] = await Promise.all([
    node ? run("node", ["index.mjs"], c.dir) : undefined,
    run("pnpm", ["exec", "tsc", "-p", "."], c.dir),
  ]);
  const errors = typed.ok ? [] : ownTypeErrors(typed.output, c.packed.name);
  // A compiler that fails without naming any error did not judge the types.
  const broken = !typed.ok && !/error TS\d+/.test(typed.output);
  return {
    findings: [
      ...(imported?.ok === false
        ? [
            {
              rule: "pack-import",
              message: `an export does not load in Node\n    ${tail(imported)}`,
            },
          ]
        : []),
      ...(errors.length > 0 || broken
        ? [
            {
              rule: "pack-types",
              message: `types fail in an empty project\n    ${broken ? tail(typed) : errors.slice(0, 15).join("\n    ")}`,
            },
          ]
        : []),
    ],
    notRun: node ? [] : [`import: runtime is ${c.own.runtime}, plain Node cannot load it`],
  };
}
