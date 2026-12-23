import { startCommand } from "../../versionCommand.js";

// doctor's view of the Rust toolchain: cargo, clippy and rustfmt as the repo
// would run them. They run in the repo root, so a rust-toolchain.toml there
// picks the toolchain exactly as `cargo clippy` in CI would.

export type RustToolReport = { found: true; version: string } | { found: false; hint: string };

const TOOLS = {
  cargo: { args: ["--version"], hint: "install Rust: mise use -g rust@latest" },
  clippy: { args: ["clippy", "--version"], hint: "rustup component add clippy" },
  rustfmt: { args: ["fmt", "--version"], hint: "rustup component add rustfmt" },
} as const;

export type RustToolName = keyof typeof TOOLS;
export const RUST_TOOLS = Object.keys(TOOLS) as RustToolName[];

interface Asked {
  report: RustToolReport;
  timedOut: boolean;
}

/** Starts the question now; calling the result reads the answer. */
function ask(root: string, name: RustToolName): () => Promise<Asked> {
  const tool = TOOLS[name];
  const started = startCommand("cargo", tool.args, root);
  return async () => {
    const res = await started.answer(60_000);
    const timedOut = res.error?.endsWith("ETIMEDOUT") === true;
    const out = res.stdout.trim();
    if (res.error !== undefined || res.status !== 0 || out === "") {
      const why = res.error ?? res.stderr.trim().split("\n")[0] ?? "";
      const hint = why === "" ? tool.hint : `${tool.hint} (${why})`;
      return { report: { found: false, hint }, timedOut };
    }
    return { report: { found: true, version: out.split("\n")[0] ?? out }, timedOut };
  };
}

/**
 * Asks all the tools at once. One that fails is asked again alone: rustup may
 * install the repo's toolchain on first use, and installs at the same time can
 * collide.
 */
export function startRustToolReports(
  root: string,
): () => Promise<Record<RustToolName, RustToolReport>> {
  const asked = RUST_TOOLS.map((name) => ({ name, read: ask(root, name) }));
  return async () => {
    const first = await Promise.all(
      asked.map(async ({ name, read }) => ({ name, ...(await read()) })),
    );
    const reports: [RustToolName, RustToolReport][] = [];
    for (const { name, report, timedOut } of first) {
      const last = report.found || timedOut ? report : (await ask(root, name)()).report;
      reports.push([name, last]);
    }
    return Object.fromEntries(reports) as Record<RustToolName, RustToolReport>;
  };
}
