import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { match } from "ts-pattern";
import { TaskConfigError } from "./tasks/config.js";
import { resolveTask } from "./tasks/registry.js";

// Does anything in a repo run Biome's checks? `doctor` accepted a repo whose
// `lint` was `guardrails verify-diff`: guardrails ran, Biome never did, and
// hundreds of Biome errors piled up unseen. The wiring check `biome-runs`
// (wiring.ts) and the `lint` bypass finding (toolchain.ts) share this reading.
//
// Biome runs when a command line calls `biome check|lint|ci` (also
// `pnpm exec biome …`, `npx @biomejs/biome@2 check …`, flags before the
// subcommand), or `guardrails lint` where that task picks Biome. A line that
// rewrites files (`--write`, `--fix`, `--apply`) is a formatter run, not a
// check, and does not count; neither does `biome format`.

/** `biome check`, `biome@2.5.10 --colors=off lint`, `@biomejs/biome ci`. */
const BIOME_CHECK =
  /(?:^|[\s/"'])biome(?:@[\w.^~-]+)?\s+(?:--?[\w-]+(?:=\S+)?\s+)*(?:check|lint|ci)\b/;
const REWRITES = /\s--(?:write|fix|apply|apply-unsafe)\b/;
const GUARDRAILS_LINT = /\bguardrails\s+lint\b/;

/** A comment line in a shell file, a workflow or a script file: it runs nothing. */
const COMMENT = /^\s*(?:#|\/\/|\/?\*)/;

/** Splits a script or a shell file into the commands it runs, without comment lines. */
function commands(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => !COMMENT.test(line))
    .flatMap((line) => line.split(/&&|\|\||[;|]/))
    .map((c) => c.trim());
}

/** A command line that runs Biome's own checks. */
export function callsBiomeCheck(text: string): boolean {
  return commands(text).some((c) => BIOME_CHECK.test(c) && !REWRITES.test(c));
}

/**
 * Whether `guardrails lint`, run in `dir`, runs Biome: the task can pick
 * oxlint, or a `[tasks.lint]` command of the project's own.
 */
export function guardrailsLintRunsBiome(dir: string): boolean {
  try {
    return match(resolveTask("lint", dir))
      .with({ status: "provider" }, (t) => t.provider.id === "biome")
      .with({ status: "custom" }, (t) => callsBiomeCheck(t.command))
      .with({ status: "none" }, () => false)
      .exhaustive();
  } catch (err) {
    // An unreadable project.toml: `guardrails lint` would fail there, not run Biome.
    if (err instanceof TaskConfigError) return false;
    throw err;
  }
}

/** A command line that runs Biome, either directly or through `guardrails lint` in `dir`. */
export function runsBiome(text: string, dir: string): boolean {
  if (callsBiomeCheck(text)) return true;
  return commands(text).some((c) => GUARDRAILS_LINT.test(c)) && guardrailsLintRunsBiome(dir);
}

/** `pnpm x`, `pnpm -s run x`, `npm run x`, `yarn x`: a call to another package script. */
const SCRIPT_CALL = /\b(?:pnpm|npm|yarn|bun)\s+(?:-{1,2}[\w-]+\s+)*(?:run\s+)?([A-Za-z0-9:_-]+)/g;
/** A file a script runs: `scripts/lint/x.sh`, `./tools/check.mjs`. */
const FILE_CALL = /(?:^|\s)(\.?\.?\/?[\w./-]+\.(?:sh|mjs|cjs|js|ts))\b/g;

/**
 * The text a package script runs: its own body, the package scripts it calls
 * and the files it runs, one level deep. `dir` is the package's directory.
 */
export function scriptReach(dir: string, scripts: Record<string, string>, name: string): string {
  const body = scripts[name];
  if (body === undefined) return "";
  const parts = [body];
  for (const [, called] of body.matchAll(SCRIPT_CALL)) {
    const inner = called === undefined || called === name ? undefined : scripts[called];
    if (inner !== undefined) parts.push(inner);
  }
  for (const [, file] of body.matchAll(FILE_CALL)) {
    if (file === undefined) continue;
    const path = join(dir, file);
    if (existsSync(path)) parts.push(readFileSync(path, "utf8"));
  }
  return parts.join("\n");
}

/** The directory of a repo-relative package.json path. */
export function packageDir(root: string, relPath: string): string {
  return dirname(join(root, relPath));
}
