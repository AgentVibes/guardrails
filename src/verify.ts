import { relative, resolve, sep } from "node:path";
import { AstGrepConfigError, scanFindings } from "./astGrep.js";
import { canonFallbackNote } from "./canonFallback.js";
import {
  type Finding,
  formatFinding,
  hasErrors,
  isRustFinding,
  withoutRegion,
} from "./findings.js";
import { dropJsxSuppressed } from "./jsxSuppress.js";
import { hasLanguage, type LanguageId, resolveLanguages } from "./lang/languages.js";
import { rustVerifyFindings } from "./lang/rust/rustFindings.js";
import { OverrideConfigError } from "./overrideDeclarations.js";
import { collectOverrides, type Override } from "./overrides.js";
import { ruleFixtureFilter, rulesConfig } from "./packagePaths.js";
import { driftMessage, presetDrift } from "./presetDrift.js";
import { type RunCollector, recordLanguageFindings, scopeOf } from "./record/record.js";
import type { RunScope } from "./record/runRecord.js";
import { dedupeFindings, repoCanonFallback, repoOnlyConfigs, ruleConfigs } from "./repoRules.js";
import { newVerifyOutcome, type VerifyOutcome, writeSarif } from "./sarifOutput.js";
import {
  dropScopeExempt,
  ScreenScopeError,
  scopeExemptRuleIds,
  scopePatterns,
} from "./screenScope.js";
import { SeverityConfigError, severityRaiseArgs } from "./severity.js";
import { structureFindings } from "./structure.js";
import { textGrepFindings } from "./textGrep.js";
import { RUST_SUPPRESS_HINT } from "./verifyDiff.js";
import { verifyExcludeRe } from "./verifyExclude.js";
import { detectWiring } from "./wiring.js";

export function collectVerifyFindings(
  targets: string[],
  severityArgs: string[] = [],
  cwd: string = process.cwd(),
  typescript = true,
): Finding[] {
  // Canon first, then the repo's own sgconfig.yml when it has one — see
  // repoRules.ts for why both and not either alone. The repo config normally
  // lists the canon ruleDir too, so the overlap is deduped rather than
  // reported twice.
  //
  // A checkout that is not TypeScript (`typescript = false`, a Rust-only repo)
  // scans the repo's own config ALONE: the canon, the text greps and the
  // structure checks are all TypeScript, but the repo's rules are written in
  // whatever language the repo is, and are never skipped.
  const findings = dedupeFindings(
    typescript
      ? [
          ...ruleConfigs(cwd, rulesConfig).flatMap((c) => scanFindings(c, targets, severityArgs)),
          ...textGrepFindings(targets),
          ...structureFindings(targets),
        ]
      : repoOnlyConfigs(cwd).flatMap((c) => scanFindings(c, targets, severityArgs)),
  );
  // Applied HERE rather than in `runVerify`, so verify-diff and the hooks get
  // the same scoping: a screen that is legal under `verify` must not be gated
  // by `verify-diff` on the same line.
  // JSX-form suppressions last: they are a per-line exemption like ast-grep's
  // own, and must not change which rules a scope stands down.
  // In this package's own source, `rules/__fixtures__/` holds the examples the
  // rule tests run on; `bad.ts` violates on purpose. They are not the repo's
  // code, so the full scan skips them as verify-diff does. Consumers: no-op.
  const isRuleFixture = ruleFixtureFilter(cwd);
  // `[verify] exclude` (vendored trees) holds for the full scan as it does
  // for verify-diff and the Rust checks: a verbatim copy of another package is
  // not this repo's code. Paths come from the scanners relative to the
  // process cwd; the regex is written against repo-root-relative ones.
  const exclude = verifyExcludeRe(cwd);
  const excluded = (file: string): boolean =>
    exclude?.test(relative(cwd, resolve(file)).split(sep).join("/")) === true;
  return dropJsxSuppressed(dropScopeExempt(findings, scopePatterns(cwd), scopeExemptRuleIds()), cwd)
    .filter((f) => !isRuleFixture(f.file))
    .filter((f) => !excluded(f.file));
}

