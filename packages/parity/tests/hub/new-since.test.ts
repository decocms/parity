import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bridgeSource, httpSource, useSource } from "../../../cockpit/src/lib/api.ts";
import { loadNewEvents } from "../../../cockpit/src/lib/hub.ts";
import { SETUP_STEPS, setupSteps } from "../../../cockpit/src/lib/home.ts";
import { type NewSince, newSince } from "../../src/hub/data.ts";
import { eventWindow } from "../../src/hub/event-window.ts";
import { STEP_ENDS } from "../../src/hub/run-router.ts";
import { hubTools } from "../../src/hub/tools.ts";
import { eventTail } from "../../src/server/event-stream.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let file: string;
beforeEach(() => {
  tmp = makeTmpDir();
  file = join(tmp.path, "events.jsonl");
});
afterEach(() => tmp.cleanup());

/** Times go backwards now and then, as they do with several writers: the order is the file's. */
const ev = (i: number, log = "a") =>
  `${JSON.stringify({ ts: new Date(Date.UTC(2026, 0, 1, 0, 0, i % 7 === 0 ? i - 5 : i)).toISOString(), type: "commit", log, i })}\n`;
const range = (from: number, to: number, log?: string) =>
  Array.from({ length: to - from + 1 }, (_, k) => ev(from + k, log)).join("");
const seqs = (r: { items: Array<{ seq?: number }> }) => r.items.map((e) => e.seq);

/** Follow the cursor to the end; every page is bounded. */
function drain(since: number | undefined, mark: string | undefined, limit: number) {
  const items: NewSince["items"] = [];
  let r = newSince(tmp.path, { since, mark, limit });
  for (let pages = 0; ; pages++) {
    expect(pages).toBeLessThan(200);
    items.push(...r.items);
    if (!r.more) return { ...r, items };
    r = newSince(tmp.path, { since: r.next, mark: r.mark ?? undefined, limit });
    expect(r.reset).toBe(false);
  }
}

