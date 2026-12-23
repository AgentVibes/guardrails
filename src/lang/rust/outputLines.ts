import { readSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

const CHUNK = 1 << 20;

/** The lines of an open file, from its start. One at a time: the whole text can be longer than a string may be. */
export function* outputLines(fd: number): Generator<string> {
  const buffer = Buffer.allocUnsafe(CHUNK);
  const decoder = new StringDecoder("utf8");
  let rest = "";
  let at = 0;
  for (let n = readSync(fd, buffer, 0, CHUNK, at); n > 0; n = readSync(fd, buffer, 0, CHUNK, at)) {
    at += n;
    const lines = (rest + decoder.write(buffer.subarray(0, n))).split("\n");
    rest = lines.pop() ?? "";
    yield* lines;
  }
  yield rest + decoder.end();
}
