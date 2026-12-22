import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { type Node, parseSync } from "oxc-parser";
import { match, P } from "ts-pattern";
import { forEachChild } from "../oxcAst.js";

// What the packed files import, read from the syntax tree. A regular expression
// also finds imports inside strings: a package that ships example code as text
// was reported as missing a dependency it never loads.

const LANGS: [RegExp, "dts" | "tsx" | "ts" | "jsx"][] = [
  [/\.d\.[cm]?ts$/, "dts"],
  [/\.tsx$/, "tsx"],
  [/\.[cm]?ts$/, "ts"],
  [/\.[cm]?jsx?$/, "jsx"],
];

export const isCodeFile = (file: string): boolean => LANGS.some(([re]) => re.test(file));
export const isTypesFile = (file: string): boolean => /\.d\.[cm]?ts$/.test(file);

/** The npm package of an import, or undefined for a relative, `#internal` or Node one. */
export function packageOf(specifier: string): string | undefined {
  if (/^[./#]/.test(specifier) || isBuiltin(specifier) || /^[a-z]+:/.test(specifier)) {
    return undefined;
  }
  return specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");
}

function literalOf(node: unknown): string | undefined {
  return match(node)
    .with({ type: "Literal", value: P.string }, (n) => n.value)
    .with({ type: "TSLiteralType", literal: P.select() }, (n) => literalOf(n))
    .otherwise(() => undefined);
}

function specifierOf(node: Node): string | undefined {
  return match(node)
    .with(
      { type: "ImportDeclaration" },
      { type: "ExportNamedDeclaration" },
      { type: "ExportAllDeclaration" },
      { type: "ImportExpression" },
      { type: "TSImportType" },
      (n) => literalOf(n.source),
    )
    .with({ type: "TSExternalModuleReference" }, (n) => literalOf(n.expression))
    .with({ type: "CallExpression", callee: { type: "Identifier", name: "require" } }, (n) =>
      literalOf(n.arguments[0]),
    )
    .otherwise(() => undefined);
}

export interface FileImports {
  packages: Set<string>;
  /** The first syntax error; the imports of such a file are not known. */
  error?: string;
}

export function importsOf(file: string): FileImports {
  const text = readFileSync(file, "utf8");
  const lang = LANGS.find(([re]) => re.test(file))?.[1] ?? "jsx";
  const { program, errors } = parseSync(file, text, { lang });
  const packages = new Set<string>();
  const add = (specifier: string | undefined): void => {
    const name = specifier === undefined ? undefined : packageOf(specifier);
    if (name !== undefined) packages.add(name);
  };
  const visit = (node: Node): void => {
    add(specifierOf(node));
    forEachChild(node, visit);
  };
  visit(program);
  for (const m of text.matchAll(/^\/\/\/\s*<reference\s+types="([^"]+)"/gm)) {
    if (m[1] !== "node") add(m[1]);
  }
  const error = errors[0]?.message;
  return error === undefined ? { packages } : { packages, error };
}
