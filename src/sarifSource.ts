import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { Finding, Region } from "./findings.js";

// The code side of the SARIF report: where a file is relative to the checkout,
// its hash, and the text a finding points at.

/** The id under which `originalUriBaseIds` names the top of the checkout. */
export const SRCROOT = "SRCROOT";

/** Lines of code around a finding that go into the report. */
const CONTEXT_LINES = 2;
/** Longer places (a whole class, a minified line) are cut and stored as an excerpt. */
const MAX_LINES = 20;
const MAX_CHARS = 4000;

export interface ArtifactLocation {
  uri: string;
  uriBaseId?: string;
}

export interface SourceFile {
  location: ArtifactLocation;
  /** Undefined when the file cannot be read. */
  sha256: string | undefined;
  lines: string[];
}

function encodePath(path: string): string {
  return path.split(sep).map(encodeURIComponent).join("/");
}

function inside(root: string, path: string): string | undefined {
  const rel = relative(root, path);
  return rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)
    ? undefined
    : rel;
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // ast-grep-ignore: catch-empty -- a file that is gone keeps its spelling; it is still reported, without its text
    return path;
  }
}

/** The same file gets the same location from the root, a subdirectory or an absolute path. */
function locate(root: string, path: string): ArtifactLocation {
  const rel = inside(root, path) ?? inside(root, realpathOr(path));
  return rel === undefined
    ? { uri: pathToFileURL(path).href }
    : { uri: encodePath(rel), uriBaseId: SRCROOT };
}

/** The newline that ends a file does not start another line. */
function linesOf(text: string): string[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Reads each file once. `file` is as the finding has it: absolute or relative to `cwd`. */
export function sourceReader(root: string, cwd: string): (file: string) => SourceFile {
  const cache = new Map<string, SourceFile>();
  const base = realpathOr(cwd);
  return (file) => {
    const path = resolve(base, file);
    const known = cache.get(path);
    if (known !== undefined) return known;
    let bytes: Buffer | undefined;
    try {
      bytes = readFileSync(path);
    } catch {
      // ast-grep-ignore: catch-empty -- the finding is still reported; its missing hash says the file was not read
      bytes = undefined;
    }
    const source: SourceFile = {
      location: locate(root, path),
      sha256: bytes === undefined ? undefined : createHash("sha256").update(bytes).digest("hex"),
      lines: bytes === undefined ? [] : linesOf(bytes.toString("utf8")),
    };
    cache.set(path, source);
    return source;
  };
}

function textOf(lines: readonly string[], r: Region): string {
  return lines
    .slice(r.startLine - 1, r.endLine)
    .map((line, i, all) => {
      const chars = Array.from(line);
      const end = i === all.length - 1 ? r.endColumn - 1 : chars.length;
      return chars.slice(i === 0 ? r.startColumn - 1 : 0, end).join("");
    })
    .join("\n");
}

type SarifRegion = Partial<Region> & { startLine: number; snippet?: { text: string } };

export interface CodeAt {
  region?: SarifRegion;
  contextRegion?: SarifRegion;
  /** The start of a place too long to quote whole. */
  excerpt?: { startLine: number; text: string };
}

const fits = (text: string): boolean => text.length <= MAX_CHARS;

/**
 * The region of a finding and its text. A finding without columns points at its
 * whole line; one without a line (a config entry) at the file.
 */
export function codeAt(source: SourceFile, f: Finding): CodeAt {
  if (f.line < 1) return {};
  const at = { ...(f.region ?? { startLine: f.line }) };
  const endLine = f.region?.endLine ?? f.line;
  const { lines } = source;
  if (lines[f.line - 1] === undefined) return { region: at };

  const text = f.region === undefined ? (lines[f.line - 1] ?? "") : textOf(lines, f.region);
  if (endLine - f.line >= MAX_LINES || !fits(text)) {
    const head = lines.slice(f.line - 1, Math.min(endLine, f.line - 1 + MAX_LINES)).join("\n");
    return { region: at, excerpt: { startLine: f.line, text: head.slice(0, MAX_CHARS) } };
  }
  const region = { ...at, snippet: { text } };

  const first = Math.max(1, f.line - CONTEXT_LINES);
  const last = Math.min(lines.length, endLine + CONTEXT_LINES);
  const context = lines.slice(first - 1, last).join("\n");
  // A context region has to be larger than the region itself (SARIF §3.29.5).
  if (!fits(context) || (first === f.line && last === endLine)) return { region };
  return { region, contextRegion: { startLine: first, endLine: last, snippet: { text: context } } };
}
