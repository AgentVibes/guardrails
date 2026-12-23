import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { match } from "ts-pattern";
import {
  hasLanguage,
  type LanguageSet,
  languagesOrDetected,
  resolveLanguages,
} from "./lang/languages.js";
import { startRustToolReports } from "./lang/rust/rustTools.js";
import { OverrideConfigError } from "./overrideDeclarations.js";
import { collectOverrides, type OverrideReport } from "./overrides.js";
import { packageRoot, rulesDir, structureRulesDir } from "./packagePaths.js";
import { driftMessage, presetDrift } from "./presetDrift.js";
import { declaredRuleDirs } from "./repoRules.js";
import { sharedRun } from "./runCache.js";
import { hasNativeTypescriptSplit, readRootPackage } from "./tasks/resolveBinary.js";
import { scanToolchain, ToolchainConfigError, type ToolchainReport } from "./toolchain.js";
import { pinnedVersion, type ResolvedTool, tryResolveToolAsync } from "./toolResolve.js";
import { silentDepcruise, TS_SPLIT_NOTE } from "./typescriptChecks.js";
import { detectWiring, type WiringReport } from "./wiring.js";

interface ToolReport {
  found: boolean;
  version?: string;
  via?: "path" | "mise";
  pin?: string;
  hint?: string;
}

function reportTool(name: string, resolved: ResolvedTool | undefined): ToolReport {
  const pin = pinnedVersion(name);
  if (resolved === undefined) {
    return {
      found: false,
      ...(pin !== undefined ? { pin } : {}),
      hint: `mise use -g ${name}@${pin ?? "latest"}`,
    };
  }
  return {
    found: true,
    version: resolved.version,
    via: resolved.via,
    ...(pin !== undefined ? { pin } : {}),
  };
}

/**
 * Stable digest of every bundled rule file (canon + structure marker), so two
 * hosts can compare "which ruleset did your gate actually run" by one string.
 */
export function rulesetSha(): string {
  const hash = createHash("sha256");
  for (const dir of [rulesDir, structureRulesDir]) {
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".yml"))
      .sort();
    for (const f of files) {
      hash.update(f);
      hash.update("\0");
      hash.update(readFileSync(join(dir, f)));
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}

function discoverConfigs(cwd: string): Record<string, string> {
  const found: Record<string, string> = {};
  const sg = join(cwd, "sgconfig.yml");
  if (existsSync(sg)) {
    // Name the ruleDirs, not just the file. `verify` scans with this config IN
    // ADDITION to the canon, so what it lists is what the repo
    // adds on top — and a repo that thinks it has local rules can see here
    // whether the config actually declares the directory holding them.
    const dirs = declaredRuleDirs(sg);
    found["sgconfig.yml"] =
      dirs.length > 0 ? `present, ruleDirs: ${dirs.join(", ")}` : "present, no ruleDirs declared";
  } else {
    found["sgconfig.yml"] = "absent";
  }

  const biomePath = join(cwd, "biome.json");
  if (existsSync(biomePath)) {
    const extendsPreset = readFileSync(biomePath, "utf8").includes("@agentvibes/guardrails/biome");
    found["biome.json"] = extendsPreset
      ? "present, extends @agentvibes/guardrails/biome"
      : "present";
  } else {
    found["biome.json"] = "absent";
  }

  const tomlPath = join(cwd, ".agentvibes", "project.toml");
  if (existsSync(tomlPath)) {
    const hasStack = /^\[stack\]/m.test(readFileSync(tomlPath, "utf8"));
    found[".agentvibes/project.toml"] = hasStack ? "present, has [stack]" : "present, no [stack]";
  } else {
    found[".agentvibes/project.toml"] = "absent";
  }
  return found;
}

function typescriptSplitNote(root: string): { present: true; note: string } | { present: false } {
  const allDeps = readRootPackage(root)?.allDeps;
  return hasNativeTypescriptSplit(root, allDeps)
    ? { present: true, note: TS_SPLIT_NOTE }
    : { present: false };
}

type LanguagesRead = ({ status: "read" } & LanguageSet) | { status: "unreadable"; error: string };

function readLanguages(root: string): LanguagesRead {
  try {
    return { status: "read", ...resolveLanguages(root) };
  } catch (err) {
    if (err instanceof OverrideConfigError) return { status: "unreadable", error: err.message };
    throw err;
  }
}

type OverridesRead =
  | ({ status: "read" } & OverrideReport)
  | { status: "unreadable"; error: string };

/** The overrides inventory for doctor: reported, never gating (drift already gates a bad declaration file). */
function readOverrides(root: string): OverridesRead {
  try {
    return { status: "read", ...collectOverrides(root) };
  } catch (err) {
    if (err instanceof OverrideConfigError) return { status: "unreadable", error: err.message };
    throw err;
  }
}