describe("newSince", () => {
  // Good lines, a torn one, a blank one (no number), valid JSON that is no event, and one with no time.
  const mixed = () =>
    `${range(1, 9)}{"torn\n\n${range(10, 14)}[1,2]\n{"type":"x"}\n${range(15, 20)}`;

  it("cursor N gives exactly the items after N, for every N and page size, with the numbers the stream gives them", () => {
    writeFileSync(file, mixed());
    const isEvent = (l: string) => {
      try {
        return typeof JSON.parse(l).ts === "string";
      } catch {
        return false;
      }
    };
    const stream = eventTail(file).read();
    const all = stream.filter(([, l]) => isEvent(l)).map(([s]) => s);
    expect(stream).toHaveLength(23);
    expect(all).toHaveLength(20);
    let checked = 0;
    for (let n = 0; n <= stream.length; n++) {
      for (const limit of [1, 2, 3, 7, 1000]) {
        const r = drain(n, undefined, limit);
        expect(seqs(r), `since ${n}, limit ${limit}`).toEqual(all.filter((s) => s > n));
        expect(r).toMatchObject({ next: stream.length, reset: false });
        checked++;
      }
    }
    expect(checked).toBe(24 * 5);
  });

  it("the backfill carries the cursor: nothing is lost or repeated while the log grows", () => {
    writeFileSync(file, mixed());
    const first = newSince(tmp.path);
    expect(first).toMatchObject({ next: 23, more: false, skipped: 3 });
    const got = [...seqs(first)];
    let at = first;
    for (let i = 21; i <= 60; i++) {
      appendFileSync(file, i % 9 === 0 ? "not json\n" : ev(i));
      if (i % 4 && i !== 60) continue;
      at = newSince(tmp.path, { since: at.next, mark: at.mark ?? undefined });
      expect(at.reset).toBe(false);
      got.push(...seqs(at));
    }
    expect(got).toHaveLength(20 + 40 - 4);
    expect(new Set(got).size).toBe(got.length);
    expect(newSince(tmp.path, { since: at.next, mark: at.mark ?? undefined })).toMatchObject({
      items: [],
      next: 63,
      more: false,
      reset: false,
    });
  });

  it("a step that ended before the window is still a step that ended", () => {
    const at = (i: number, type: string, more = {}) => JSON.stringify({ ts: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), type, ...more });
    const steps = SETUP_STEPS.map((s, i) => at(i, s.end, { status: s.done[0] }));
    const work = Array.from({ length: 3200 }, (_, i) => at(100 + i, i % 2 ? "port-end" : "span-start"));
    writeFileSync(file, `${[...steps, ...work].join("\n")}\n`);
    const { items, next } = newSince(tmp.path);
    expect(next).toBe(steps.length + 3200);
    // The step records, and of the work only the newest 3000.
    expect(items).toHaveLength(steps.length + 3000);
    const shown = setupSteps(items as never, true, "porting").filter((s) => s.id !== "build");
    expect(shown.length).toBeGreaterThan(5);
    expect(shown.map((s) => s.state)).toEqual(shown.map(() => "done"));
    // Every step's end is a record the window keeps, whatever step is added later.
    const ends = Object.values(STEP_ENDS).map((s) => ({ type: s.event }));
    expect(ends.length).toBeGreaterThan(8);
    expect(eventWindow(ends, 0)).toEqual(ends);
    expect(eventWindow([{ type: "port-end" }, { type: "agent-start" }], 0)).toEqual([]);
  });

  it("a page of corrupt lines is empty, says so, and moves on", () => {
    writeFileSync(file, `x\ny\n${ev(1)}`);
    expect(newSince(tmp.path, { since: 0, limit: 2 })).toMatchObject({
      items: [],
      next: 2,
      more: true,
      skipped: 2,
    });
  });

  it("leaves a line that is still being written for the next call", () => {
    const l = ev(3);
    writeFileSync(file, range(1, 2) + l.slice(0, 20));
    const r = newSince(tmp.path, { since: 1 });
    expect(seqs(r)).toEqual([2]);
    expect(r.next).toBe(2);
    appendFileSync(file, l.slice(20));
    expect(seqs(newSince(tmp.path, { since: r.next, mark: r.mark ?? undefined }))).toEqual([3]);
  });

  it("starts over, and says so, when the log was replaced or cut, whatever its length is now", () => {
    writeFileSync(file, range(1, 20));
    const marks = Array.from(
      { length: 20 },
      (_, k) => newSince(tmp.path, { since: k, limit: 1 }).mark as string,
    );
    expect(new Set(marks).size).toBe(20);
    const logs = {
      shorter: range(1, 4, "b"),
      same: range(1, 20, "b"),
      longer: range(1, 45, "b"),
      "cut at the head": range(8, 30),
    };
    for (const [name, text] of Object.entries(logs)) {
      writeFileSync(file, text);
      const total = text.trim().split("\n").length;
      for (let n = 1; n <= 20; n++) {
        const start = newSince(tmp.path, { since: n, mark: marks[n - 1], limit: 6 });
        expect(start.reset, `${name}, cursor ${n}`).toBe(true);
        const rest = start.more ? seqs(drain(start.next, start.mark ?? undefined, 6)) : [];
        expect([...seqs(start), ...rest], `${name}, cursor ${n}`).toEqual(
          Array.from({ length: total }, (_, k) => k + 1),
        );
      }
    }
    // Cut at the tail and written on: a cursor in the part that stayed is still good.
    writeFileSync(file, range(1, 10) + range(1, 15, "b"));
    for (let n = 1; n <= 20; n++)
      expect(newSince(tmp.path, { since: n, mark: marks[n - 1] }).reset, `cursor ${n}`).toBe(
        n > 10,
      );
  });

  it("no log yet is empty; a log that went away is a reset; a migration that is not there is an error", () => {
    expect(newSince(tmp.path)).toEqual({
      items: [],
      next: 0,
      mark: null,
      reset: false,
      more: false,
      skipped: 0,
    });
    writeFileSync(file, range(1, 3));
    const r = newSince(tmp.path);
    rmSync(file);
    expect(newSince(tmp.path, { since: r.next, mark: r.mark ?? undefined })).toMatchObject({
      items: [],
      next: 0,
      reset: true,
    });
    expect(() => newSince(join(tmp.path, "gone"), { since: 0 })).toThrow(/ENOENT/);
  });
});

describe("the MCP App's poll", () => {
  afterEach(() => useSource(httpSource));

  it("holds exactly the log across pages, appends, a replaced log and a call that fails", async () => {
    const tools = hubTools({ planDir: tmp.path, output: tmp.path }, "mcp");
    let down = false;
    let calls = 0;
    useSource(
      bridgeSource(
        async (_m, p) => {
          const { name, arguments: a } = p as { name: string; arguments: Record<string, unknown> };
          calls++;
          if (down) return { isError: true, content: [{ type: "text", text: "EACCES" }] };
          return tools.find((t) => t.name === name)?.handler(a);
        },
        () => null,
      ),
    );
    let held: unknown[] = [];
    let cursor: Parameters<typeof loadNewEvents>[0];
    const poll = async () => {
      const r = await loadNewEvents(cursor);
      if (!r) return false;
      held = r.replace ? r.items : [...held, ...r.items];
      cursor = r.cursor;
      return true;
    };
    const disk = () =>
      readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((l, i) => ({ ...JSON.parse(l), seq: i + 1 }));
    writeFileSync(file, `${ev(1)}${ev(2)}`);
    expect(await poll()).toBe(true);
    expect(held).toEqual(disk());
    appendFileSync(file, range(3, 1300)); // three pages
    calls = 0;
    await poll();
    expect(calls).toBe(3);
    expect(held).toHaveLength(1300);
    expect(held).toEqual(disk());
    down = true;
    appendFileSync(file, ev(1301));
    expect(await poll()).toBe(false);
    down = false;
    await poll();
    expect(held).toEqual(disk());
    writeFileSync(file, range(1, 1400, "b"));
    await poll();
    expect(held).toHaveLength(1400);
    expect(held).toEqual(disk());
  });
});
