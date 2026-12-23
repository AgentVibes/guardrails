import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize, sep } from "node:path";
import { match } from "ts-pattern";
import { z } from "zod";
import type { Finding, Region } from "../../findings.js";
import type { CargoSelection, CargoTarget } from "./cargoConfig.js";
import { outputLines } from "./outputLines.js";

// Findings from `cargo clippy --message-format=json` and `cargo fmt --check`.
//
// Clippy runs with `-- --cap-lints warn`. Without the cap, one deny-level
// lint in a crate fails that crate's build and cargo never checks the crates
// that depend on it, even with --keep-going: their findings would be missing
// and the count would look smaller than it is. With the cap, every crate is
// checked; the original level is still in the message's notes ("requested on
// the command line with `-D …`", "`#[deny(…)]` on by default"), and is kept
// in the finding's message.
//
// For the gate (verify, verify-diff, hooks) every lint finding is ERROR
// tier: the canon runs clippy with -D warnings, so a warning fails the build
// exactly like a deny. Snapshot observes rather than gates, so it records
// each finding at the level clippy itself gave it (severity "clippy-level"):
// a warn-level lint is a warning there.
//
// Anything that is not a lint finding (a compile error E0308, a manifest
// that cargo cannot load, a missing toolchain, a timeout) makes the result
// `unavailable` with the reason. It is never "zero findings".

/**
 * A Rust finding with what only the Rust checks need. `Finding` has no
 * column; the dedupe keys need one, so two identical lints on one line stay
 * two findings while one lint seen by two cargo runs (host and wasm32, say)
 * stays one. rustFindings.ts drops the column before reporting. rustfmt
 * findings have no column (0). The crate and the macro tell which attribute
 * hides a finding (rustHidden.ts).
 */
export type RustFinding = Finding & {
  column: number;
  /** Absolute paths of the root files (`src/lib.rs`) of the crates it was found in. */
  crateRoots: string[];
  /** Absolute paths of the Cargo.toml of the packages it was found in. */
  manifests: string[];
  /** Its place is code that a macro wrote. */
  fromMacro: boolean;
};

/** The `Finding` without the internal fields. */
export function withoutColumn(f: RustFinding): Finding {
  const {
    column: _column,
    crateRoots: _crateRoots,
    manifests: _manifests,
    fromMacro: _fromMacro,
    ...finding
  } = f;
  return finding;
}

/** One key per distinct finding: rule, file, line, column and message. */
export function rustFindingKey(f: RustFinding): string {
  return `${f.rule}\0${f.file}\0${f.line}\0${f.column}\0${f.message}`;
}

/** One finding that two crates have, such as a file both take in with `#[path]`. */
export function foundAgain(a: RustFinding, b: RustFinding): RustFinding {
  return {
    ...b,
    crateRoots: [...new Set([...a.crateRoots, ...b.crateRoots])],
    manifests: [...new Set([...a.manifests, ...b.manifests])],
  };
}

/** rustc's columns are already 1-based code points with an exclusive end. */
function regionOf(s: z.infer<typeof Span>): Region | undefined {
  if (s.line_end === undefined || s.column_end === undefined) return undefined;
  return {
    startLine: s.line_start,
    startColumn: s.column_start,
    endLine: s.line_end,
    endColumn: s.column_end,
  };
}

export type CargoResult =
  | { status: "ran"; findings: RustFinding[] }
  | { status: "unavailable"; reason: string };

const Span = z
  .object({
    file_name: z.string(),
    line_start: z.number(),
    column_start: z.number(),
    // Optional: a compiler that leaves them out must not cost us the finding.
    line_end: z.number().optional(),
    column_end: z.number().optional(),
    is_primary: z.boolean(),
    expansion: z.unknown().optional(),
    text: z.array(z.object({ text: z.string() }).loose()).default([]),
  })
  .loose();

interface Diagnostic {
  message: string;
  level: string;
  code: { code: string } | null;
  spans: z.infer<typeof Span>[];
  children: Diagnostic[];
}

