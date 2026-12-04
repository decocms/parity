/**
 * The one SSE stream over `events.jsonl`, served by the hub server (`parity hub` and `parity cockpit`).
 *
 * Each event goes out with `id: <seq>`, its line number in the file. A client that reconnects —
 * `EventSource` does so on its own, sending the last id as `Last-Event-ID` — or that opens the
 * stream after loading a backfill (`?since=<last seq>`) gets exactly the lines after its cursor.
 * Without the cursor the stream started at "now", so every reconnect and the gap between the
 * backfill fetch and the stream opening silently dropped events (ARTEX's broadcaster does the same
 * replay-then-tail; here the file is the broadcaster and the offset is the subscription).
 *
 * Replay and tail read the same byte offset sequentially, so nothing can fall between them.
 */
import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";

const PING_MS = 20_000;
const POLL_MS = 500;
/** Bytes read per poll; a larger backlog drains over the following polls. */
const CHUNK = 1 << 20;

/** The client's cursor: `Last-Event-ID` (a reconnect) wins over `?since=` (first open). 0 = from the start. */
export function streamCursor(req: IncomingMessage): number {
  const header = req.headers["last-event-id"];
  const fromHeader = Number(Array.isArray(header) ? header[0] : header);
  if (Number.isInteger(fromHeader) && fromHeader >= 0) return fromHeader;
  const since = Number(new URL(req.url ?? "/", "http://x").searchParams.get("since"));
  return Number.isInteger(since) && since >= 0 ? since : 0;
}

/**
 * A reader that turns appended bytes into `[seq, line]` pairs. Numbering counts non-empty lines,
 * torn ones included, exactly like `parseEvents` — the two must agree or a resumed client skips
 * or repeats a line.
 */
export function eventTail(file: string) {
  let offset = 0;
  let seq = 0;
  let carry = "";
  const size = () => {
    try {
      return statSync(file).size;
    } catch {
      return 0;
    }
  };
  return {
    /** New complete lines since the last call. */
    read(): Array<[number, string]> {
      const now = size();
      if (now < offset) {
        // Truncated or replaced: the old numbering means nothing now, start over.
        offset = 0;
        seq = 0;
        carry = "";
      }
      if (now === offset) return [];
      const out: Array<[number, string]> = [];
      const fd = openSync(file, "r");
      try {
        const buf = Buffer.alloc(Math.min(now - offset, CHUNK));
        const n = readSync(fd, buf, 0, buf.length, offset);
        offset += n;
        const lines = (carry + buf.subarray(0, n).toString("utf8")).split("\n");
        carry = lines.pop() ?? "";
        for (const l of lines) if (l.trim()) out.push([++seq, l]);
      } finally {
        closeSync(fd);
      }
      return out;
    },
  };
}

/** Serve `file` as SSE from the request's cursor: replay what is past it, then tail. */
export function streamEvents(
  req: IncomingMessage,
  res: ServerResponse,
  file: string,
  headers: Record<string, string> = {},
): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    ...headers,
  });
  res.write(": hello\n\n");
  const cursor = streamCursor(req);
  const tail = eventTail(file);
  const flush = () => {
    for (;;) {
      const lines = tail.read();
      if (!lines.length) return;
      for (const [seq, line] of lines) if (seq > cursor) res.write(`id: ${seq}\ndata: ${line}\n\n`);
    }
  };
  flush();
  const poll = setInterval(flush, POLL_MS);
  const beat = setInterval(() => res.write(": ping\n\n"), PING_MS);
  req.on("close", () => {
    clearInterval(poll);
    clearInterval(beat);
  });
}
