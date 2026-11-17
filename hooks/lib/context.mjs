// Size of the main thread's context, read from its transcript: the input side
// (input + cache read + cache creation tokens) of the LAST assistant message.
// Only the tail of the file is read; transcripts reach tens of MB.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";

const TAIL = 1024 * 1024;

export function contextFromTranscriptText(text) {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l || !l.includes('"usage"')) continue;
    try {
      const o = JSON.parse(l);
      const u = o?.type === "assistant" ? o.message?.usage : null;
      if (u && typeof u === "object") {
        const n = (v) => (Number.isFinite(v) ? v : 0);
        return n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens);
      }
    } catch {
      /* a cut first line of the tail, or a foreign line */
    }
  }
  return null;
}

/** null = unreadable or no assistant message with usage: "unknown", never 0. */
export function lastContextTokens(path) {
  if (!path) return null;
  let fd;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const len = Math.min(size, TAIL);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return contextFromTranscriptText(buf.toString("utf8"));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
