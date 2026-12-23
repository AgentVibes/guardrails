import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import type { Finding, Region, Severity } from "./findings.js";
import { resolveTool } from "./toolResolve.js";

interface AstGrepMatch {
  ruleId: string;
  severity: Severity;
  file: string;
  message: string;
  /** 0-based lines and columns; columns count Unicode code points, the end is exclusive. */
  range: { start: { line: number; column: number }; end: { line: number; column: number } };
  metaVariables?: { single?: Record<string, { text?: string }> };
}

/** ast-grep could not load a config, so nothing was scanned with it. */
export class AstGrepConfigError extends Error {}

export interface AstGrepRow {
  ruleId: string;
  file: string;
  /** 1-based */
  startLine: number;
  /** inclusive line span of the matched node */
  spanLines: number;
  region: Region;
  severity: Severity;
  message: string;
  metaText: (name: string) => string | undefined;
}

function runScan(
  configPath: string,
  targets: string[],
  args: string[],
  cwd: string,
): SpawnSyncReturns<string> {
  const [cmd, ...prefix] = resolveTool("ast-grep").argv;
  if (cmd === undefined) throw new Error("empty ast-grep argv");
  const res = spawnSync(
    cmd,
    // `--` ends option parsing, so a target can never be read as a flag.
    [...prefix, "scan", "-c", configPath, ...args, "--", ...targets],
    { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  if (res.error) throw res.error;
  return res;
}

/**
 * The files a scan with this config looks at, spelled as its findings spell
 * them. Only ast-grep knows: ignore files, hidden directories, languages and
 * the rules' own globs all have a say.
 */
export function scannedFiles(configPath: string, targets: string[]): string[] {
  const args = ["--inspect", "entity", "--json=stream"];
  const { stderr } = runScan(configPath, targets, args, process.cwd());
  const listed = stderr.matchAll(/^sg: entity\|file\|(.+): language=/gm);
  // An HTML file has one line for each language inside it.
  const files = [...new Set([...listed].map((m) => m[1] ?? ""))];
  const count = /^sg: summary\|file: scannedFileCount=(\d+)/m.exec(stderr)?.[1];
  // This output is meant for people; the count shows whether we still read it right.
  if (count === undefined || Number(count) !== files.length)
    throw new Error("ast-grep did not list the files it scanned in the expected form");
  return files;
}

/** By file, then place. ast-grep's own order differs from run to run: it reads files in parallel. */
function inOrder(a: AstGrepMatch, b: AstGrepMatch): number {
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  const [x, y] = [a.range, b.range];
  const by =
    x.start.line - y.start.line ||
    x.start.column - y.start.column ||
    x.end.line - y.end.line ||
    x.end.column - y.end.column;
  if (by !== 0 || a.ruleId === b.ruleId) return by;
  return a.ruleId < b.ruleId ? -1 : 1;
}

/** Run `ast-grep scan -c <config> --json` and return structured matches. */
export function scan(
  configPath: string,
  targets: string[],
  extraArgs: string[] = [],
  cwd: string = process.cwd(),
): AstGrepRow[] {
  const res = runScan(configPath, targets, [...extraArgs, "--json"], cwd);
  const out = res.stdout.trim();
  // Exit 0 = clean scan, 1 = the scan ran and found error-tier matches (stdout
  // carries them either way). Everything else means ast-grep never scanned:
  // 6 is an unreadable ruleDir, 8 an unparsable config. Returning [] there
  // would report "no findings" for a rule set that never loaded — the exact
  // silence this package exists to remove. Measured against ast-grep 0.45.2.
  const status = res.status ?? -1;
  if (out === "") {
    if (status === 0) return [];
    throw new AstGrepConfigError(
      `ast-grep exited ${status} and scanned nothing with config ${configPath}. ` +
        `Its output:\n${res.stderr.trim().slice(0, 2000)}`,
    );
  }
  let parsed: AstGrepMatch[];
  try {
    parsed = JSON.parse(out) as AstGrepMatch[];
  } catch {
    throw new Error(
      `ast-grep produced unparsable JSON (exit ${res.status}). stdout starts:\n${out.slice(0, 500)}\nstderr:\n${res.stderr.slice(0, 2000)}`,
    );
  }
  return parsed.sort(inOrder).map((m) => ({
    ruleId: m.ruleId,
    file: m.file,
    startLine: m.range.start.line + 1,
    spanLines: m.range.end.line - m.range.start.line + 1,
    region: {
      startLine: m.range.start.line + 1,
      startColumn: m.range.start.column + 1,
      endLine: m.range.end.line + 1,
      endColumn: m.range.end.column + 1,
    },
    severity: m.severity,
    message: m.message,
    metaText: (name: string) => m.metaVariables?.single?.[name]?.text,
  }));
}

/** Reportable (error/warning) rule findings, dropping marker/hint tiers. */
export function scanFindings(
  configPath: string,
  targets: string[],
  extraArgs: string[] = [],
  cwd: string = process.cwd(),
): Finding[] {
  return scan(configPath, targets, extraArgs, cwd)
    .filter((r) => r.severity === "error" || r.severity === "warning")
    .map((r) => ({
      rule: r.ruleId,
      severity: r.severity,
      file: r.file,
      line: r.startLine,
      message: r.message,
      source: "ast-grep" as const,
      region: r.region,
    }));
}
