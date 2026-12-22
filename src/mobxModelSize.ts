import { readFileSync } from "node:fs";
import type { Node } from "oxc-parser";
import type { AstGrepRow } from "./astGrep.js";
import type { Finding } from "./findings.js";
import { forEachChild, isKind, type NodeOf, type ParsedFile, parseFile } from "./oxcAst.js";

// `mobx-model-too-large`: a class that calls make(Auto)Observable and has more
// than 250 lines or more than 12 getters. ast-grep finds the classes (the
// `mobx-model-decl` marker rules) but cannot count, so the lines come from the
// marker's span, as for react-component-too-long, and the getters from the AST.
//
// Always a warning: a model can be one cohesive thing at 260 lines, so this is a
// prompt to look, and it never fails a run. `[severity]` cannot raise it either,
// because that table takes only ids from `rules/`.
//
// Measured 2026-12-22 on four apps that run guardrails (A: 355 .tsx files,
// B: 682, C: 184, D: 164): A 5 models,
// B 17, C 1, D 2.

export const MODEL_RULE = "mobx-model-too-large";

const MODEL_MARKERS = ["mobx-model-decl", "mobx-model-decl-tsx"];
const MAX_LINES = 250;
const MAX_GETTERS = 12;

type ClassNode = NodeOf<"ClassDeclaration">;

function classesIn(file: ParsedFile): ClassNode[] {
  const out: ClassNode[] = [];
  const visit = (node: Node): void => {
    if (isKind(node, "ClassDeclaration", "ClassExpression")) out.push(node);
    forEachChild(node, visit);
  };
  visit(file.program);
  return out;
}

/** The class a marker points at: it ends on the marker's last line and starts nearest its first. */
function classAt(file: ParsedFile, row: AstGrepRow): ClassNode | undefined {
  const endLine = row.startLine + row.spanLines - 1;
  const distance = (c: ClassNode): number => Math.abs(file.lineAt(c.start) - row.startLine);
  return classesIn(file)
    .filter((c) => file.lineAt(c.end) === endLine)
    .sort((a, b) => distance(a) - distance(b))[0];
}

/** Getters declared by the class itself; those of a class nested in it are not its own. */
function getterCount(cls: ClassNode): number {
  return cls.body.body.filter(
    (m) => isKind(m, "MethodDefinition", "TSAbstractMethodDefinition") && m.kind === "get",
  ).length;
}

function modelFinding(file: ParsedFile, row: AstGrepRow): Finding | undefined {
  const cls = classAt(file, row);
  // A file the parser cannot read still has its line count; only the getters are
  // unknown, and the message says so. A warning-only check must not end the run.
  const getters = cls === undefined ? undefined : getterCount(cls);
  if (row.spanLines <= MAX_LINES && (getters ?? 0) <= MAX_GETTERS) return undefined;
  return {
    rule: MODEL_RULE,
    severity: "warning",
    file: row.file,
    line: row.startLine,
    message: `${cls?.id?.name ?? "This class"} spans ${row.spanLines} lines and has ${getters ?? "an unknown number of"} getters (limits: ${MAX_LINES} lines, ${MAX_GETTERS} getters). Split it into smaller models by meaning, one per thing on screen; the parent only composes them and holds what they share.`,
    source: "structure",
  };
}

/** `rows` is a scan with the structure config; every other marker in it is ignored. */
export function mobxModelFindings(rows: AstGrepRow[]): Finding[] {
  const parsed = new Map<string, ParsedFile>();
  const findings: Finding[] = [];
  for (const row of rows) {
    if (!MODEL_MARKERS.includes(row.ruleId)) continue;
    const file = parsed.get(row.file) ?? parseFile(row.file, readFileSync(row.file, "utf8"));
    parsed.set(row.file, file);
    const finding = modelFinding(file, row);
    if (finding !== undefined) findings.push(finding);
  }
  return findings;
}