/** Rust findings under `paths`, with paths relative to cwd like the TypeScript ones. */
function rustUnder(cwd: string, paths: readonly string[], findings: Finding[]): Finding[] {
  const roots = paths.map((p) => resolve(cwd, p));
  return findings
    .filter((f) =>
      roots.some((r) => f.file === r || f.file.startsWith(r.endsWith(sep) ? r : r + sep)),
    )
    .map((f) => ({ ...f, file: relative(cwd, f.file).split(sep).join("/") }));
}

/**
 * Records the languages and a TypeScript part that could not be measured, so a
 * run that stops before scanning still says which languages it would check.
 * The whole-run findings part is set by the caller and keeps its meaning.
 */
function typescriptUnavailable(
  run: RunCollector,
  scope: RunScope,
  languages: LanguageId[],
  reason: string,
): void {
  const findings = run.findings;
  recordLanguageFindings(run, scope, {
    languages,
    counts: {},
    unavailable: [{ language: "typescript", reason }],
  });
  run.findings = findings;
}

/** What `verify` prints on stdout; `none` when the SARIF report itself goes there. */
type Printed = "text" | "json" | "none";

/**
 * `sarif` names the file the SARIF report goes to ("-" = stdout). It is written
 * whatever happens, a run that could not check anything included: a report left
 * over from an earlier run would otherwise be read as this one's.
 */
export function runVerify(
  targets: string[],
  json: boolean,
  run: RunCollector,
  sarif?: string,
): number {
  const paths = targets.length > 0 ? targets : ["."];
  if (sarif === undefined)
    return verifyOnce(paths, json ? "json" : "text", run, newVerifyOutcome(paths));
  // Before the scan: the report names the code state the scan started from.
  const outcome = newVerifyOutcome(paths, sarif);
  let exitCode: number;
  try {
    exitCode = verifyOnce(paths, sarif === "-" ? "none" : json ? "json" : "text", run, outcome);
  } catch (err) {
    outcome.failure = err instanceof Error ? err.message : String(err);
    writeSarif(sarif, outcome, 2);
    throw err;
  }
  return writeSarif(sarif, outcome, exitCode) ? exitCode : 2;
}