const DiagnosticSchema: z.ZodType<Diagnostic> = z.lazy(() =>
  z
    .object({
      message: z.string(),
      level: z.string(),
      code: z.object({ code: z.string() }).loose().nullable().default(null),
      spans: z.array(Span).default([]),
      children: z.array(DiagnosticSchema).default([]),
    })
    .loose(),
);

const CompilerMessage = z
  .object({
    reason: z.literal("compiler-message"),
    manifest_path: z.string().default(""),
    target: z.object({ src_path: z.string() }).loose().optional(),
    message: DiagnosticSchema,
  })
  .loose();

const AnyLine = z.object({ reason: z.string() }).loose();

/** A lint code (`clippy::unwrap_used`, `unused_variables`), as opposed to a compiler error code (`E0308`). */
export function isLintCode(code: string): boolean {
  return /^clippy::[a-z0-9_]+$/.test(code) || /^[a-z][a-z0-9_]*$/.test(code);
}

/** The level the repo's configuration gave the lint, before `--cap-lints warn` lowered it. */
export function originalLevel(d: Diagnostic): "deny" | "warn" {
  for (const c of d.children) {
    if (/`-[DF]\s/.test(c.message) || /#\[(?:deny|forbid)\(/.test(c.message)) return "deny";
    if (/lint level is defined here/.test(c.message)) {
      const text = c.spans.flatMap((s) => s.text.map((t) => t.text)).join(" ");
      if (/\b(?:deny|forbid)\s*\(/.test(text)) return "deny";
    }
  }
  return d.level === "error" ? "deny" : "warn";
}

function under(root: string, file: string): boolean {
  return file === root || file.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Findings from clippy's JSON lines. `cargoRoot` resolves relative span paths;
 * spans outside `repoRoot` (dependencies, the standard library) are dropped.
 * Paths are absolute. A compile error makes the whole result unavailable.
 */
export type ClippySeverity = "canon" | "clippy-level";

export function parseClippyJson(
  output: string | Iterable<string>,
  cargoRoot: string,
  repoRoot: string,
  severity: ClippySeverity = "canon",
): CargoResult {
  const findings = new Map<string, RustFinding>();
  const errors: string[] = [];
  for (const line of typeof output === "string" ? output.split("\n") : output) {
    if (!line.startsWith("{")) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      // ast-grep-ignore: catch-empty -- cargo interleaves non-JSON lines (build-script output) with the JSON stream; they carry no findings
      continue;
    }
    if (!AnyLine.safeParse(raw).success) continue;
    const parsed = CompilerMessage.safeParse(raw);
    if (!parsed.success) continue;
    const d = parsed.data.message;
    const code = d.code?.code;
    const primary = d.spans.find((s) => s.is_primary) ?? d.spans[0];
    const at =
      primary === undefined
        ? undefined
        : {
            file: normalize(
              isAbsolute(primary.file_name)
                ? primary.file_name
                : join(cargoRoot, primary.file_name),
            ),
            line: primary.line_start,
            column: primary.column_start,
            region: regionOf(primary),
          };
    if (code !== undefined && isLintCode(code)) {
      if (at === undefined || !under(repoRoot, at.file)) continue;
      const level = originalLevel(d);
      const canon = severity === "canon";
      const f: RustFinding = {
        rule: code,
        severity: canon || level === "deny" ? "error" : "warning",
        file: at.file,
        line: at.line,
        column: at.column,
        message: `${d.message} (${code} is ${match({ level, canon })
          .with({ level: "deny" }, () => "deny")
          .with({ level: "warn", canon: true }, () => "warn, denied by -D warnings")
          .with({ level: "warn", canon: false }, () => "warn")
          .exhaustive()})`,
        source: code.startsWith("clippy::") ? "clippy" : "rustc",
        region: at.region,
        crateRoots: [],
        manifests: [],
        fromMacro: primary?.expansion !== undefined && primary.expansion !== null,
      };
      // --all-targets checks a lib twice (lib, lib test): the same finding twice.
      const same = findings.get(rustFindingKey(f));
      const crate = parsed.data.target?.src_path;
      f.crateRoots = crate === undefined ? [] : [crate];
      f.manifests = [parsed.data.manifest_path];
      findings.set(rustFindingKey(f), same === undefined ? f : foundAgain(same, f));
      continue;
    }
    if (d.level === "error" || d.level === "error: internal compiler error") {
      // "aborting due to …" and "could not compile …" summaries have no span.
      if (at === undefined) continue;
      errors.push(`${code ?? "error"}: ${d.message} at ${at.file}:${at.line}`);
    }
  }
  if (errors.length > 0) {
    return {
      status: "unavailable",
      reason: `the build failed (${errors.length} compile error(s)); first: ${errors[0]}`,
    };
  }
  return { status: "ran", findings: [...findings.values()] };
}

/**
 * rustfmt's `--check` output: `Diff in <file>:<line>:` headers followed by a
 * unified diff. One finding per run of changed lines, at the first original
 * line it touches, so the diff ratchet can match it to an added line.
 */
export function parseFmtCheck(output: string): Finding[] {
  const out: Finding[] = [];
  let file: string | undefined;
  let line = 0;
  let inRun = false;
  for (const text of output.split("\n")) {
    const header = /^Diff in (.+):(\d+):\s*$/.exec(text);
    if (header !== null && header[1] !== undefined) {
      file = header[1];
      line = Number(header[2]);
      inRun = false;
      continue;
    }
    if (file === undefined) continue;
    const changed = text.startsWith("-") || text.startsWith("+");
    if (changed && !inRun) {
      out.push({
        rule: "rustfmt",
        severity: "error",
        file,
        line,
        message: "not formatted as rustfmt would (run cargo fmt)",
        source: "rustfmt",
      });
    }
    inRun = changed;
    // Original-file lines are the context and removed ones.
    if (text.startsWith(" ") || text.startsWith("-")) line++;
  }
  return out;
}

export interface CargoOptions {
  /** `--workspace [--exclude …]` or `-p …`. */
  selection: CargoSelection;
  /** `--target <triple>`, or the host. */
  target: CargoTarget;
  /** How a lint finding's severity is set (see the top of this file). */
  severity: ClippySeverity;
  timeoutMs: number | undefined;
  /** Extra environment (CARGO_TARGET_DIR for runs that must not write into the repo). */
  env?: Record<string, string> | undefined;
  /** `--locked`: fail rather than write Cargo.lock. */
  locked?: boolean | undefined;
  /** Lints that report whatever level the source gives them. */
  forceWarn?: readonly string[] | undefined;
}

function lastLines(text: string, n: number): string {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(
      (l) =>
        l !== "" &&
        !/^(?:Compiling|Checking|Blocking|Finished|Running|Updating|Downloaded|Downloading|Locking|Adding)\b/.test(
          l,
        ),
    )
    .slice(-n)
    .join(" / ");
}

function spawnCargo(
  cwd: string,
  args: string[],
  opts: CargoOptions,
  /** An open file for the output, which is then not in `stdout`. */
  output?: number,
):
  | { status: "done"; code: number; stdout: string; stderr: string }
  | { status: "failed"; reason: string } {
  // The caller's environment is passed through whole: RUSTC_WRAPPER (sccache),
  // CARGO_TARGET_DIR and the toolchain selection are the repo's, not ours.
  const res = spawnSync("cargo", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", output ?? "pipe", "pipe"],
    maxBuffer: 512 * 1024 * 1024,
    env: { ...process.env, ...opts.env },
    ...(opts.timeoutMs === undefined
      ? {}
      : { timeout: opts.timeoutMs, killSignal: "SIGKILL" as const }),
  });
  if (res.error !== undefined) {
    const code = (res.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { status: "failed", reason: "cargo is not on PATH" };
    if (code === "ETIMEDOUT")
      return {
        status: "failed",
        reason: `cargo ${args[0]} timed out after ${Math.round((opts.timeoutMs ?? 0) / 1000)}s`,
      };
    return { status: "failed", reason: `cargo ${args[0]}: ${res.error.message}` };
  }
  if (res.signal !== null)
    return { status: "failed", reason: `cargo ${args[0]} was killed by ${res.signal}` };
  return { status: "done", code: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr };
}

/** The selection and target as cargo arguments: `--workspace --exclude web`, `-p web --target wasm32-…`. */
export function selectionArgs(selection: CargoSelection, target: CargoTarget): string[] {
  const pick = match(selection)
    .with({ kind: "workspace" }, (s) => [
      "--workspace",
      ...s.exclude.flatMap((n) => ["--exclude", n]),
    ])
    .with({ kind: "packages" }, (s) => s.names.flatMap((n) => ["-p", n]))
    .exhaustive();
  const triple = match(target)
    .with({ kind: "host" }, () => [])
    .with({ kind: "triple" }, (t) => ["--target", t.triple])
    .exhaustive();
  return [...pick, ...triple];
}

export function runClippy(cargoRoot: string, repoRoot: string, opts: CargoOptions): CargoResult {
  const forced = opts.forceWarn ?? [];
  const args = [
    "clippy",
    ...selectionArgs(opts.selection, opts.target),
    // Forced lints would report on path dependencies outside the selection too.
    ...(forced.length > 0 ? ["--no-deps"] : []),
    "--all-targets",
    "--message-format=json",
    "--keep-going",
    ...(opts.locked === true ? ["--locked"] : []),
    "--",
    "--cap-lints",
    "warn",
    ...forced.flatMap((lint) => ["--force-warn", lint]),
  ];
  // Through a file: with forced lints a large workspace prints more than a buffer holds.
  const dir = mkdtempSync(join(tmpdir(), "guardrails-clippy-"));
  const fd = openSync(join(dir, "messages.jsonl"), "w+");
  try {
    return clippyResult(spawnCargo(cargoRoot, args, opts, fd), outputLines(fd), {
      cargoRoot,
      repoRoot,
      severity: opts.severity,
    });
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}

function clippyResult(
  ran: ReturnType<typeof spawnCargo>,
  lines: Iterable<string>,
  at: { cargoRoot: string; repoRoot: string; severity: ClippySeverity },
): CargoResult {
  return match(ran)
    .with({ status: "failed" }, (r): CargoResult => ({ status: "unavailable", reason: r.reason }))
    .with(
      { status: "done" },
      (res): CargoResult =>
        match(parseClippyJson(lines, at.cargoRoot, at.repoRoot, at.severity))
          .with({ status: "unavailable" }, (p) => p)
          .with(
            { status: "ran" },
            (p): CargoResult =>
              // With lints capped at warn, a non-zero exit is never "lints fired":
              // the manifest, the lock file, the toolchain or a build script failed.
              res.code === 0
                ? p
                : {
                    status: "unavailable",
                    reason: `cargo clippy exited ${res.code}: ${lastLines(res.stderr, 3) || "no message"}`,
                  },
          )
          .exhaustive(),
    )
    .exhaustive();
}

export function runFmtCheck(cargoRoot: string, opts: CargoOptions): CargoResult {
  // rustfmt colours the diff whenever TERM is set, even into a pipe, and
  // parseFmtCheck then finds no changed line: unformatted code read as "could not run".
  const args = ["fmt", "--all", "--check", "--", "--color=never"];
  return match(spawnCargo(cargoRoot, args, opts))
    .with({ status: "failed" }, (r): CargoResult => ({ status: "unavailable", reason: r.reason }))
    .with({ status: "done" }, (res): CargoResult => {
      const findings: RustFinding[] =
        res.code === 0
          ? []
          : parseFmtCheck(res.stdout).map((f) => ({
              ...f,
              column: 0,
              crateRoots: [],
              manifests: [],
              fromMacro: false,
            }));
      // Exit 1 with diffs and a quiet stderr is "not formatted"; anything else
      // (a parse error, rustfmt missing) means the check did not run.
      return res.code === 0 || (findings.length > 0 && res.stderr.trim() === "")
        ? { status: "ran", findings }
        : {
            status: "unavailable",
            reason: `cargo fmt --check exited ${res.code}: ${lastLines(res.stderr, 3) || "no message"}`,
          };
    })
    .exhaustive();
}
