import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { scanFindings, scannedFiles } from "./astGrep.js";
import { relocatedConfig } from "./canonFallback.js";
import { DIR_RULE } from "./componentDirFanout.js";
import { type Finding, type FindingTool, isRustFinding } from "./findings.js";
import { hasLanguage, type LanguageId } from "./lang/languages.js";
import { type RustHidden, rustHidden } from "./lang/rust/rustHidden.js";
import { fromCwd, underPaths } from "./lang/rust/rustUnder.js";
import { isPlaceholderReason } from "./overrideDeclarations.js";
import { rulesConfig, structureConfig } from "./packagePaths.js";
import { dedupeFindings, repoOnlyConfigs, ruleConfigs } from "./repoRules.js";
import { severityRaiseArgs } from "./severity.js";
import { structureFindings } from "./structure.js";
import { inVerifyScope } from "./verifyScope.js";

// The findings a suppression comment hides.
//
// ast-grep drops them and cannot be asked for them. So the files that contain
// a suppression are copied to a temporary directory with the directive
// misspelled there, and the copy is scanned: what it reports and the real scan
// did not is what the comments hide. The misspelling has the same length, so
// every line and column is the one in the real file.

const DIRECTIVE = "ast-grep-ignore";
const DEFUSED = "ast-grep-ignor_";

/** The comment or attribute that hides a finding. */
export interface Suppression {
  /** Relative to the working directory; not always the file of the finding (`#![allow]` covers a crate). */
  file: string;
  /** 1-based */
  line: number;
  reason: string | undefined;
}

export interface HiddenFinding {
  finding: Finding;
  suppression: Suppression;
}

/** Whether the findings these tools' suppressions hide were looked for. */
export interface HiddenCheck {
  tools: FindingTool[];
  /** Why not; undefined = they were. */
  unavailable: string | undefined;
}

export interface HiddenFindings {
  list: HiddenFinding[];
  checks: HiddenCheck[];
}

interface Copied {
  /** Path from the working directory, as in a finding. */
  file: string;
  lines: string[];
}

/** One spelling per file: a target may be given through a symlink (`/tmp` on macOS). */
function realFile(cwd: string, file: string): string {
  const path = resolve(cwd, file);
  return existsSync(path) ? realpathSync(path) : path;
}

/** The files with a directive among those the real scan looked at. */
function filesWithDirective(cwd: string, configs: string[], targets: string[]): Copied[] {
  const paths = new Set(
    configs.flatMap((c) => scannedFiles(c, targets)).map((f) => realFile(cwd, f)),
  );
  const out: Copied[] = [];
  for (const path of paths) {
    const text = readFileSync(path, "utf8");
    if (text.includes(DIRECTIVE))
      out.push({ file: relative(cwd, path).split(sep).join("/"), lines: text.split("\n") });
  }
  return out;
}

function writeAt(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/**
 * Scans the copy. It keeps every file's absolute path below `top`, and the
 * repo's own config next to its files, so the globs in rules match as they do
 * in the checkout.
 */
function scanCopy(
  top: string,
  cwd: string,
  configs: string[],
  files: Copied[],
  typescript: boolean,
): Finding[] {
  const at = (path: string): string => join(top, resolve(cwd, path));
  for (const { file, lines } of files)
    writeAt(at(file), lines.join("\n").replaceAll(DIRECTIVE, DEFUSED));
  const copyCwd = at(".");
  mkdirSync(copyCwd, { recursive: true });
  const targets = files.map((f) => f.file);
  const severity = severityRaiseArgs(cwd);
  const found = configs.flatMap((config) => {
    const own = dirname(config) === cwd && config !== rulesConfig;
    if (own) writeAt(at(config), relocatedConfig(cwd, config));
    return scanFindings(own ? at(config) : config, targets, severity, copyCwd);
  });
  // The copy holds only some files of a folder, so counting them says nothing;
  // and no comment can hide that finding.
  const structure = typescript
    ? structureFindings(targets, copyCwd).filter((f) => f.rule !== DIR_RULE)
    : [];
  return dedupeFindings([...found, ...structure]);
}

interface Directive {
  line: number;
  /** Everything after the word, for the structure checks: they look for the rule in all of it. */
  text: string;
  /** Empty = every rule. */
  ids: string[];
  reason: string | undefined;
}

function directiveOn(lines: readonly string[], line: number): Directive | undefined {
  const code = lines[line - 1]?.trimEnd() ?? "";
  const at = code.indexOf(DIRECTIVE);
  if (at < 0) return undefined;
  const text = code.slice(at + DIRECTIVE.length).replace(/\s*(?:\*\/\s*\}?|-->).*$/, "");
  const [, head = "", tail = ""] = /^(.*?)(?:\s--\s*(.*))?$/.exec(text) ?? [];
  const reason = tail.trim();
  return {
    line,
    text,
    // Without a colon there is no list: the comment covers every rule.
    ids: /^\s*:/.test(head) ? head.split(/[\s:,]+/).filter((id) => id !== "") : [],
    reason: reason === "" || isPlaceholderReason(reason) ? undefined : reason,
  };
}

