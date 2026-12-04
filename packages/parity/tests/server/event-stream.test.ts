import { appendFileSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eventTail, streamEvents } from "../../src/server/event-stream.ts";
import { parseEvents } from "../../src/timeline/compute.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const line = (type: string, i: number) =>
  `${JSON.stringify({ ts: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), type })}\n`;

/** Read SSE frames until `n` events arrived; returns their ids. */
async function readIds(
  url: string,
  n: number,
  headers: Record<string, string> = {},
  after?: () => void,
): Promise<number[]> {
  const ctrl = new AbortController();
  const res = await fetch(url, { headers, signal: ctrl.signal });
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const ids: number[] = [];
  let buf = "";
  let kicked = false;
  try {
    while (ids.length < n) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
      for (const m of buf.matchAll(/^id: (\d+)$/gm))
        if (!ids.includes(Number(m[1]))) ids.push(Number(m[1]));
      if (!kicked && after) {
        kicked = true;
        after();
      }
    }
  } finally {
    ctrl.abort();
  }
  return ids;
}

describe("event stream", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let file: string;
  let server: Server;
  let base: string;

  beforeEach(async () => {
    tmp = makeTmpDir();
    file = join(tmp.path, "events.jsonl");
    // Three events and a torn line: the torn one still takes a number.
    writeFileSync(file, `${line("a", 1)}${line("b", 2)}{"torn\n${line("c", 3)}`);
    server = createServer((req, res) => streamEvents(req, res, file));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/events`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    tmp.cleanup();
  });

  it("numbers lines the same way parseEvents does, torn lines included", () => {
    const parsed = parseEvents(`${line("a", 1)}${line("b", 2)}{"torn\n${line("c", 3)}`);
    expect(parsed.events.map((e) => e.seq)).toEqual([1, 2, 4]);
    const tailed = eventTail(file).read();
    expect(tailed.map(([s]) => s)).toEqual([1, 2, 3, 4]);
  });

  it("replays everything from the start with no cursor", async () => {
    const ids = await readIds(base, 4);
    expect(ids).toHaveLength(4);
    expect(ids).toEqual([1, 2, 3, 4]);
  });

  it("resumes after ?since and then tails new lines", async () => {
    const ids = await readIds(`${base}?since=2`, 3, {}, () => appendFileSync(file, line("d", 4)));
    expect(ids).toHaveLength(3);
    expect(ids).toEqual([3, 4, 5]);
  });

  it("Last-Event-ID (a reconnect) wins over ?since", async () => {
    const ids = await readIds(`${base}?since=1`, 1, { "last-event-id": "3" });
    expect(ids).toEqual([4]);
  });
});
