import { realpathSync } from "node:fs";
import { relative } from "node:path";
import { match } from "ts-pattern";
import { AstGrepConfigError, scanFindings } from "./astGrep.js";
import { canonFallbackNote } from "./canonFallback.js";
import { FileSlocConfigError } from "./fileSlocBaseline.js";
import { fileSlocFindings, type SizeScope } from "./fileSlocGate.js";
import { type Finding, formatFinding, isRustFinding, withoutRegion } from "./findings.js";
import {
  addedLinesByFile,
  changedFiles,
  gitRoot,
  renamedFrom,
  resolveMergeBase,
  TS_PATHSPECS,
} from "./gitDiff.js";
import { dropJsxSuppressed } from "./jsxSuppress.js";
import { hasLanguage, type LanguageId, resolveLanguages } from "./lang/languages.js";
import { rustDiffFindings } from "./lang/rust/rustFindings.js";
import { OverrideConfigError } from "./overrideDeclarations.js";
import { collectOverrides } from "./overrides.js";
import { NpmConfigError } from "./pack/config.js";
import { packageJsonDiff } from "./pack/diffRules.js";
import { ruleFixtureFilter, rulesConfig } from "./packagePaths.js";
import { type RunCollector, recordLanguageFindings } from "./record/record.js";
import { dedupeFindings, repoCanonFallback, repoOnlyConfigs, ruleConfigs } from "./repoRules.js";
import {
  dropScopeExempt,
  ScreenScopeError,
  scopeExemptRuleIds,
  scopePatterns,
} from "./screenScope.js";
import { SeverityConfigError, severityRaiseArgs } from "./severity.js";
import { structureFindings } from "./structure.js";
import { verifyExcludeRe } from "./verifyExclude.js";
import { detectWiring } from "./wiring.js";

// Added-lines ratchet, ported from defensive-errors check-diff.sh, with the
// hook-postedit.sh fallback ladder instead of check-diff's "skip when no base".
// A CI gate can afford to skip on a missing base ref because CI fails loudly
// elsewhere; a CLI an agent runs has no such backstop, so every rung degrades
// to MORE coverage, never to silence:
//
//   1. merge-base resolves  -> gate error-tier findings on ADDED lines of
//                              changed files (untracked file = every line added).
//   2. repo, no merge base  -> gate ALL error-tier findings in changed +
//                              untracked files (whole-file tier).
//   3. not a git repo       -> gate all error-tier findings under cwd.
//
// Warning-tier findings and text-greps never gate; brownfield findings on
// untouched lines never gate on rung 1.
//
// The per-file length ratchet (fileSlocGate.ts) rides the same rungs but is
// judged per FILE, not per line: on rung 1 every file with an added line (or
// untracked) is measured against .guardrails/file-sloc.json; on rungs 2 and 3
// every file in scope is.

/** How a Rust finding is suppressed: an expectation with its reason, never a bare allow. */
export const RUST_SUPPRESS_HINT =
  'Rust: fix it, or put #[expect(<lint>, reason = "<why this is legitimate>")] on the item.';

export type Rung =
  | { kind: "added-lines"; root: string; mergeBase: string }
  | { kind: "whole-file"; root: string }
  | { kind: "whole-tree" };

interface Plan {
  rungLabel: string;
  files: string[] | undefined;
  /** undefined = gate every error finding; otherwise gate only listed lines/files. */
  keep: (f: Finding) => boolean;
  /** files the length ratchet measures */
  size: SizeScope;
}

export { verifyExcludeRe } from "./verifyExclude.js";

export function resolveRung(cwd: string, base: string | undefined): Rung {
  const root = gitRoot(cwd);
  if (root === undefined) return { kind: "whole-tree" };
  const mb = resolveMergeBase(root, base);
  if (mb === undefined) return { kind: "whole-file", root };
  return { kind: "added-lines", root, mergeBase: mb };
}

function planFor(rung: Rung, pathspecs: readonly string[] = TS_PATHSPECS): Plan {
  return match(rung)
    .with({ kind: "whole-tree" }, () => ({
      rungLabel: "whole-tree (not a git repository — nothing to diff against, gating everything)",
      files: undefined,
      keep: () => true,
      size: { kind: "tree" as const },
    }))
    .with({ kind: "whole-file" }, ({ root }) => {
      const { tracked, untracked } = changedFiles(root, "HEAD", pathspecs);
      const files = [...new Set([...tracked, ...untracked])];
      return {
        rungLabel:
          "whole-file (no resolvable base ref — gating every line of changed/untracked files)",
        files,
        keep: () => true,
        size: { kind: "files" as const, files, renamedFrom: new Map<string, string>() },
      };
    })
    .with({ kind: "added-lines" }, ({ root, mergeBase }) => {
      const { tracked, untracked } = changedFiles(root, mergeBase, pathspecs);
      const untrackedSet = new Set(untracked);
      // One rename-aware diff for every changed file: a renamed file's added
      // lines are its hunks only, so a pure rename contributes no added lines
      // and an inherited violation never gates. A file absent from the map has
      // no added lines (pure rename, deletion) — nothing to keep.
      const addedByFile = addedLinesByFile(root, mergeBase, pathspecs);
      const files = [...new Set([...tracked, ...untracked])];
      return {
        rungLabel: `added-lines vs merge-base ${mergeBase.slice(0, 12)}`,
        files,
        // A pure rename or a deletions-only edit adds no line: the file did
        // not grow, so its length is not this diff's to judge.
        size: {
          kind: "files" as const,
          files: files.filter((f) => untrackedSet.has(f) || addedByFile.has(f)),
          renamedFrom: renamedFrom(root, mergeBase),
        },
        keep: (f: Finding) => {
          if (untrackedSet.has(f.file)) return true;
          return addedByFile.get(f.file)?.has(f.line) ?? false;
        },
      };
    })
    .exhaustive();
}

