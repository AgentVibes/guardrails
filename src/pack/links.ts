import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type NpmConfig,
  NpmConfigError,
  type PackageLinks,
  packageConfig,
  packageLinks,
  readNpmConfig,
} from "./config.js";
import { inParallel } from "./exec.js";
import { type Pkg, publishablePackages, selectPackages, UnknownPackageError } from "./manifest.js";
import type { PackFinding } from "./rules.js";

// The links to a package's documentation and live preview. The addresses are
// written once, in [npm] of .agentvibes/project.toml; the README holds a block
// made from them, so an address that moves is changed in one place.

const START =
  "<!-- guardrails:links: from .agentvibes/project.toml, `guardrails links --write` -->";
const END = "<!-- /guardrails:links -->";
const BLOCK = /<!-- guardrails:links\b[^\n]*-->\n[\s\S]*?<!-- \/guardrails:links -->\n?/;
const TIMEOUT_MS = 15_000;
const PARALLEL = 6;

export class LinkCheckError extends Error {}

function blockFor(links: PackageLinks): string {
  const parts = [
    ...(links.docs === undefined ? [] : [`[Documentation](${links.docs})`]),
    ...(links.preview === undefined ? [] : [`[Live preview](${links.preview})`]),
  ];
  return parts.length === 0 ? "" : `${START}\n${parts.join(" · ")}\n${END}\n`;
}

/** The README with the block its links ask for: replaced in place, else put under the title. */
export function withLinks(readme: string, links: PackageLinks): string {
  const block = blockFor(links);
  if (BLOCK.test(readme)) {
    if (block !== "") return readme.replace(BLOCK, () => block);
    return readme.replace(new RegExp(`${BLOCK.source}\\n?`), "");
  }
  if (block === "") return readme;
  const title = /^# .*\n+/m.exec(readme);
  if (title === null) return `${block}\n${readme}`;
  const at = title.index + title[0].length;
  return `${readme.slice(0, at).trimEnd()}\n\n${block}\n${readme.slice(at)}`;
}

/** What is wrong with the README in `dir`, which is a package's folder or its unpacked tarball. */
export function readmeFindings(dir: string, links: PackageLinks): PackFinding[] {
  const path = join(dir, "README.md");
  const finding = (message: string): PackFinding[] => [{ rule: "pack-readme-links", message }];
  if (!existsSync(path)) {
    return blockFor(links) === "" ? [] : finding("no README.md to hold the links of [npm]");
  }
  const readme = readFileSync(path, "utf8");
  return withLinks(readme, links) === readme
    ? []
    : finding("README.md does not have the links of [npm]; run `guardrails links --write`");
}

async function answerOf(url: string): Promise<Response> {
  // A second try: one lost connection or a busy server is not a dead link.
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      await response.body?.cancel();
      if (attempt === 2 || (response.status < 500 && response.status !== 429)) return response;
    } catch (err) {
      if (attempt === 2) {
        const { cause, message } = err as Error;
        const why = cause instanceof Error ? cause.message : message;
        throw new LinkCheckError(`${url} did not answer: ${why}`);
      }
    }
    await sleep(1000);
  }
}

async function deadLink(url: string, isPublic: boolean): Promise<PackFinding[]> {
  const finding = (message: string): PackFinding[] => [{ rule: "pack-dead-link", message }];
  const { status, url: final } = await answerOf(url);
  // A private site may ask for a sign-in; the reader of a public package has no account.
  const asksSignIn = status === 401 || status === 403;
  if (status >= 400 && (isPublic || !asksSignIn)) return finding(`${url} answers ${status}`);
  return isPublic && new URL(final).host !== new URL(url).host
    ? finding(`${url} leads to another site, ${new URL(final).host}: moved, or behind a sign-in`)
    : [];
}

/** Opens every address once. Throws LinkCheckError when a site gives no answer at all. */
export async function deadLinkFindings(
  links: PackageLinks,
  visibility: NpmConfig["visibility"],
): Promise<PackFinding[]> {
  const urls = [...new Set([links.docs, links.preview])].filter((u) => u !== undefined);
  return (await Promise.all(urls.map((u) => deadLink(u, visibility === "public")))).flat();
}

interface LinksReport {
  name: string;
  docs: string | undefined;
  preview: string | undefined;
  written: boolean;
  findings: PackFinding[];
}

export interface LinksOptions {
  names: string[];
  json: boolean;
  /** Write the block into each README first. */
  write: boolean;
}

function writeLinks(pkg: Pkg, links: PackageLinks): boolean {
  const path = join(pkg.dir, "README.md");
  if (!existsSync(path)) return false;
  const before = readFileSync(path, "utf8");
  const after = withLinks(before, links);
  if (after !== before) writeFileSync(path, after);
  return after !== before;
}

function print(report: LinksReport): void {
  for (const f of report.findings) console.log(`error[${f.rule}]: ${report.name}: ${f.message}`);
  if (report.findings.length > 0) return;
  const has = report.docs !== undefined || report.preview !== undefined;
  const state = has ? "OK" : "no docs or preview in [npm]";
  console.log(
    `guardrails links: ${report.name}: ${state}${report.written ? " (README written)" : ""}`,
  );
}

/** `guardrails links [names…] [--write]`: the README blocks match [npm] and every address opens. */
export async function runLinks(opts: LinksOptions): Promise<number> {
  const root = process.cwd();
  try {
    const config = readNpmConfig(root);
    if (config === undefined)
      throw new NpmConfigError("no [npm] table in .agentvibes/project.toml");
    const chosen = selectPackages(publishablePackages(root), opts.names);
    const reports = await inParallel(chosen, PARALLEL, async (pkg): Promise<LinksReport> => {
      const { name } = pkg.manifest;
      const links = packageLinks(config, name);
      const written = opts.write && writeLinks(pkg, links);
      const found = [
        ...readmeFindings(pkg.dir, links),
        ...(await deadLinkFindings(links, config.visibility)),
      ];
      const { allow } = packageConfig(config, name);
      const findings = found.filter((f) => !(f.rule in allow));
      return { name, docs: links.docs, preview: links.preview, written, findings };
    });
    const ok = reports.every((r) => r.findings.length === 0);
    if (opts.json)
      console.log(JSON.stringify({ command: "links", ok, packages: reports }, null, 2));
    else reports.forEach(print);
    return ok ? 0 : 1;
  } catch (err) {
    const known = [NpmConfigError, LinkCheckError, UnknownPackageError];
    if (!known.some((type) => err instanceof type)) throw err;
    console.error(`guardrails links: ${(err as Error).message}`);
    return 2;
  }
}
