import { writeFileSync } from "node:fs";
import { type CheckoutState, checkoutState } from "./checkoutState.js";
import type { Finding } from "./findings.js";
import type { HiddenFindings } from "./hiddenFindings.js";
import type { LanguageId } from "./lang/languages.js";
import type { Override } from "./overrides.js";
import { packageVersion } from "./packagePaths.js";
import { scopeOf } from "./record/record.js";
import { sarifLog } from "./sarif.js";

/** What one `verify` run found out, filled in as it goes; `failure` = nothing was scanned. */
export interface VerifyOutcome {
  paths: string[];
  startedAt: Date;
  /** Read only for a SARIF report. */
  checkout: CheckoutState | undefined;
  languages: LanguageId[];
  findings: Finding[];
  /** Looked for only for a SARIF report. */
  hidden: HiddenFindings;
  overrides: Override[];
  unavailable: { language: LanguageId; reason: string }[];
  failure: string | undefined;
}

/** `sarif` is the report's destination, when there is one. */
export function newVerifyOutcome(paths: string[], sarif?: string): VerifyOutcome {
  return {
    paths,
    startedAt: new Date(),
    checkout:
      sarif === undefined
        ? undefined
        : checkoutState(process.cwd(), sarif === "-" ? undefined : sarif),
    languages: [],
    findings: [],
    hidden: { list: [], checks: [] },
    overrides: [],
    unavailable: [],
    failure: undefined,
  };
}

/** False when the report could not be written; the reason is on stderr. */
export function writeSarif(target: string, outcome: VerifyOutcome, exitCode: number): boolean {
  const cwd = process.cwd();
  const { paths, checkout, ...rest } = outcome;
  const log = sarifLog({
    ...rest,
    version: packageVersion(),
    checkout: checkout ?? checkoutState(cwd),
    cwd,
    scope: scopeOf(paths),
    targets: paths,
    endedAt: new Date(),
    exitCode,
  });
  const text = `${JSON.stringify(log, null, 2)}\n`;
  if (target === "-") {
    process.stdout.write(text);
    return true;
  }
  try {
    writeFileSync(target, text);
    return true;
  } catch (err) {
    console.error(
      `guardrails verify: cannot write the SARIF report to ${target}: ${(err as Error).message}`,
    );
    return false;
  }
}