export interface VerifyDiffResult {
  rungLabel: string;
  filesScanned: number;
  violations: Finding[];
  languages: LanguageId[];
  /** Checks that could not run (a Rust build that fails): never counted as zero. */
  unavailable: { language: LanguageId; reason: string }[];
  /** Findings per language that ran. */
  counts: Partial<Record<LanguageId, number>>;
}

/**
 * The verify-diff computation without reporting — shared by the CLI command
 * and hook-stop. Each enabled language contributes on the same rung.
 * Throws OverrideConfigError on a malformed [languages] table.
 */
export function runVerifyDiffCollect(
  cwd: string,
  base: string | undefined,
  mode: "verify" | "hook-stop" = "verify",
): VerifyDiffResult {
  const { languages } = resolveLanguages(cwd);
  const rung = resolveRung(cwd, base);
  const isTs = hasLanguage(languages, "typescript");
  // Every checkout is scanned with the repo's own sgconfig.yml rules; only a
  // TypeScript checkout adds the canon, the structure checks and the length
  // ratchet (astGrepDiff).
  const ts = astGrepDiff(cwd, rung, isTs);
  const result: VerifyDiffResult = {
    ...ts,
    languages,
    unavailable: [],
    counts: isTs ? { typescript: ts.violations.length } : {},
  };
  if (isTs) {
    const manifests = packageJsonDiff(cwd, rung);
    result.violations = [...result.violations, ...manifests.violations];
    if (result.filesScanned >= 0) result.filesScanned += manifests.filesScanned;
    result.counts.typescript = result.violations.length;
  }
  if (hasLanguage(languages, "rust")) {
    let real = cwd;
    try {
      real = realpathSync(cwd);
    } catch {
      // ast-grep-ignore: catch-empty -- an unresolvable cwd keeps its spelling; git reports the same paths it was given
      real = cwd;
    }
    const rust = rustDiffFindings(real, rung, verifyExcludeRe(cwd), mode);
    result.violations = [...result.violations, ...rust.findings];
    result.unavailable = rust.unavailable.map((reason) => ({ language: "rust" as const, reason }));
    // Repo-rule findings of a non-TypeScript checkout count under rust.
    if (rust.unavailable.length === 0)
      result.counts.rust = rust.findings.length + (isTs ? 0 : ts.violations.length);
    // In a Rust-only checkout the repo-rule scan looked at the same changed
    // files as the Rust checks; count them once, not twice.
    result.filesScanned =
      result.filesScanned < 0 || rust.filesScanned < 0
        ? -1
        : isTs
          ? result.filesScanned + rust.filesScanned
          : Math.max(result.filesScanned, rust.filesScanned);
  }
  return result;
}

function astGrepDiff(
  cwd: string,
  rung: Rung,
  typescript: boolean,
): Pick<VerifyDiffResult, "rungLabel" | "filesScanned" | "violations"> {
  // Every changed file, not just .ts/.tsx: a repo rule may be written for any language.
  const plan = planFor(rung, typescript ? TS_PATHSPECS : []);
  // A non-TypeScript checkout without its own sgconfig.yml has nothing for this
  // scan to run; its languages' own checks report separately.
  if (!typescript && repoOnlyConfigs(cwd).length === 0)
    return { rungLabel: plan.rungLabel, filesScanned: 0, violations: [] };
  const severityArgs = severityRaiseArgs(cwd);
  const exclude = verifyExcludeRe(cwd);
  if (exclude !== undefined && plan.files !== undefined) {
    // changedFiles yields absolute paths; the exclude regex (donor precedent:
    // '^packages/site-chrome/') is written against repo-root-relative ones.
    plan.files = plan.files.filter((f) => !exclude.test(relative(cwd, f)));
  }
  // In this package's own source, rule fixtures violate on purpose; a rule
  // change that edits `bad.ts` must not turn its own lint red.
  const isRuleFixture = ruleFixtureFilter(cwd);
  if (plan.files !== undefined) plan.files = plan.files.filter((f) => !isRuleFixture(f));
  // Judged per file, so appended after the per-line `keep` filter: a size
  // finding sits at line 1, which is rarely an added line.
  const sizeViolations = typescript ? fileSlocFindings(cwd, plan.size, exclude) : [];
  if (plan.files !== undefined && plan.files.length === 0) {
    return { rungLabel: plan.rungLabel, filesScanned: 0, violations: sizeViolations };
  }
  const targets = plan.files ?? ["."];
  // The same post-filters `verify` applies (collectVerifyFindings): the repo's
  // declared scopes, then the JSX-form `{/* ast-grep-ignore */}` directive.
  // Without them a JSX suppression that `verify` honours was gated here.
  const configs = typescript ? ruleConfigs(cwd, rulesConfig) : repoOnlyConfigs(cwd);
  const violations = dropJsxSuppressed(
    dropScopeExempt(
      dedupeFindings([
        ...configs.flatMap((c) => scanFindings(c, targets, severityArgs)),
        ...(typescript ? structureFindings(targets) : []),
      ]),
      scopePatterns(cwd),
      scopeExemptRuleIds(),
    ),
    cwd,
  )
    .filter((f) => f.severity === "error")
    .filter((f) => !isRuleFixture(f.file))
    .filter(plan.keep);
  return {
    rungLabel: plan.rungLabel,
    filesScanned: plan.files?.length ?? -1,
    violations: [...violations, ...sizeViolations],
  };
}

