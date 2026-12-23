import { type Dirent, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { once } from "./runCache.js";

// `.claude` is agent workspace, not product source — and in the wild it holds
// symlinked git worktrees of OTHER repos (observed in a consumer app), which is
// also why the walker lstats and never follows symlinks: a symlinked foreign
// tree must not leak into this project's metrics or scans.
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".next",
  ".git",
  "coverage",
  ".turbo",
  ".claude",
]);

/** The entries of `dir`; none when it was removed after its parent listed it. */
function entriesOf(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
    return [];
  }
}

/** Every regular file at or under `target`, skipped directories left out. Follows no symlink. */
function filesUnder(target: string): string[] {
  const out: string[] = [];
  // A directory entry says what it is, so only the target itself is stat'ed.
  const visit = (dir: string): void => {
    for (const entry of entriesOf(dir)) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) out.push(path);
    }
  };
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(target);
  } catch {
    return out;
  }
  if (st.isFile()) out.push(target);
  else if (st.isDirectory()) visit(target);
  return out;
}

/** Expand file/dir targets into the contained files matching `exts`. Does not follow symlinks. */
export function collectFiles(targets: string[], exts: string[]): string[] {
  return targets.flatMap((target) =>
    once(`files:${target}`, () => filesUnder(target)).filter((path) =>
      exts.some((e) => path.endsWith(e)),
    ),
  );
}
