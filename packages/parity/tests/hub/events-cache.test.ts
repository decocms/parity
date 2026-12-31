import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// Bytes asked of the log by positional reads: how the test tells "read the tail" from "read it all".
const io = vi.hoisted(() => ({ bytes: 0 }));
vi.mock("node:fs", async (orig) => {
  const m = (await orig()) as typeof import("node:fs");
  const readSync = ((fd: number, buf: Uint8Array, off: number, len: number, pos: number) => {
    io.bytes += len;
    return m.readSync(fd, buf, off, len, pos);
  }) as typeof m.readSync;
  return { ...m, default: { ...m, readSync }, readSync };
});

const { readEvents, readEventsOrThrow } = await import("../../src/hub/data.ts");
const { parseEvents } = await import("../../src/timeline/compute.ts");

const T0 = Date.parse("2026-11-18T12:00:00Z");
const ev = (i: number, extra: Record<string, unknown> = {}) =>
  `${JSON.stringify({ ts: new Date(T0 + i * 1000).toISOString(), type: "work", i, ...extra })}\n`;
const many = (from: number, n: number) =>
  Array.from({ length: n }, (_, k) => ev(from + k)).join("");

let tmp: ReturnType<typeof makeTmpDir>;
let log: string;
beforeEach(() => {
  tmp = makeTmpDir("events-cache-");
  log = join(tmp.path, "events.jsonl");
});
afterEach(() => tmp.cleanup());

/** What a whole read of the file says today: the cache must never answer anything else. */
const whole = () => parseEvents(readFileSync(log, "utf8")).events;

describe("readEvents' cache of events.jsonl", () => {
  it("answers what a whole read answers across appends, and reads only the appended bytes", () => {
    writeFileSync(log, many(0, 20_000));
    expect(readEvents(tmp.path)).toHaveLength(20_000);
    appendFileSync(log, ev(20_000));
    io.bytes = 0;
    const got = readEvents(tmp.path);
    expect(got).toHaveLength(20_001);
    expect(got).toEqual(whole());
    expect(got.at(-1)?.seq).toBe(20_001);
    // The two 4 KB windows that prove the prefix unchanged, plus the new line: not the 1 MB file.
    expect(io.bytes).toBeGreaterThan(0);
    expect(io.bytes).toBeLessThan(statSync(log).size / 10);
  });

  it("leaves a torn last line out until it is whole, then numbers it as a whole read does", () => {
    writeFileSync(log, many(0, 3));
    const line = ev(3);
    appendFileSync(log, line.slice(0, 20));
    expect(readEvents(tmp.path)).toEqual(whole());
    expect(readEvents(tmp.path)).toHaveLength(3);
    appendFileSync(log, line.slice(20) + ev(4));
    const got = readEvents(tmp.path);
    expect(got.map((e) => e.i)).toEqual([0, 1, 2, 3, 4]);
    expect(got).toEqual(whole());
  });

  it("keeps a last line with no newline (a hand-written log), and goes on once it gets one", () => {
    writeFileSync(log, many(0, 2) + ev(2).trimEnd());
    expect(readEvents(tmp.path).map((e) => e.i)).toEqual([0, 1, 2]);
    appendFileSync(log, `\n${ev(3)}`);
    expect(readEvents(tmp.path)).toEqual(whole());
    expect(readEvents(tmp.path)).toHaveLength(4);
  });

  it("reads a truncated log again from the start", () => {
    writeFileSync(log, many(0, 50));
    expect(readEvents(tmp.path)).toHaveLength(50);
    writeFileSync(log, many(100, 5));
    expect(readEvents(tmp.path).map((e) => e.i)).toEqual([100, 101, 102, 103, 104]);
  });

  it("reads a log rewritten in place to a longer one again, never as the old one plus a tail", () => {
    writeFileSync(log, many(0, 50));
    expect(readEvents(tmp.path)).toHaveLength(50);
    // Same inode, larger: only the bytes say it is not an append.
    writeFileSync(log, many(500, 80));
    const got = readEvents(tmp.path);
    expect(got).toHaveLength(80);
    expect(got[0]?.i).toBe(500);
    expect(got).toEqual(whole());
  });

  it("reads a log replaced by a rename (another inode) again", () => {
    writeFileSync(log, many(0, 10));
    expect(readEvents(tmp.path)).toHaveLength(10);
    const next = join(tmp.path, "next.jsonl");
    writeFileSync(next, many(0, 9) + ev(9, { other: true }) + ev(10));
    renameSync(next, log);
    const got = readEvents(tmp.path);
    expect(got).toHaveLength(11);
    expect(got[9]?.other).toBe(true);
  });

  it("sees a rewrite to the same size inside one mtime tick", () => {
    writeFileSync(log, many(0, 10) + ev(10, { v: "a" }));
    const { atime, mtime } = statSync(log);
    expect(readEvents(tmp.path).at(-1)?.v).toBe("a");
    writeFileSync(log, many(0, 10) + ev(10, { v: "b" }));
    utimesSync(log, atime, mtime);
    expect(readEvents(tmp.path).at(-1)?.v).toBe("b");
  });

  it("sorts appended events older than the newest one where a whole read puts them", () => {
    writeFileSync(log, many(10, 5));
    expect(readEvents(tmp.path)).toHaveLength(5);
    appendFileSync(log, ev(3) + ev(20) + ev(12));
    const got = readEvents(tmp.path);
    expect(got.map((e) => e.i)).toEqual([3, 10, 11, 12, 12, 13, 14, 20]);
    expect(got).toEqual(whole());
  });

  it("hands out a copy: a caller that sorts or empties its array changes nothing for the next", () => {
    writeFileSync(log, many(0, 5));
    readEvents(tmp.path).length = 0;
    readEvents(tmp.path).reverse();
    expect(readEvents(tmp.path).map((e) => e.i)).toEqual([0, 1, 2, 3, 4]);
  });

  it("says nothing of a deleted log, and the strict reader says empty only while its folder exists", () => {
    writeFileSync(log, many(0, 5));
    expect(readEvents(tmp.path)).toHaveLength(5);
    rmSync(log);
    expect(readEvents(tmp.path)).toEqual([]);
    expect(readEventsOrThrow(tmp.path)).toEqual([]);
    expect(() => readEventsOrThrow(join(tmp.path, "gone"))).toThrow();
  });

  it("keeps the strict reader strict: an unreadable log throws, it is not an empty one", () => {
    writeFileSync(log, many(0, 2));
    expect(readEventsOrThrow(tmp.path)).toHaveLength(2);
    rmSync(log);
    // A directory where the log should be: it exists and cannot be read.
    mkdirSync(log);
    expect(() => readEventsOrThrow(tmp.path)).toThrow();
    expect(readEvents(tmp.path)).toEqual([]);
  });
});