export function runVerifyDiff(base: string | undefined, json: boolean, run: RunCollector): number {
  let result: VerifyDiffResult;
  try {
    result = runVerifyDiffCollect(process.cwd(), base);
    run.findings = {
      status: "measured",
      scope: "diff",
      data: { tiers: "error-only", list: result.violations },
    };
    recordLanguageFindings(run, "diff", result);
    if (run.recording) recordRepoState(run);
  } catch (err) {
    if (
      err instanceof OverrideConfigError ||
      err instanceof SeverityConfigError ||
      err instanceof AstGrepConfigError ||
      err instanceof ScreenScopeError ||
      err instanceof FileSlocConfigError ||
      err instanceof NpmConfigError
    ) {
      run.findings = { status: "unavailable", reason: err.message };
      console.error(`guardrails verify-diff: ${err.message}`);
      return 2;
    }
    throw err;
  }
  const { rungLabel, filesScanned, violations: gated, unavailable } = result;
  for (const u of unavailable)
    console.error(`guardrails verify-diff: ${u.language} UNAVAILABLE — ${u.reason}`);
  if (hasLanguage(result.languages, "typescript") && filesScanned !== 0) {
    const note = canonFallbackNote(repoCanonFallback(process.cwd()));
    if (note !== undefined) console.error(`guardrails verify-diff: ${note}`);
  }
  if (filesScanned === 0 && unavailable.length === 0) {
    const exts = result.languages.map((l) => (l === "rust" ? ".rs" : ".ts/.tsx")).join(" or ");
    report(json, rungLabel, 0, [], `no changed ${exts} files — nothing to gate`, []);
    return 0;
  }
  report(
    json,
    rungLabel,
    filesScanned,
    gated,
    gated.length > 0
      ? `${gated.length} new ERROR-tier finding(s)`
      : unavailable.length > 0
        ? `no new findings from what ran, but ${unavailable.length} check(s) could not run — not a pass`
        : "OK — no new error-tier findings",
    unavailable,
  );
  if (gated.length > 0) return 1;
  return unavailable.length > 0 ? 2 : 0;
}

function report(
  json: boolean,
  rung: string,
  files: number,
  gated: Finding[],
  summary: string,
  unavailable: VerifyDiffResult["unavailable"],
): void {
  if (json) {
    console.log(
      JSON.stringify(
        {
          command: "verify-diff",
          rung,
          filesScanned: files,
          violations: gated.map(withoutRegion),
          summary,
          ...(unavailable.length > 0 ? { unavailable } : {}),
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log(`guardrails verify-diff — ${rung}`);
  for (const f of gated) console.log(formatFinding(f));
  console.log(`guardrails verify-diff: ${summary}`);
  if (gated.some((f) => !isRustFinding(f))) {
    console.log(
      "Fix these, or suppress a genuine false positive with a justified comment on the line above:\n  // ast-grep-ignore: <rule-id> -- <why this is legitimate>",
    );
  }
  if (gated.some(isRustFinding)) console.log(RUST_SUPPRESS_HINT);
}

/**
 * For the record only: the diff ratchet does not look at overrides or wiring,
 * but a recorded run should say what state the checkout was in. Both are
 * whole-repo facts, so they are measured over the whole checkout.
 */
function recordRepoState(run: RunCollector): void {
  try {
    const report = collectOverrides(run.root);
    run.overrides = { status: "measured", scope: "full", data: report.overrides };
    run.wiring = { status: "measured", scope: "full", data: detectWiring(run.root, report) };
  } catch (err) {
    if (!(err instanceof OverrideConfigError)) throw err;
    run.overrides = { status: "unavailable", reason: err.message };
    run.wiring = { status: "measured", scope: "full", data: detectWiring(run.root) };
  }
}