function verifyOnce(
  paths: string[],
  print: Printed,
  run: RunCollector,
  outcome: VerifyOutcome,
): number {
  const scope = scopeOf(paths);

  let languages: LanguageId[];
  try {
    languages = resolveLanguages(process.cwd()).languages;
  } catch (err) {
    if (!(err instanceof OverrideConfigError)) throw err;
    run.findings = { status: "unavailable", reason: err.message };
    outcome.failure = err.message;
    console.error(`guardrails verify: ${err.message}`);
    return 2;
  }
  outcome.languages = languages;
  const typescript = hasLanguage(languages, "typescript");

  // Preset drift is checked FIRST: a repo running its own biome
  // config is not being linted by the thing this gate reports on, so a finding
  // count from it means less than it looks. It gates in every TypeScript repo.
  const drift = typescript ? presetDrift(process.cwd()) : [];
  if (drift.length > 0) {
    run.findings = { status: "unavailable", reason: driftMessage(drift) };
    typescriptUnavailable(run, scope, languages, driftMessage(drift));
    // Drift is exactly when wiring_preset must read 0, so wiring is still measured.
    if (run.recording)
      run.wiring = { status: "measured", scope: "full", data: detectWiring(process.cwd()) };
    outcome.failure = driftMessage(drift);
    console.error(`guardrails verify: ${driftMessage(drift)}`);
    return 2;
  }

  // Both manifest sections are resolved here so a config the gate cannot honour
  // exits 2 with the reason — never a stack trace, and never silently dropped.
  let findings: Finding[];
  let overrides: Override[];
  const unavailable: { language: LanguageId; reason: string }[] = [];
  const counts: Partial<Record<LanguageId, number>> = {};
  try {
    // Not a TypeScript checkout: only the repo's own sgconfig.yml rules run
    // here (collectVerifyFindings), and they are counted under the language
    // the checkout is written in, so Rust's count covers clippy AND repo rules.
    findings = collectVerifyFindings(
      paths,
      severityRaiseArgs(process.cwd()),
      process.cwd(),
      typescript,
    );
    const repoRuleCount = findings.length;
    if (typescript) counts.typescript = findings.length;
    if (hasLanguage(languages, "rust")) {
      const rust = rustVerifyFindings(process.cwd(), "verify");
      const own = rustUnder(process.cwd(), paths, rust.findings);
      findings = [...findings, ...own];
      unavailable.push(
        ...rust.unavailable.map((reason) => ({ language: "rust" as const, reason })),
      );
      if (rust.unavailable.length === 0)
        counts.rust = own.length + (typescript ? 0 : repoRuleCount);
    }
    // The overrides inventory (overrides.ts) is `verify`-only: a missing
    // reason is a warning for the repo to see, not something the per-edit
    // hooks or the diff ratchet should re-report on every change.
    const report = collectOverrides(process.cwd(), paths);
    overrides = report.overrides;
    findings = [...findings, ...report.findings];
    run.findings = { status: "measured", scope, data: { tiers: "all", list: findings } };
    run.overrides = { status: "measured", scope, data: overrides };
    recordLanguageFindings(run, scope, { languages, counts, unavailable });
    // Wiring is a property of the whole checkout, whatever paths were scanned.
    if (run.recording) {
      run.wiring = {
        status: "measured",
        scope: "full",
        data: detectWiring(process.cwd(), scope === "full" ? report : undefined),
      };
    }
  } catch (err) {
    if (
      err instanceof OverrideConfigError ||
      err instanceof SeverityConfigError ||
      err instanceof ScreenScopeError ||
      err instanceof AstGrepConfigError
    ) {
      run.findings = { status: "unavailable", reason: err.message };
      outcome.failure = err.message;
      // These come from the TypeScript scan; an [[override]] table is not per language.
      if (!(err instanceof OverrideConfigError))
        typescriptUnavailable(run, scope, languages, err.message);
      console.error(`guardrails verify: ${err.message}`);
      return 2;
    }
    throw err;
  }
  outcome.findings = findings;
  outcome.overrides = overrides;
  outcome.unavailable = unavailable;
  const note = canonFallbackNote(repoCanonFallback(process.cwd()));
  if (note !== undefined) console.error(`guardrails verify: ${note}`);
  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warning").length;

  for (const u of unavailable)
    console.error(`guardrails verify: ${u.language} could not be checked: ${u.reason}`);

  if (print === "json") {
    console.log(
      JSON.stringify(
        {
          command: "verify",
          targets: paths,
          languages,
          errors,
          warnings,
          findings: findings.map(withoutRegion),
          overrides,
          ...(unavailable.length > 0 ? { unavailable } : {}),
        },
        null,
        2,
      ),
    );
  } else if (print === "text") {
    for (const f of findings) console.log(formatFinding(f));
    const notRun =
      unavailable.length > 0 ? `; ${unavailable.length} check(s) could not run — not a pass` : "";
    console.log(
      `guardrails verify: ${errors} error(s), ${warnings} warning(s) in ${paths.join(" ")}; ${overrides.length} override(s), ${overrides.filter((o) => o.reason.status === "missing").length} without a reason${notRun}`,
    );
    if (errors > 0) {
      if (findings.some((f) => f.severity === "error" && !isRustFinding(f)))
        console.log(
          "Fix these, or suppress a genuine false positive with a justified comment on the line above:\n  // ast-grep-ignore: <rule-id> -- <why this is legitimate>",
        );
      if (findings.some(isRustFinding)) console.log(RUST_SUPPRESS_HINT);
    }
  }
  if (hasErrors(findings)) return 1;
  return unavailable.length > 0 ? 2 : 0;
}
