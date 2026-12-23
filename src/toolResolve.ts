import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { miseToml } from "./packagePaths.js";
import { startCommand } from "./versionCommand.js";

export interface ResolvedTool {
  /** argv prefix to run the tool, e.g. ["ast-grep"] or ["mise", "x", "ast-grep@0.45.2", "--", "ast-grep"]. */
  argv: string[];
  via: "path" | "mise";
  version: string;
}

export class ToolMissingError extends Error {
  constructor(tool: string, hint: string) {
    super(`${tool} not found on PATH and mise is unavailable. Install it: ${hint}`);
    this.name = "ToolMissingError";
  }
}

/** Version pins live in mise.toml only — one source of truth for CLI, CI, and hosts. */
export function pinnedVersion(tool: string): string | undefined {
  const text = readFileSync(miseToml, "utf8");
  const m = text.match(new RegExp(`^${tool.replace(/[-]/g, "\\-")}\\s*=\\s*"([^"]+)"`, "m"));
  return m?.[1];
}

function probe(argv: string[]): string | undefined {
  const [cmd, ...args] = argv;
  if (cmd === undefined) return undefined;
  const res = spawnSync(cmd, [...args, "--version"], { encoding: "utf8" });
  if (res.status !== 0 || res.error) return undefined;
  return firstLine(res.stdout);
}

function firstLine(stdout: string): string | undefined {
  return stdout.trim().split("\n")[0];
}

/**
 * PATH first, `mise x <tool>@<pin>` as the fallback, one-line install hint as
 * the failure — the opt-hook.sh philosophy: never hard-require a specific
 * install route, never silently continue without the tool either.
 */
export function resolveTool(tool: string): ResolvedTool {
  const cached = resolved.get(tool);
  if (cached !== undefined) return cached;
  const found = resolveUncached(tool);
  resolved.set(tool, found);
  return found;
}

/** Tools this process already resolved; probing happens once per tool per run. */
const resolved = new Map<string, ResolvedTool>();

/**
 * The version of a tool this run already resolved, without probing: a run
 * record names the ast-grep that produced its findings, and never spawns (or
 * makes mise download) a tool the run did not use.
 */
export function resolvedVersion(tool: string): string | undefined {
  return resolved.get(tool)?.version;
}

/** The ways to run a tool, in the order they are tried. */
function routes(tool: string): Pick<ResolvedTool, "argv" | "via">[] {
  const pin = pinnedVersion(tool);
  const spec = pin === undefined ? tool : `${tool}@${pin}`;
  return [
    { argv: [tool], via: "path" },
    { argv: ["mise", "x", spec, "--", tool], via: "mise" },
  ];
}

function resolveUncached(tool: string): ResolvedTool {
  for (const route of routes(tool)) {
    const version = probe(route.argv);
    if (version !== undefined) return { ...route, version };
  }
  throw new ToolMissingError(tool, `mise use -g ${tool}@${pinnedVersion(tool) ?? "latest"}`);
}

export function tryResolveTool(tool: string): ResolvedTool | undefined {
  try {
    return resolveTool(tool);
  } catch {
    return undefined;
  }
}

/** `tryResolveTool` without blocking. The first question is asked before this returns. */
export async function tryResolveToolAsync(tool: string): Promise<ResolvedTool | undefined> {
  for (const route of routes(tool)) {
    const [cmd = tool, ...args] = route.argv;
    const res = await startCommand(cmd, [...args, "--version"]).answer();
    const found = res.status === 0 && res.error === undefined;
    const version = found ? firstLine(res.stdout) : undefined;
    if (version !== undefined) return { ...route, version };
  }
  return undefined;
}
