import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { once } from "./runCache.js";

// The files `doctor`'s toolchain scan reads: what git tracks, or, outside a
// git repository, what is on disk.

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  "coverage",
  ".turbo",
  ".claude",
]);

/** Every file on disk under `root` that `wanted` accepts, repo-relative with `/`. */
export function walkFiles(root: string, wanted: (path: string) => boolean): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      const path = relative(root, full).split(sep).join("/");
      if (st.isFile() && wanted(path)) out.push(path);
      else if (st.isDirectory() && !SKIP_DIRS.has(entry)) visit(full);
    }
  };
  visit(root);
  return out.sort();
}

/** The files git tracks outside `node_modules`, or undefined when git cannot say. */
export function gitFiles(root: string): readonly string[] | undefined {
  return once(`git-files:${root}`, () => {
    const res = spawnSync("git", ["-C", root, "ls-files", "-z"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (res.error || res.status !== 0) return undefined;
    return res.stdout
      .split("\0")
      .filter((p) => p !== "" && !p.split("/").includes("node_modules"))
      .sort();
  });
}

/**
 * Tracked files that `wanted` accepts and that are still on disk. An untracked
 * one never counts, also when no tracked file matches; the disk is read only
 * where git cannot answer.
 */
export function repoFiles(root: string, wanted: (path: string) => boolean): string[] {
  const tracked = gitFiles(root);
  if (tracked === undefined) return walkFiles(root, wanted);
  return tracked.filter((p) => wanted(p) && existsSync(join(root, p)));
}

export interface WorkflowCommand {
  file: string;
  line: number;
  text: string;
}

/** The command lines of every `run:` step, without comment lines. */
export function workflowCommands(root: string): WorkflowCommand[] {
  const dir = join(root, ".github", "workflows");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .flatMap((f) => runLines(root, `.github/workflows/${f}`));
}

function runLines(root: string, file: string): WorkflowCommand[] {
  let lines: string[];
  try {
    lines = readFileSync(join(root, file), "utf8").split("\n");
  } catch {
    return [];
  }
  const out: WorkflowCommand[] = [];
  let blockIndent: number | undefined;
  const add = (raw: string, line: number): void => {
    const text = raw.trim();
    if (text !== "" && !text.startsWith("#")) out.push({ file, line, text });
  };
  for (const [i, raw] of lines.entries()) {
    const indent = raw.search(/\S/);
    if (blockIndent !== undefined) {
      if (indent < 0) continue;
      if (indent > blockIndent) {
        add(raw, i + 1);
        continue;
      }
      blockIndent = undefined;
    }
    const step = raw.match(/^(\s*(?:-\s+)?)run:\s*(.*)$/);
    if (step === null) continue;
    const body = (step[2] ?? "").trim();
    if (/^[|>][+-]?$/.test(body)) blockIndent = (step[1] ?? "").length;
    else add(body, i + 1);
  }
  return out;
}
