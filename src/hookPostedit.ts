import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative } from "node:path";
import { match } from "ts-pattern";
import { AstGrepConfigError } from "./astGrep.js";
import { type Finding, formatFinding } from "./findings.js";
import { addedLines, gitRoot, resolveMergeBase } from "./gitDiff.js";
import { rustPostedit } from "./lang/rust/rustHook.js";
import { OverrideConfigError } from "./overrideDeclarations.js";
import { SeverityConfigError, severityRaiseArgs } from "./severity.js";
import { collectVerifyFindings } from "./verify.js";
import { verifyExcludeRe } from "./verifyExclude.js";

// Claude Code PostToolUse hook — port of defensive-errors hook-postedit.sh.
// Reads the hook JSON on stdin; scans the just-edited TypeScript file; silent
// unless there are findings. Error-tier findings on lines the edit changed
// emit {decision:"block"}; warnings attach as additionalContext.
//
// The changed-lines ladder (whole-file is the ONLY terminal fallback — when
// the changed lines cannot be computed the fallback is noise, never silence):
//   1. Write            -> whole file (Write replaces the file wholesale)
//   2. untracked file   -> whole file (every line is new)
//   3. merge-base found -> the changed lines vs merge-base(HEAD, base) — the
//                          only narrowing path; a local branch sitting at HEAD
//                          is rejected (committing would launder findings)
//   4. anything else    -> whole file
//
// In whole-file mode, structure findings (component size / one-per-file) are
// newness-tiered vs HEAD: a finding anchored on a line this working tree added
// is the agent's own doing and blocks; an inherited one only warns — a flat
// error tier would turn a one-line fix in a legacy 300-line component into a
// mandatory refactor.

interface HookInput {
  tool_name?: string;
  tool_input?: { file_path?: string };
}

const RUST_SUPPRESS = `False positive? Suppress that one lint on the item, with the reason:\n#[expect(<lint>, reason = "<why this is legitimate>")]`;

const SUPPRESS =
  "False positive? Suppress a specific finding with a justified comment on the line above it:\n// ast-grep-ignore: <rule-id> -- <why this is legitimate>\nThe scan honors it and will not re-flag that line.";

