// One read-only run may ask the same question of the tree several times: every
// language check lists the Cargo manifests, the override scan walks the sources
// once per language, and drift is judged for the report and again for wiring.
// Inside `sharedRun` each answer is read once. Outside it nothing is kept:
// `init`, the hooks and the tests change files and read them again.

let answers: Map<string, unknown> | undefined;

/** Runs `run` with shared answers. Only for synchronous code that writes nothing into the tree. */
export function sharedRun<T>(run: () => T): T {
  answers = new Map();
  try {
    return run();
  } finally {
    answers = undefined;
  }
}

/** `read()`, or what it answered earlier under `key` in this run. The answer must not be changed. */
export function once<T>(key: string, read: () => T): T {
  if (answers === undefined) return read();
  if (!answers.has(key)) answers.set(key, read());
  return answers.get(key) as T;
}
