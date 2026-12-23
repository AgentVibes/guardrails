import { relative, resolve, sep } from "node:path";
import type { Finding } from "../../findings.js";

/** Whether an absolute path is one of `paths` or below one. */
export function underPaths(cwd: string, paths: readonly string[]): (file: string) => boolean {
  const roots = paths.map((p) => resolve(cwd, p));
  return (file) => roots.some((r) => file === r || file.startsWith(r.endsWith(sep) ? r : r + sep));
}

/** The path as the TypeScript findings have it: relative to cwd. */
export function fromCwd(cwd: string, file: string): string {
  return relative(cwd, file).split(sep).join("/");
}

/** The Rust findings under `paths`, with paths relative to cwd. */
export function rustUnder(cwd: string, paths: readonly string[], findings: Finding[]): Finding[] {
  const wanted = underPaths(cwd, paths);
  return findings.filter((f) => wanted(f.file)).map((f) => ({ ...f, file: fromCwd(cwd, f.file) }));
}