/** Whether the comment names the rule of `f`, the way the check that made `f` reads it. */
function names(d: Directive, f: Finding): boolean {
  if (f.source !== "structure") return d.ids.includes(f.rule);
  // structure.ts asks for a folder only where it reports several components.
  const rules =
    f.rule === "react-component-needs-folder" ? [f.rule, "react-multi-component"] : [f.rule];
  return rules.some((rule) => d.text.includes(rule));
}

/**
 * The comment that hides `f`: on the line above it, on its own first or last
 * line, or the first line of a file followed by an empty one, which covers the
 * whole file. One that names the rule goes before one that covers every rule;
 * one that names only other rules explains nothing.
 */
function suppressionOf(f: Finding, lines: readonly string[]): Suppression | undefined {
  const places = [f.line - 1, f.line, f.region?.endLine ?? f.line];
  if (lines[1]?.trim() === "") places.push(1);
  const found = places.flatMap((line) => directiveOn(lines, line) ?? []);
  const best = found.find((d) => names(d, f)) ?? found.find((d) => d.ids.length === 0);
  return best === undefined ? undefined : { file: f.file, line: best.line, reason: best.reason };
}

function astGrepHidden(
  cwd: string,
  targets: string[],
  typescript: boolean,
  shown: readonly Finding[],
): HiddenFinding[] {
  const configs = typescript ? ruleConfigs(cwd, rulesConfig) : repoOnlyConfigs(cwd);
  const files = filesWithDirective(
    cwd,
    typescript ? [...configs, structureConfig] : configs,
    targets,
  );
  if (files.length === 0) return [];

  const top = mkdtempSync(join(realpathSync(tmpdir()), "guardrails-hidden-"));
  let found: Finding[];
  try {
    found = inVerifyScope(scanCopy(top, cwd, configs, files, typescript), cwd);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }

  const key = (f: Finding): string => [f.rule, realFile(cwd, f.file), f.line].join("\0");
  const copied = new Map(files.map((f) => [realFile(cwd, f.file), f.lines]));
  const inCopy = new Set(found.map(key));
  // Without this check a copy that is scanned differently would pass for "nothing hidden".
  const lost = shown.find(
    (f) => f.source === "ast-grep" && copied.has(realFile(cwd, f.file)) && !inCopy.has(key(f)),
  );
  if (lost !== undefined)
    throw new Error(`the second scan did not find ${lost.rule} at ${lost.file}:${lost.line} again`);

  const known = new Set(shown.map(key));
  return found
    .filter((f) => !known.has(key(f)))
    .map((finding) => {
      const suppression = suppressionOf(finding, copied.get(realFile(cwd, finding.file)) ?? []);
      if (suppression === undefined)
        throw new Error(
          `no comment explains why ${finding.rule} at ${finding.file}:${finding.line} is hidden`,
        );
      return { finding, suppression };
    });
}

/** What `#[allow]` and `#[expect]` hide below the targets, with paths as in `shown`. */
function rustUnderTargets(cwd: string, targets: string[], shown: readonly Finding[]): RustHidden {
  const absolute = shown.filter(isRustFinding).map((f) => ({ ...f, file: resolve(cwd, f.file) }));
  const { list, checks } = rustHidden(cwd, absolute, underPaths(cwd, targets));
  return {
    checks,
    list: list.map(({ finding, suppression }) => ({
      finding: { ...finding, file: fromCwd(cwd, finding.file) },
      suppression: { ...suppression, file: fromCwd(cwd, suppression.file) },
    })),
  };
}

/**
 * Never throws: a report without the hidden findings is still a report, and it
 * says that they are missing and why.
 */
export function hiddenFindings(
  targets: string[],
  languages: LanguageId[],
  shown: readonly Finding[],
): HiddenFindings {
  const tools: FindingTool[] = ["ast-grep", "guardrails"];
  const rust = hasLanguage(languages, "rust")
    ? rustUnderTargets(process.cwd(), targets, shown)
    : { list: [], checks: [] };
  try {
    const list = astGrepHidden(process.cwd(), targets, hasLanguage(languages, "typescript"), shown);
    return {
      list: [...list, ...rust.list],
      checks: [{ tools, unavailable: undefined }, ...rust.checks],
    };
  } catch (err) {
    const unavailable = err instanceof Error ? err.message : String(err);
    return { list: rust.list, checks: [{ tools, unavailable }, ...rust.checks] };
  }
}