function readStdin(): string {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function isTracked(root: string, file: string): boolean {
  const res = spawnSync("git", ["-C", root, "ls-files", "--error-unmatch", "--", file], {
    encoding: "utf8",
  });
  return res.status === 0;
}

/** undefined = whole file (ladder rungs 1/2/4); a Set = rung 3's changed lines. */
function changedLines(
  tool: string,
  file: string,
  pathspecs?: readonly string[],
): Set<number> | undefined {
  if (tool === "Write") return undefined;
  const root = gitRoot(dirname(file));
  if (root === undefined) return undefined;
  if (!isTracked(root, file)) return undefined;
  const mb = resolveMergeBase(root);
  if (mb === undefined) return undefined;
  return addedLines(root, mb, file, pathspecs);
}

/** Lines this working tree added vs HEAD — the newness test for structure tiering. */
function newLines(file: string): Set<number> | undefined {
  const root = gitRoot(dirname(file));
  if (root === undefined) return undefined;
  if (!isTracked(root, file)) return undefined;
  return addedLines(root, "HEAD", file);
}

export function runHookPostedit(): number {
  let input: HookInput;
  try {
    input = JSON.parse(readStdin()) as HookInput;
  } catch {
    return 0;
  }
  const tool = input.tool_name ?? "";
  const file = input.tool_input?.file_path ?? "";
  if (tool !== "Edit" && tool !== "Write") return 0;
  const configDir = process.env.AGENT_CONFIG_DIR;
  if (configDir !== undefined && configDir !== "" && file.startsWith(`${configDir}/`)) return 0;
  const rust = file.endsWith(".rs");
  if (!rust && !file.endsWith(".ts") && !file.endsWith(".tsx")) return 0;
  // ast-grep-ignore: silent-default-return -- a hook fires on deletes/renames too; a vanished file has nothing to scan and hooks must never fail the edit (donor hook-postedit.sh line `[ -f "$FILE" ] || exit 0`)
  if (!existsSync(file)) return 0;
  if (rust) {
    // The repo's own sgconfig.yml rules apply to a .rs file as they do to a
    // .ts one; clippy and those rules report together.
    const own = repoRuleFindings(tool, file);
    return match(rustPostedit(tool, file))
      .with({ status: "skip" }, (res) => {
        if (res.note !== undefined) console.error(`guardrails hook-postedit: ${res.note}`);
        return emit(file, own, RUST_SUPPRESS);
      })
      .with({ status: "findings" }, (res) => emit(file, [...res.findings, ...own], RUST_SUPPRESS))
      .exhaustive();
  }

  // Honour the repo's `[verify] exclude` carve-out (vendored trees) the same
  // way verify-diff does — an edit inside a vendored copy is not gated.
  const repoRoot = gitRoot(dirname(file));
  if (
    repoRoot !== undefined &&
    verifyExcludeRe(repoRoot)?.test(relative(repoRoot, file)) === true
  ) {
    return 0;
  }

  // [severity] raises apply here too; a MISCONFIGURED table must not fail the
  // edit (hooks never block on their own defects) — the raise is skipped and
  // verify/verify-diff will fail loudly on the same config in CI.
  let severityArgs: string[] = [];
  try {
    severityArgs = severityRaiseArgs(repoRoot ?? dirname(file));
  } catch {
    severityArgs = [];
  }
  // The repo root, not the hook's cwd, is what decides which `sgconfig.yml`
  // adds repo-local rules — an agent editing a monorepo package is rarely
  // sitting at the root the config belongs to.
  let findings: Finding[];
  try {
    findings = collectVerifyFindings([file], severityArgs, repoRoot ?? dirname(file));
  } catch (err) {
    if (err instanceof AstGrepConfigError) {
      // Same self-defect rule as the [severity] table above: a repo config
      // ast-grep cannot load must not fail the edit. It is reported once here
      // and fails loudly in verify/verify-diff, which is where it gates.
      console.error(`guardrails hook-postedit: ${err.message}`);
      return 0;
    }
    throw err;
  }

  const lines = changedLines(tool, file);
  if (lines !== undefined) {
    // An EMPTY set is a real answer (a revert git already collapsed) — there
    // is nothing of the agent's to gate. Only failure to COMPUTE degrades.
    findings = findings.filter((f) => lines.has(f.line));
  } else {
    const fresh = newLines(file);
    findings = findings.map((f) =>
      f.source === "structure" && f.severity === "error" && !(fresh?.has(f.line) ?? true)
        ? { ...f, severity: "warning" as const }
        : f,
    );
  }

  return emit(file, findings, SUPPRESS);
}

/**
 * Findings from the repo's own sgconfig.yml on one non-TypeScript file, on the
 * lines the edit changed (all of them when that cannot be computed). Like every
 * hook defect, a config ast-grep cannot load is reported and never fails the
 * edit; verify and verify-diff fail loudly on it.
 */
function repoRuleFindings(tool: string, file: string): Finding[] {
  const root = gitRoot(dirname(file)) ?? dirname(file);
  try {
    if (verifyExcludeRe(root)?.test(relative(root, file)) === true) return [];
    const found = collectVerifyFindings([file], severityRaiseArgs(root), root, false);
    const lines = changedLines(tool, file, [file]);
    return lines === undefined ? found : found.filter((f) => lines.has(f.line));
  } catch (err) {
    if (
      err instanceof AstGrepConfigError ||
      err instanceof SeverityConfigError ||
      err instanceof OverrideConfigError
    ) {
      console.error(`guardrails hook-postedit: ${err.message}`);
      return [];
    }
    throw err;
  }
}

/** The hook's answer: block on error-tier findings, context for warnings, silence otherwise. */
function emit(file: string, findings: Finding[], suppress: string): number {
  if (findings.length === 0) return 0;

  const rendered = findings.map(formatFinding).join("\n").split("\n").slice(0, 60).join("\n");
  const base = file.split("/").pop() ?? file;

  if (findings.some((f) => f.severity === "error")) {
    console.log(
      JSON.stringify({
        decision: "block",
        reason: `guardrails scan found ERROR-tier violations in ${base}:\n\n${rendered}\n\nFix these before continuing. ${suppress}\nRule rationale: the defensive-errors and mobx-models skills; \`guardrails verify --help\`.`,
      }),
    );
  } else {
    console.log(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          additionalContext: `guardrails scan flagged warnings in ${base}:\n\n${rendered}\n\nAddress these or, if a finding is a false positive, suppress it. ${suppress}`,
        },
      }),
    );
  }
  return 0;
}
