import "./testIsolation.js";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { packageRoot, toolchainConfig } from "./packagePaths.js";
import { scanToolchain } from "./toolchain.js";

// The package manager half of [toolchain]: npm and yarn instead of pnpm, and a
// pnpm below the lowest major. Versions here come from configs/toolchain.json,
// so a new minimum needs no change in this test.

const CLI = join(packageRoot, "dist", "cli.js");
const MIN = z
  .object({ packageManager: z.object({ minMajor: z.number() }) })
  .parse(JSON.parse(readFileSync(toolchainConfig, "utf8"))).packageManager.minMajor;
const OLD = `${MIN - 1}.4.0`;
const NEW = `${MIN}.0.0`;

let failed = 0;

function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    console.log(`  ok  ${name}`);
    return;
  }
  failed += 1;
  console.error(`FAIL ${name}${detail === "" ? "" : `\n  ${detail}`}`);
}

type Tree = Record<string, string>;

function inFixture<T>(tree: Tree, use: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "guardrails-package-manager-"));
  try {
    for (const [path, content] of Object.entries(tree)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    return use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `<tool> <where>` of every package-manager finding. */
function found(tree: Tree): string[] {
  return inFixture(tree, (dir) =>
    scanToolchain(dir)
      .findings.filter((f) => f.kind === "package-manager")
      .map((f) => `${f.tool} ${f.where}`),
  );
}

const pkg = (more: object): Tree => ({ "package.json": JSON.stringify({ name: "app", ...more }) });
const workflow = (...run: string[]): Tree => ({
  ".github/workflows/ci.yml": ["jobs:", "  t:", "    steps:", ...run].join("\n"),
});

interface Case {
  name: string;
  tree: Tree;
  /** What is found; the first word is also the tool an `allow` entry names. */
  finds: string;
  clean: Tree;
}

const CASES: Case[] = [
  {
    name: "package-lock.json",
    tree: { ...pkg({}), "package-lock.json": "{}" },
    finds: "npm package-lock.json",
    clean: { ...pkg({}), "pnpm-lock.yaml": "" },
  },
  {
    name: "yarn.lock in a workspace package",
    tree: { ...pkg({}), "apps/web/yarn.lock": "" },
    finds: "yarn apps/web/yarn.lock",
    clean: { ...pkg({}), "node_modules/dep/yarn.lock": "" },
  },
  {
    name: "packageManager npm",
    tree: pkg({ packageManager: "npm@11.2.0" }),
    finds: "npm package.json#packageManager",
    clean: pkg({}),
  },
  {
    name: "packageManager yarn with a hash",
    tree: pkg({ packageManager: "yarn@4.5.0+sha512.abc" }),
    finds: "yarn package.json#packageManager",
    clean: pkg({ packageManager: `pnpm@${NEW}+sha512.abc` }),
  },
  {
    name: "packageManager with an old pnpm",
    tree: pkg({ packageManager: `pnpm@${OLD}+sha512.abc` }),
    finds: "pnpm package.json#packageManager",
    clean: pkg({ packageManager: `pnpm@${NEW}` }),
  },
  {
    name: "scripts calling npm",
    tree: pkg({ scripts: { all: "CI=1 npm run a", dev: 'concurrently "npm run b" "vite"' } }),
    finds: "npm package.json#scripts (all, dev)",
    clean: pkg({
      scripts: {
        all: "pnpm run a && npm-run-all b",
        out: "npm publish --access public",
        who: "npm whoami && npm view app version",
        cli: "npm install -g npm@11",
        say: 'echo "npm install app"',
      },
    }),
  },
  {
    name: "scripts calling yarn",
    tree: pkg({ scripts: { all: "cd web && yarn build" } }),
    finds: "yarn package.json#scripts (all)",
    clean: pkg({ scripts: { all: "cd web && pnpm build", check: "node yarn.js" } }),
  },
  {
    name: "workflow calling npm",
    tree: {
      ...pkg({}),
      ...workflow("      - run: |", "          # npm run a", "          npm ci"),
    },
    finds: "npm .github/workflows/ci.yml:6",
    clean: {
      ...pkg({}),
      ...workflow("      - run: npm install -g npm@11", "      - run: pnpm ci"),
    },
  },
  {
    name: "mise.toml with an old pnpm",
    tree: { ...pkg({}), "mise.toml": `[tools]\npnpm = "${OLD}"\n` },
    finds: "pnpm mise.toml",
    clean: { ...pkg({}), "mise.toml": `[tools]\npnpm = "${NEW}"\n` },
  },
  {
    name: ".mise.toml with an old pnpm as a table",
    tree: { ...pkg({}), ".mise.toml": `[tools]\n"npm:pnpm" = { version = "${MIN - 1}" }\n` },
    finds: "pnpm .mise.toml",
    clean: { ...pkg({}), ".mise.toml": `[tools]\npnpm = "latest"\nnode = "${MIN - 1}"\n` },
  },
  {
    name: "mise.toml with a list of versions",
    tree: { ...pkg({}), "mise.toml": `[tools]\npnpm = ["${MIN}", "${MIN - 1}"]\n` },
    finds: "pnpm mise.toml",
    clean: { ...pkg({}), "mise.toml": `[tools]\npnpm = ["${MIN}"]\n` },
  },
  {
    name: ".tool-versions with an old pnpm",
    tree: { ...pkg({}), ".tool-versions": `node 25.9.0\npnpm ${OLD} # old\n` },
    finds: "pnpm .tool-versions",
    clean: { ...pkg({}), ".tool-versions": `pnpm ${NEW}\n` },
  },
];

const allow = (tool: string, reason: string): Tree => ({
  ".agentvibes/project.toml": `[[toolchain.allow]]\ntool = "${tool}"\nreason = "${reason}"\n`,
});

function findingAllowedClean(): void {
  for (const c of CASES) {
    const tool = c.finds.split(" ")[0] ?? "";
    const plain = found(c.tree);
    check(`${c.name}: found`, plain.join() === c.finds, plain.join());
    const allowed = found({ ...c.tree, ...allow(tool, "the host builds with it") });
    check(`${c.name}: allowed with a reason`, allowed.length === 0, allowed.join());
    const noReason = found({ ...c.tree, ...allow(tool, "<why>") });
    check(`${c.name}: a placeholder reason allows nothing`, noReason.length === 1, noReason.join());
    const clean = found(c.clean);
    check(`${c.name}: clean`, clean.length === 0, clean.join());
  }
}

function allowIsPerTool(): void {
  const tree = { ...pkg({ packageManager: `pnpm@${OLD}` }), "package-lock.json": "{}" };
  const left = found({ ...tree, ...allow("npm", "the host builds with it") });
  check("allowing npm keeps the old pnpm", left.join() === "pnpm package.json#packageManager");
}

function onlyTrackedLockfiles(): void {
  const files = inFixture({ ...pkg({}), "package-lock.json": "{}" }, (dir) => {
    const git = (...args: string[]): void => {
      const res = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
      if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
    };
    git("init", "-q");
    git("add", "package.json");
    return scanToolchain(dir).findings.map((f) => f.file);
  });
  check("a lockfile git does not track is not found", !files.includes("package-lock.json"));
}

function doctorKeepsGoing(): void {
  const run = (toml: string): { status: number | null; stdout: string } =>
    inFixture(
      {
        ...pkg({}),
        "yarn.lock": "",
        "mise.toml": "[tools\n",
        ...{ ".agentvibes/project.toml": toml },
      },
      (cwd) => spawnSync("node", [CLI, "doctor", "--json"], { cwd, encoding: "utf8" }),
    );
  const Doctor = z.object({
    toolchain: z.object({
      severity: z.string(),
      findings: z.array(z.object({ tool: z.string() })),
    }),
  });
  const warned = run("");
  const { toolchain } = Doctor.parse(JSON.parse(warned.stdout));
  check(
    "doctor warns by default, and an unreadable mise.toml does not stop it",
    warned.status === 0 &&
      toolchain.severity === "warning" &&
      toolchain.findings[0]?.tool === "yarn",
    `exit=${warned.status} ${warned.stdout}`,
  );
  check(
    'severity = "error" makes doctor exit 1',
    run('[toolchain]\nseverity = "error"\n').status === 1,
  );
}

function main(): number {
  findingAllowedClean();
  allowIsPerTool();
  onlyTrackedLockfiles();
  doctorKeepsGoing();
  if (failed > 0) {
    console.error(`\n${failed} package manager check(s) failed`);
    return 1;
  }
  console.log("\npackage manager passed");
  return 0;
}

process.exitCode = main();
