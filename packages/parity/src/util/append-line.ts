import { closeSync, fstatSync, ftruncateSync, openSync, readSync, writeSync } from "node:fs";

/** How far back a torn tail is looked for: a line of the logs this guards is a few KB at most. */
const TAIL_MAX = 1 << 20;

/**
 * Append whole lines to a JSONL file whose last write may have been cut by a kill (SIGKILL, power, a laptop's lid).
 * Every writer ends its line with "\n", so a file that does not end with one ends in a dead writer's fragment. Appended
 * to as is, the next line is glued to it and is lost too. A fragment that parses is somebody's whole line written
 * without the newline (by hand): it is kept and ended. One that does not parse was never a record, and left in place
 * it reads later as a damaged line in the middle, which `questions.jsonl`'s reader must refuse (it may be a question a
 * person wrote by hand): it is cut back to the last whole line here, where it is still provably a cut write.
 */
export function appendLines(file: string, text: string, mode?: number): void {
  const fd = openSync(file, "a+", mode);
  try {
    const { size } = fstatSync(fd);
    let lead = "";
    if (size) {
      const n = Math.min(size, TAIL_MAX);
      const buf = Buffer.alloc(n);
      readSync(fd, buf, 0, n, size - n);
      if (buf[n - 1] !== 0x0a) {
        const nl = buf.lastIndexOf(0x0a);
        const tail = buf.subarray(nl + 1).toString("utf8");
        let whole = true;
        try {
          JSON.parse(tail);
        } catch {
          whole = false;
        }
        // No newline in the window and no parse: a fragment longer than any line, or a file that is not JSONL. Leave it.
        if (whole || (nl < 0 && n < size)) lead = "\n";
        else ftruncateSync(fd, size - n + nl + 1);
      }
    }
    writeSync(fd, lead + text);
  } finally {
    closeSync(fd);
  }
}
