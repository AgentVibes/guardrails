import { spawn } from "node:child_process";

// A `--version` question that does not block, so several can be asked at once.
// The answer reads like spawnSync's, including the text of its errors, which
// doctor prints.

export interface CommandAnswer {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

/** A started command. `answer` may be called any time later; `timeoutMs` counts from that call. */
export interface StartedCommand {
  answer(timeoutMs?: number): Promise<CommandAnswer>;
}

export function startCommand(cmd: string, args: readonly string[], cwd?: string): StartedCommand {
  const failed = (code: string): string => `spawnSync ${cmd} ${code}`;
  let stdout = "";
  let stderr = "";
  // Unset when the command could not be started; `done` is then answered already.
  let kill: (() => void) | undefined;
  const done = new Promise<CommandAnswer>((resolve) => {
    const onError = (err: NodeJS.ErrnoException): void =>
      resolve({ status: null, stdout, stderr, error: failed(err.code ?? err.message) });
    try {
      const child = spawn(cmd, [...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
      kill = () => {
        child.kill();
        resolve({ status: null, stdout, stderr, error: failed("ETIMEDOUT") });
        // A grandchild can keep the pipes open after the child is gone.
        child.stdout.destroy();
        child.stderr.destroy();
      };
      child.stdout.setEncoding("utf8").on("data", (text: string) => {
        stdout += text;
      });
      child.stderr.setEncoding("utf8").on("data", (text: string) => {
        stderr += text;
      });
      child.on("error", onError);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    } catch (err) {
      onError(err as NodeJS.ErrnoException);
    }
  });
  return {
    async answer(timeoutMs) {
      if (timeoutMs === undefined) return done;
      // Armed only now: the caller may have been busy since the start, and a
      // timer set then would fire before the finished child had been read.
      const timer = setTimeout(() => kill?.(), timeoutMs);
      try {
        return await done;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
