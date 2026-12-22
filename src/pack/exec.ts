import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";

export interface RunResult {
  ok: boolean;
  stdout: string;
  output: string;
}

/** Runs a program to its end; the checks of one package wait on the network, so they overlap. */
export function run(cmd: string, args: string[], cwd: string): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let output = "";
    child.stdout.on("data", (d) => {
      stdout += String(d);
      output += String(d);
    });
    child.stderr.on("data", (d) => {
      output += String(d);
    });
    child.on("error", (err) => resolve({ ok: false, stdout, output: err.message }));
    child.on("close", (code, signal) =>
      resolve({
        ok: code === 0,
        stdout,
        output: `${stripVTControlCharacters(output)}${code === 0 ? "" : `\n(${cmd}: ${signal ?? `exit ${code}`})`}`,
      }),
    );
  });
}

/** Maps over the items with at most `limit` at a time; results keep the order of the items. */
export async function inParallel<T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  const queue = [...items.entries()];
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      results[next[0]] = await work(next[1]);
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}

/** node_modules/.bin of the package, then of every folder above it up to the repository. */
export function localBin(name: string, from: string): string | undefined {
  const bin = join(from, "node_modules", ".bin", name);
  if (existsSync(bin)) return bin;
  const parent = dirname(from);
  return parent === from ? undefined : localBin(name, parent);
}