type ToolchainRead =
  | ({ status: "read" } & ToolchainReport)
  | { status: "unreadable"; error: string };

function readToolchain(root: string): ToolchainRead {
  try {
    return { status: "read", ...scanToolchain(root) };
  } catch (err) {
    if (err instanceof ToolchainConfigError) return { status: "unreadable", error: err.message };
    throw err;
  }
}

/**
 * Starts every version question at once and returns how to read the answers.
 * They are the slow part of doctor, so the tree is read while they run.
 */
function startVersions(root: string, rust: boolean) {
  const astGrep = tryResolveToolAsync("ast-grep");
  const biome = tryResolveToolAsync("biome");
  const mise = tryResolveToolAsync("mise");
  const rustReports = rust ? startRustToolReports(root) : undefined;
  return async () => ({
    "ast-grep": reportTool("ast-grep", await astGrep),
    biome: reportTool("biome", await biome),
    mise: (await mise) !== undefined,
    ...(rustReports !== undefined ? { rust: await rustReports() } : {}),
  });
}

/** Everything doctor reads from the tree; the version questions are started here too. */
function readRepo(root: string) {
  const version = (
    JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { version: string }
  ).version;
  const languages = readLanguages(root);
  // A malformed [languages] table is reported and fails doctor; the rest of
  // the report runs on what detection finds.
  const enabled = languagesOrDetected(root);
  const typescript = hasLanguage(enabled, "typescript");
  const rust = hasLanguage(enabled, "rust");
  const versions = startVersions(root, rust);
  const overrides = readOverrides(root);
  const toolchain = readToolchain(root);
  const toolchainIssues = match(toolchain)
    .with({ status: "read" }, (t) => t.findings.length + t.withoutReason)
    .with({ status: "unreadable" }, () => 1)
    .exhaustive();
  // Wiring (wiring.ts) is a report: it never changes doctor's exit code.
  const rawWiring = detectWiring(
    root,
    match(overrides)
      .with({ status: "read" }, (r) => r)
      .with({ status: "unreadable" }, () => undefined)
      .exhaustive(),
  );
  const wiring: WiringReport =
    toolchainIssues > 0 && rawWiring.state === "on"
      ? { ...rawWiring, state: "partial" }
      : rawWiring;
  const result = {
    command: "doctor",
    package: { name: "@agentvibes/guardrails", version, root: packageRoot },
    node: process.version,
    languages,
    // Filled in after the await; named here to keep its place in the report.
    tools: undefined,
    rulesetSha: rulesetSha(),
    typescriptSplit: typescript ? typescriptSplitNote(root) : { present: false as const },
    // A check that passes without checking anything: always an error, whatever
    // [toolchain] says.
    silentDepcruise: { findings: silentDepcruise(root) },
    configDiscovery: discoverConfigs(root),
    // Preset drift: reported and gated in every repo, the same
    // rule `verify` applies.
    presetDrift: { findings: typescript ? presetDrift(root) : [] },
    overrides,
    toolchain,
    wiring,
  };
  return { result, versions, typescript, toolchainIssues };
}

