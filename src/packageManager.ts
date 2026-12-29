import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import { repoFiles, workflowCommands } from "./repoFiles.js";
import type { ToolchainFinding } from "./toolchain.js";

// Which package manager a repository uses, and whether its pnpm is new enough.
// The managers and the lowest pnpm major are data: configs/toolchain.json.

export const PackageManagerRuleSchema = z
  .object({
    /** The package manager a repository should use; also the `allow` id of an old version. */
    name: z.string(),
    /** The lowest major version that `packageManager` and mise may pin. */
    minMajor: z.number().int().positive(),
    why: z.string(),
    others: z.array(
      z
        .object({
          id: z.string(),
          lockfiles: z.array(z.string()),
          /** Subcommands that count in a script. Left out: every call counts. */
          subcommands: z.array(z.string()).optional(),
        })
        .strict(),
    ),
  })
  .strict();

type PackageManagerRule = z.infer<typeof PackageManagerRuleSchema>;
type OtherManager = PackageManagerRule["others"][number];

export interface PackageManagerInput {
  file: string;
  packageManager: string | undefined;
  scripts: Record<string, string>;
}

/** `12`, `v12.1`, `^12.0.0`, `prefix:12`; undefined for `latest`, a path or a git ref. */
function pinnedMajor(version: string): number | undefined {
  const major = version.trim().match(/^(?:prefix:|[v~^>=\s])*(\d+)/)?.[1];
  return major === undefined ? undefined : Number(major);
}

/** Commands whose quoted arguments are text, not commands to run. */
const TAKES_TEXT = /^(?:echo|printf|grep|rg|sed|awk|git|test|\[+)\s/;
/** A command name at the start of a command, after `NAME=value` and shell words, or inside quotes. */
const CALL =
  /(?:^|["'`(])\s*(?:(?:if|then|do|else|!|sudo|time|exec|cross-env|[A-Za-z_]\w*=\S*)\s+)*([\w-]+)(?=[\s"'`)]|$)([^"'`)]*)/g;
const VALUE_FLAG = new Set(["--prefix", "-C", "--workspace", "-w", "--loglevel"]);
const GLOBAL_FLAG = new Set(["-g", "--global", "--location=global"]);

function subcommand(args: string[]): string | undefined {
  return args.find((a, i) => !a.startsWith("-") && !VALUE_FLAG.has(args[i - 1] ?? ""));
}

/** Whether a command line calls `other` where the wanted package manager is meant. */
function calls(text: string, other: OtherManager): boolean {
  return text
    .split(/&&|\|\||[;|&\n]/)
    .map((s) => s.trim())
    .filter((s) => !TAKES_TEXT.test(s))
    .flatMap((s) => [...s.matchAll(CALL)])
    .some(([, name, rest]) => {
      if (name !== other.id) return false;
      if (other.subcommands === undefined) return true;
      const args = (rest ?? "").split(/\s+/).filter((a) => a !== "");
      if (args.some((a) => GLOBAL_FLAG.has(a))) return false;
      return other.subcommands.includes(subcommand(args) ?? "");
    });
}

const MISE_FILE =
  /(?:^|\/)(?:\.?mise(?:\.[\w-]+)*\.toml|\.?mise\/config(?:\.[\w-]+)*\.toml|\.config\/mise\/conf\.d\/[^/]+\.toml|\.tool-versions)$/;

const MiseVersion = z.union([z.string(), z.looseObject({ version: z.string() })]);
const MiseConfig = z.looseObject({ tools: z.record(z.string(), z.unknown()).optional() });

/** The versions of tool `name` that a mise file pins, under any backend (`npm:pnpm`, `aqua:pnpm/pnpm`). */
function misePins(path: string, name: string): string[] {
  const text = readFileSync(path, "utf8");
  if (basename(path) === ".tool-versions") {
    return text
      .split("\n")
      .map((l) => l.replace(/#.*/, "").trim().split(/\s+/))
      .filter(([tool]) => tool === name)
      .flatMap(([, ...versions]) => versions);
  }
  const { tools = {} } = MiseConfig.parse(parseToml(text));
  return Object.entries(tools)
    .filter(([key]) => key.replace(/^[\w-]+:/, "").replace(`${name}/`, "") === name)
    .flatMap(([, value]) => (Array.isArray(value) ? value : [value]))
    .flatMap((value) => {
      const pin = MiseVersion.safeParse(value);
      if (!pin.success) return [];
      return [typeof pin.data === "string" ? pin.data : pin.data.version];
    });
}

function readMisePins(root: string, file: string, name: string): string[] {
  try {
    return misePins(join(root, file), name);
  } catch (err) {
    // mise itself refuses such a file; the scan says so and goes on.
    console.warn(
      `guardrails: ignoring unreadable ${file}: ${(err as Error).message.split("\n")[0]}`,
    );
    return [];
  }
}

export function scanPackageManager(
  root: string,
  rule: PackageManagerRule,
  packages: readonly PackageManagerInput[],
): ToolchainFinding[] {
  const wanted = `${rule.name} ${rule.minMajor} or later`;
  const finding = (
    tool: string,
    file: string,
    at: string,
    problem: string,
    line?: number,
  ): ToolchainFinding => ({
    kind: "package-manager",
    tool,
    aliases: [],
    file,
    ...(line === undefined ? {} : { line }),
    where: `${file}${at}`,
    replacement: wanted,
    detail: `${problem} — use ${wanted} (${rule.why})`,
  });
  const tooOld = (version: string): boolean => {
    const major = pinnedMajor(version);
    return major !== undefined && major < rule.minMajor;
  };

  const lockfiles = rule.others.flatMap((other) =>
    repoFiles(root, (p) => other.lockfiles.includes(basename(p))).map((file) =>
      finding(other.id, file, "", `lockfile of ${other.id}`),
    ),
  );

  const manifests = packages.flatMap(({ file, packageManager, scripts }) => {
    const out: ToolchainFinding[] = [];
    const [, name, version = ""] = packageManager?.match(/^([^@]+)@([^+]*)/) ?? [];
    const at = "#packageManager";
    if (rule.others.some((o) => o.id === name)) {
      out.push(finding(name ?? "", file, at, `packageManager is ${name}@${version}`));
    } else if (name === rule.name && tooOld(version)) {
      out.push(finding(rule.name, file, at, `packageManager is ${name}@${version}`));
    }
    for (const other of rule.others) {
      const names = Object.keys(scripts).filter((s) => calls(scripts[s] ?? "", other));
      if (names.length === 0) continue;
      out.push(
        finding(other.id, file, `#scripts (${names.join(", ")})`, `scripts call ${other.id}`),
      );
    }
    return out;
  });

  const mise = repoFiles(root, (p) => MISE_FILE.test(p)).flatMap((file) =>
    readMisePins(root, file, rule.name)
      .filter(tooOld)
      .map((v) => finding(rule.name, file, "", `mise pins ${rule.name} ${v}`)),
  );

  const workflows = workflowCommands(root).flatMap((cmd) =>
    rule.others
      .filter((other) => calls(cmd.text, other))
      .map((other) =>
        finding(other.id, cmd.file, `:${cmd.line}`, `workflow calls ${other.id}`, cmd.line),
      ),
  );

  return [...lockfiles, ...manifests, ...mise, ...workflows];
}
