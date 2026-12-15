import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { match } from "ts-pattern";
import { type CanonFallback, canonFallback } from "./canonFallback.js";
import { isPackageSource } from "./packagePaths.js";

// Repo-local rules. `guardrails init` writes an `sgconfig.yml`
// into the consuming repo and the README tells people to add a second
// `ruleDir` for rules that encode ONE repo's convention — but `verify` and
// `verify-diff` only ever scanned with the PACKAGE's own sgconfig.yml, so
// those rules never ran. Both the intranet (`resource-match-exhaustive`) and
// DataSpool (`no-connector-fs`, `no-global-fetch`) worked around it by adding a
// bare `ast-grep scan -c sgconfig.yml` as a second gate stage.
//
// The failure mode is this package's least favourite: `verify` printed a
// finding count, and the count was of a strictly smaller rule set than the
// repo had asked for. Nothing said so.
//
// The fix scans with BOTH configs and merges. Not "the repo's config instead
// of ours": a repo whose sgconfig.yml forgets the canon `ruleDir` would then
// silently lose the entire canon, which is the same bug pointing the other
// way. The canon is always scanned; the repo's config is additive; duplicate
// findings (the repo's config almost always lists the canon dir too, so every
// canon finding arrives twice) are deduped by rule + file + line.

/** A repo config that ast-grep could not load. */
export class RepoConfigError extends Error {}

/**
 * The consuming repo's own `sgconfig.yml`, or undefined when there is none.
 *
 * Returns undefined when `cwd` IS this package's source (the running install
 * or any checkout of it, isPackageSource): its sgconfig.yml lists the canon
 * itself, so reading it as a consumer's config would double every finding and
 * report every canon rule as a repo rule shadowing the canon.
 */
export function repoRuleConfig(cwd: string): string | undefined {
  if (isPackageSource(cwd)) return undefined;
  const path = join(cwd, "sgconfig.yml");
  if (!existsSync(path)) return undefined;
  return path;
}

/**
 * Every ast-grep config `verify` should scan with, canon first. A repo config
 * whose canon dirs under node_modules are not installed is replaced by a
 * temporary copy pointing at the running package (canonFallback.ts); verify,
 * verify-diff, the hooks and snapshot all scan through here, so they all get it.
 */
export function ruleConfigs(cwd: string, canon: string): string[] {
  const repo = repoRuleConfig(cwd);
  if (repo === undefined) return [canon];
  return [canon, ...repoConfigToScan(cwd, repo)];
}

/**
 * The configs to scan in a checkout that is NOT TypeScript (a Rust-only repo):
 * the repo's own `sgconfig.yml` alone, or none when it has none. The canon is
 * a set of TypeScript rules, so it has nothing to say about such a repo; but
 * the repo's own rules (`language: rust`, say) are exactly what its
 * `sgconfig.yml` was written for, and `guardrails doctor` lists them, so
 * skipping them would be the silent gap this module exists to close.
 */
export function repoOnlyConfigs(cwd: string): string[] {
  const repo = repoRuleConfig(cwd);
  return repo === undefined ? [] : repoConfigToScan(cwd, repo);
}

function repoConfigToScan(cwd: string, repo: string): string[] {
  return match(canonFallback(cwd, repo))
    .with({ kind: "none" }, () => [repo])
    .with({ kind: "used" }, (f) => [f.config])
    .exhaustive();
}

/** Whether ruleConfigs had to use the running package's canon for this repo. */
export function repoCanonFallback(cwd: string): CanonFallback {
  const repo = repoRuleConfig(cwd);
  return repo === undefined ? { kind: "none" } : canonFallback(cwd, repo);
}

/**
 * `ruleDirs:` as written in a repo config — for `doctor`, so a repo can see
 * WHICH extra rule directories its config contributes rather than only that a
 * config exists. Deliberately a line reader, not a YAML parse: this is a
 * report, and a config shape it cannot read must not stop `doctor` from
 * running (ast-grep is the authority on whether the file loads, and the strict
 * scan in `astGrep.ts` is what reports that).
 */
export function declaredRuleDirs(configPath: string): string[] {
  const dirs: string[] = [];
  let inRuleDirs = false;
  for (const line of readFileSync(configPath, "utf8").split("\n")) {
    if (/^ruleDirs:/.test(line)) {
      inRuleDirs = true;
      continue;
    }
    if (inRuleDirs) {
      const item = /^\s+-\s*(.+?)\s*$/.exec(line);
      if (item?.[1] !== undefined) {
        dirs.push(item[1]);
        continue;
      }
      if (line.trim() === "" || line.startsWith(" ") || line.startsWith("#")) continue;
      inRuleDirs = false;
    }
  }
  return dirs;
}

/** Findings from several configs, minus the duplicates the overlap produces. */
export function dedupeFindings<T extends { rule: string; file: string; line: number }>(
  findings: T[],
): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const f of findings) {
    const key = `${f.rule}\0${f.file}\0${f.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  return out;
}