export async function runDoctor(json: boolean, root: string = process.cwd()): Promise<number> {
  const { result: tree, versions, typescript, toolchainIssues } = sharedRun(() => readRepo(root));
  const result = { ...tree, tools: await versions() };
  const { version } = result.package;
  const { languages, toolchain: toolchainRead } = result;

  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`@agentvibes/guardrails ${version} (${packageRoot})`);
    console.log(`node       ${result.node}`);
    for (const name of ["ast-grep", "biome"] as const) {
      const t = result.tools[name];
      console.log(
        t.found
          ? `${name.padEnd(10)} ${t.version} (via ${t.via}${t.pin !== undefined ? `, pin ${t.pin}` : ""})`
          : `${name.padEnd(10)} MISSING — install: ${t.hint}`,
      );
    }
    console.log(`mise       ${result.tools.mise ? "present" : "absent"}`);
    for (const [name, t] of Object.entries(result.tools.rust ?? {})) {
      console.log(
        t.found ? `${name.padEnd(10)} ${t.version}` : `${name.padEnd(10)} MISSING — ${t.hint}`,
      );
    }
    printLanguages(languages);
    console.log(`ruleset    sha256:${result.rulesetSha.slice(0, 16)}…`);
    if (result.typescriptSplit.present) console.log(`typescript    ${result.typescriptSplit.note}`);
    for (const f of result.silentDepcruise.findings) console.log(`ERROR         ${f.detail}`);
    console.log(`config discovery in ${root}:`);
    for (const [k, v] of Object.entries(result.configDiscovery)) {
      console.log(`  ${k.padEnd(28)} ${v}`);
    }
    if (result.presetDrift.findings.length === 0) {
      console.log("biome preset  no drift");
    } else {
      console.log("biome preset  DRIFT");
      for (const f of result.presetDrift.findings) console.log(`  ${f.detail}`);
    }
    printOverrides(result.overrides);
    printToolchain(result.toolchain);
    printWiring(result.wiring, toolchainIssues);
  }
  // The tools a language needs are required only when that language is enabled.
  const tsFound = !typescript || (result.tools["ast-grep"].found && result.tools.biome.found);
  const rustFound = Object.values(result.tools.rust ?? {}).every((t) => t.found);
  const allFound = tsFound && rustFound && languages.status === "read";
  const drifted = result.presetDrift.findings.length > 0;
  const toolchainFailed = match(toolchainRead)
    .with({ status: "unreadable" }, () => true)
    .with(
      { status: "read" },
      (t) => t.severity === "error" && (t.findings.length > 0 || t.withoutReason > 0),
    )
    .exhaustive();
  if (drifted && !json)
    console.error(`guardrails doctor: ${driftMessage(result.presetDrift.findings)}`);
  const depcruiseSilent = result.silentDepcruise.findings.length > 0;
  if (depcruiseSilent && !json) {
    console.error("guardrails doctor: ERROR — dependency-cruiser checks nothing (see above)");
  }
  if (toolchainFailed && !json) {
    const summary = match(toolchainRead)
      .with({ status: "unreadable" }, (t) => t.error)
      .with({ status: "read" }, (t) =>
        [
          ...t.findings.map((f) => `${f.where}: ${f.detail}`),
          ...t.allowed
            .filter((a) => !a.hasReason)
            .map((a) => `[[toolchain.allow]] "${a.tool}" has no reason`),
        ].join("; "),
      )
      .exhaustive();
    console.error(`guardrails doctor: toolchain error — ${summary}`);
  }
  return allFound && !drifted && !toolchainFailed && !depcruiseSilent ? 0 : 1;
}

function printLanguages(read: LanguagesRead): void {
  match(read)
    .with({ status: "unreadable" }, (r) => console.log(`languages     UNREADABLE — ${r.error}`))
    .with({ status: "read" }, (r) => {
      console.log(`languages     ${r.languages.join(", ")} (${r.source})`);
      for (const e of r.evidence) console.log(`  ${e}`);
    })
    .exhaustive();
}

function printOverrides(read: OverridesRead): void {
  match(read)
    .with({ status: "unreadable" }, (r) => console.log(`overrides     UNREADABLE — ${r.error}`))
    .with({ status: "read" }, (r) => {
      const missing = r.overrides.filter((o) => o.reason.status === "missing");
      console.log(`overrides     ${r.overrides.length}, ${missing.length} without a reason`);
      const SHOWN = 20;
      for (const f of r.findings.slice(0, SHOWN)) console.log(`  ${f.rule}: ${f.message}`);
      if (r.findings.length > SHOWN) {
        console.log(
          `  … ${r.findings.length - SHOWN} more: guardrails doctor --json lists every one`,
        );
      }
    })
    .exhaustive();
}

function printToolchain(read: ToolchainRead): void {
  match(read)
    .with({ status: "unreadable" }, (r) => console.log(`toolchain     UNREADABLE — ${r.error}`))
    .with({ status: "read" }, (r) => {
      if (r.severity === "off") {
        console.log("toolchain     off");
        return;
      }
      console.log(
        `toolchain     ${r.severity} — ${r.findings.length} finding(s), ${r.allowed.length} allowed (${r.withoutReason} without a reason)`,
      );
      for (const f of r.findings) console.log(`  ${f.kind.padEnd(14)} ${f.where} — ${f.detail}`);
      for (const a of r.allowed.filter((x) => !x.hasReason)) {
        console.log(
          `  override-without-reason  [[toolchain.allow]] tool = "${a.tool}" has no reason`,
        );
      }
    })
    .exhaustive();
}

function printWiring(w: WiringReport, toolchainIssues: number): void {
  console.log(`wiring        ${w.state.toUpperCase()}`);
  for (const c of w.checks) {
    console.log(`  ${c.status === "pass" ? "ok  " : "MISS"} ${c.id.padEnd(20)} ${c.detail}`);
    if (c.hint !== undefined) console.log(`       ${"".padEnd(20)} ${c.hint}`);
  }
  match(w.overrides)
    .with({ status: "counted" }, (o) => {
      if (o.total > 0) console.log(`  (${o.total} override(s) of the canon keep it from ON)`);
    })
    .with({ status: "unreadable" }, (o) => console.log(`  overrides unreadable: ${o.error}`))
    .exhaustive();
  if (toolchainIssues > 0) {
    console.log(`  (${toolchainIssues} toolchain finding(s) keep it from ON)`);
  }
}
