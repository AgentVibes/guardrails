import { dirname } from "node:path";
import type { AstGrepRow } from "./astGrep.js";
import type { Finding } from "./findings.js";

// `component-dir-fanout`: a folder with more than 25 component files directly in
// it. A component file is one with a `component-decl` marker, so hooks, tests,
// stories and showcases do not count, and neither do the files of its subfolders.
//
// Always a warning, and it has no suppression comment: it is about a folder, and
// no line in one of its files is the place to say so. It counts the files it was
// given, so a run over single files (the post-edit hook) says nothing.
//
// Measured 2026-12-22 on four apps that run guardrails (A: 355 .tsx files,
// B: 682, C: 184, D: 164): A 1 folder,
// B 3, C 1, D 1. The fullest folder holds 107, 66, 37 and 67 component files.

export const DIR_RULE = "component-dir-fanout";

export const MAX_COMPONENT_FILES = 25;

/** Folder → its component files, sorted. `decls` are `component-decl` rows. */
export function componentFilesByDir(decls: readonly AstGrepRow[]): Map<string, string[]> {
  const byDir = new Map<string, string[]>();
  for (const file of [...new Set(decls.map((d) => d.file))].sort()) {
    const dir = dirname(file);
    byDir.set(dir, [...(byDir.get(dir) ?? []), file]);
  }
  return byDir;
}

/** One finding per folder, on the first component of its first file. */
export function componentDirFindings(decls: readonly AstGrepRow[]): Finding[] {
  return [...componentFilesByDir(decls)].flatMap(([dir, files]) => {
    const [first] = files;
    if (first === undefined || files.length <= MAX_COMPONENT_FILES) return [];
    const lines = decls.filter((d) => d.file === first).map((d) => d.startLine);
    return [
      {
        rule: DIR_RULE,
        severity: "warning" as const,
        file: first,
        line: Math.min(...lines),
        message: `${dir}/ holds ${files.length} component files (limit ${MAX_COMPONENT_FILES}). Group them into subfolders by meaning, one per part of the screen or feature, named after it.`,
        source: "structure" as const,
      },
    ];
  });
}
