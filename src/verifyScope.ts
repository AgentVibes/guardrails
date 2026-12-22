import { relative, resolve, sep } from "node:path";
import type { Finding } from "./findings.js";
import { ruleFixtureFilter } from "./packagePaths.js";
import { dropScopeExempt, scopeExemptRuleIds, scopePatterns } from "./screenScope.js";
import { verifyExcludeRe } from "./verifyExclude.js";

/** Without the findings in places the repo has declared out of `verify`'s scope. */
export function inVerifyScope(findings: readonly Finding[], cwd: string): Finding[] {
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
  return dropScopeExempt(findings, scopePatterns(cwd), scopeExemptRuleIds())
    .filter((f) => !isRuleFixture(f.file))
    .filter((f) => !excluded(f.file));
}
