import "./testIsolation.js";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { packageRoot } from "./packagePaths.js";

// `guardrails links` and the rule pack-readme-links of verify-diff, against a
// small site of the test's own: /ok opens, /gone is 404, /login asks for a
// sign-in, /moved leads to another host.

const CLI = join(packageRoot, "dist", "cli.js");
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    console.log(`  ok  links: ${name}`);
    return;
  }
  failed += 1;
  console.error(`FAIL links: ${name}${detail === "" ? "" : `\n  ${detail}`}`);
}

const roots: string[] = [];
function repo(npm: string, readme = "# a\n\nText.\n"): string {
  const root = mkdtempSync(join(tmpdir(), "guardrails-links-test-"));
  roots.push(root);
  const files = {
    "package.json": '{"private":true}',
    "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
    "tsconfig.json": "{}",
    ".agentvibes/project.toml": npm,
    "packages/a/package.json": '{"name":"@fixture/a","version":"1.0.0"}',
    "packages/a/README.md": readme,
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}
const readmeOf = (root: string): string => readFileSync(join(root, "packages/a/README.md"), "utf8");

interface Result {
  code: number;
  out: string;
}
// Not spawnSync: the site answers from this process.
function cli(cwd: string, ...args: string[]): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn("node", [CLI, ...args], { cwd });
    let out = "";
    const add = (d: unknown): void => {
      out += String(d);
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    child.on("close", (code) => resolve({ code: code ?? -1, out }));
  });
}

async function writing(site: string): Promise<void> {
  const root = repo(`[npm]\nvisibility = "public"\ndocs = "${site}/ok"\n`);
  const before = await cli(root, "links");
  check("a README without the links fails", before.code === 1, before.out);
  check("and names the rule", before.out.includes("pack-readme-links"), before.out);
  const wrote = await cli(root, "links", "--write");
  check("--write makes it pass", wrote.code === 0, wrote.out);
  const first = readmeOf(root);
  check("the block is under the title", /^# a\n\n<!-- guardrails:links/.test(first), first);
  check("the text stays", first.endsWith("-->\n\nText.\n"), first);
  await cli(root, "links", "--write");
  check("a second --write changes nothing", readmeOf(root) === first);

  const own = `[npm.packages."@fixture/a"]\ndocs = "${site}/ok?a"\npreview = "${site}/ok?b"\n`;
  const toml = join(root, ".agentvibes/project.toml");
  writeFileSync(toml, `${readFileSync(toml, "utf8")}${own}`);
  check("a changed address fails", (await cli(root, "links", "a")).code === 1);
  await cli(root, "links", "--write");
  const second = readmeOf(root);
  check("the package's own address wins", second.includes("ok?a") && second.includes("ok?b"));
  check("there is one block", second.split("<!-- guardrails:links").length === 2, second);

  writeFileSync(toml, '[npm]\nvisibility = "public"\n');
  check("a block without links is old", (await cli(root, "links")).code === 1);
  await cli(root, "links", "--write");
  check("--write removes it", readmeOf(root) === "# a\n\nText.\n", readmeOf(root));
}

async function addresses(site: string): Promise<void> {
  const run = async (visibility: string, url: string): Promise<Result> =>
    cli(repo(`[npm]\nvisibility = "${visibility}"\npreview = "${url}"\n`), "links", "--write");
  const [gone, login, privateLogin, moved, silent, bad] = await Promise.all([
    run("public", `${site}/gone`),
    run("public", `${site}/login`),
    run("private", `${site}/login`),
    run("public", `${site}/moved`),
    run("public", "https://no-such-site.invalid/"),
    run("public", "not an address"),
  ]);
  check("404 is a dead link", gone.code === 1 && gone.out.includes("answers 404"), gone.out);
  check("a sign-in is dead for a public package", login.code === 1, login.out);
  check("and fine for a private one", privateLogin.code === 0, privateLogin.out);
  check("another host is reported", moved.code === 1 && /another site/.test(moved.out), moved.out);
  check("no answer exits 2, not 0", silent.code === 2, silent.out);
  check("a wrong address exits 2", bad.code === 2 && bad.out.includes("preview"), bad.out);
}

/** The edit is in project.toml only; the README has no added line. */
async function diffRule(site: string): Promise<void> {
  const root = repo('[npm]\nvisibility = "public"\n');
  const git = (...args: string[]): void => {
    const id = ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null"];
    const r = spawnSync("git", ["-C", root, ...id, ...args], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
  };
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const clean = await cli(root, "verify-diff");
  check("verify-diff passes without links", clean.code === 0, clean.out);
  const toml = join(root, ".agentvibes/project.toml");
  writeFileSync(toml, `[npm]\nvisibility = "public"\ndocs = "${site}/ok"\n`);
  const stale = await cli(root, "verify-diff");
  const named = /packages\/a\/README\.md/.test(stale.out) && /pack-readme-links/.test(stale.out);
  check("verify-diff reports the old README", stale.code === 1 && named, stale.out);
  await cli(root, "links", "--write");
  const fixed = await cli(root, "verify-diff");
  check("and passes after --write", fixed.code === 0, fixed.out);
}

const server = createServer((req, res) => {
  const { port } = server.address() as AddressInfo;
  const path = (req.url ?? "").split("?")[0];
  const status = { "/ok": 200, "/login": 401, "/moved": 302 }[path ?? ""] ?? 404;
  res.writeHead(status, status === 302 ? { location: `http://localhost:${port}/ok` } : {});
  res.end();
});
await new Promise<void>((resolve) => {
  server.listen(0, "127.0.0.1", () => resolve());
});
try {
  const site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await Promise.all([writing(site), addresses(site), diffRule(site)]);
} finally {
  server.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
}
process.exit(failed === 0 ? 0 : 1);
