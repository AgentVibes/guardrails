import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { match } from "ts-pattern";
import type { CheckoutState } from "./checkoutState.js";
import { type Finding, type Severity, toolOf } from "./findings.js";
import type { LanguageId } from "./lang/languages.js";
import type { Override } from "./overrides.js";
import type { RunScope } from "./record/runRecord.js";
import { codeAt, type SourceFile, SRCROOT, sourceReader } from "./sarifSource.js";

// One `verify` run as SARIF 2.1.0
// (https://docs.oasis-open.org/sarif/sarif/v2.1.0/sarif-v2.1.0.html).
//
// The results are exactly the findings `--json` lists. What SARIF has no field
// for (how much was scanned, which checks could not run, the overrides) is in
// the run's `properties.guardrails`.

/** The versioned name of our fingerprint: a change to its recipe needs a new version. */
export const FINGERPRINT = "guardrailsFinding/v1";

export interface SarifInput {
  version: string;
  checkout: CheckoutState;
  cwd: string;
  scope: RunScope;
  targets: string[];
  languages: LanguageId[];
  findings: Finding[];
  overrides: Override[];
  unavailable: { language: LanguageId; reason: string }[];
  /** Why nothing was scanned. */
  failure: string | undefined;
  startedAt: Date;
  endedAt: Date;
  exitCode: number;
}

function level(severity: Severity): "error" | "warning" | "note" {
  return match(severity)
    .with("error", () => "error" as const)
    .with("warning", () => "warning" as const)
    .with("info", "hint", () => "note" as const)
    .exhaustive();
}

function byPlace(a: Finding, b: Finding): number {
  return a.line - b.line || (a.region?.startColumn ?? 0) - (b.region?.startColumn ?? 0);
}

/**
 * What a finding is about, as text. A config entry has no line, so its message
 * stands in: up to the dash, which leaves out the reason, and without the entry's
 * number, which changes when another entry is removed.
 */
function subject(f: Finding, source: SourceFile): string {
  const text =
    f.line < 1
      ? (f.message.split(" — ")[0] ?? "").replace(/\[\d+\]|#\d+/g, "")
      : (source.lines[f.line - 1] ?? "");
  return text.trim().replace(/\s+/g, " ");
}

/**
 * Recognises a finding after lines move: rule, file, the text of its line and
 * its number among identical ones. Not the line number, and not the message,
 * which for the size rules contains a line count.
 */
function fingerprints(
  findings: readonly Finding[],
  read: (file: string) => SourceFile,
): Map<Finding, string> {
  const seen = new Map<string, number>();
  const out = new Map<Finding, string>();
  for (const f of [...findings].sort(byPlace)) {
    const source = read(f.file);
    const key = [f.rule, source.location.uri, subject(f, source)].join("\0");
    const ordinal = seen.get(key) ?? 0;
    seen.set(key, ordinal + 1);
    out.set(f, createHash("sha256").update(`${key}\0${ordinal}`).digest("hex"));
  }
  return out;
}

function provenance(c: CheckoutState): object {
  if (c.repositoryUri === undefined) return {};
  return {
    versionControlProvenance: [
      {
        repositoryUri: c.repositoryUri,
        ...(c.commit === undefined ? {} : { revisionId: c.commit }),
        ...(c.branch === undefined ? {} : { branch: c.branch }),
        mappedTo: { uriBaseId: SRCROOT },
      },
    ],
  };
}

/** Per language, so that "not measured" can never be read as "no findings". */
function checks(input: SarifInput): object[] {
  return input.languages.map((language) => {
    const reasons = [
      ...(input.failure === undefined ? [] : [input.failure]),
      ...input.unavailable.filter((u) => u.language === language).map((u) => u.reason),
    ];
    return reasons.length === 0
      ? { language, status: "measured" }
      : { language, status: "unavailable", reasons };
  });
}

function invocation(input: SarifInput): object {
  const notRun = [
    ...(input.failure === undefined ? [] : [input.failure]),
    ...input.unavailable.map((u) => `${u.language} could not be checked: ${u.reason}`),
  ];
  return {
    executionSuccessful: notRun.length === 0,
    exitCode: input.exitCode,
    startTimeUtc: input.startedAt.toISOString(),
    endTimeUtc: input.endedAt.toISOString(),
    workingDirectory: { uri: pathToFileURL(`${input.cwd}/`).href },
    toolExecutionNotifications: notRun.map((text) => ({ level: "error", message: { text } })),
  };
}

export function sarifLog(input: SarifInput): object {
  const read = sourceReader(input.checkout.root, input.cwd);
  const prints = fingerprints(input.findings, read);
  const rules = [...new Set(input.findings.map((f) => f.rule))].sort();
  const ruleIndex = new Map(rules.map((id, i) => [id, i]));
  const files = [...new Set(input.findings.map((f) => read(f.file)))];
  const artifactIndex = new Map(files.map((s, i) => [s, i]));

  const results = input.findings.map((f) => {
    const source = read(f.file);
    const { excerpt, ...code } = codeAt(source, f);
    return {
      ruleId: f.rule,
      ruleIndex: ruleIndex.get(f.rule),
      level: level(f.severity),
      message: { text: f.message },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { ...source.location, index: artifactIndex.get(source) },
            ...code,
          },
        },
      ],
      partialFingerprints: { [FINGERPRINT]: prints.get(f) },
      properties: { tool: toolOf(f.source), ...(excerpt === undefined ? {} : { excerpt }) },
    };
  });

  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "guardrails",
            version: input.version,
            informationUri: "https://github.com/AgentVibes/guardrails",
            rules: rules.map((id) => ({ id })),
          },
        },
        columnKind: "unicodeCodePoints",
        originalUriBaseIds: { [SRCROOT]: { uri: pathToFileURL(`${input.checkout.root}/`).href } },
        ...provenance(input.checkout),
        invocations: [invocation(input)],
        artifacts: files.map((s) => ({
          location: s.location,
          ...(s.sha256 === undefined ? {} : { hashes: { "sha-256": s.sha256 } }),
        })),
        // A run that never began its analysis has no results, not zero (§3.14.23).
        ...(input.failure === undefined ? { results } : {}),
        properties: {
          guardrails: {
            checkout: input.checkout,
            scope: input.scope,
            targets: input.targets,
            checks: checks(input),
            overrides: input.overrides.map((o) => ({
              ...o,
              file: read(o.file).location.uri,
              reason: o.reason.status === "given" ? o.reason.text : null,
            })),
            // The findings a comment hides are not in `results`: the tools drop
            // them before we see them. A reader must not take that for "none".
            suppressedFindings: "not-collected",
          },
        },
      },
    ],
  };
}
