import { describe, expect, it } from "vitest";
import { activityRows, byDay, holdRows } from "../../../cockpit/src/lib/activity.ts";
import type { HubEvent } from "../../../cockpit/src/lib/hub.ts";

/** Local time, as the screen groups by the reader's day. */
const at = (day: number, h: number, m = 0) => new Date(2026, 0, day, h, m).toISOString();
const log: HubEvent[] = [
  {
    seq: 1,
    ts: at(1, 9),
    type: "agent-start",
    id: "a",
    agent: "parity:porter",
    task: "port Header",
  },
  { seq: 2, ts: at(1, 23, 59), type: "ref-read", path: "x.md" },
  { seq: 3, ts: at(2, 0, 1), type: "ref-read", path: "x.md" },
  { seq: 4, ts: at(2, 9), type: "commit", message: "feat: header" },
];
const more: HubEvent[] = [
  { seq: 5, ts: at(2, 10), type: "agent-stop", id: "a", ok: true },
  { seq: 6, ts: at(2, 11), type: "commit", message: "feat: footer" },
  { seq: 7, ts: at(2, 12), type: "decision", surface: "hero", decision: "as-is" },
];
const seqs = (rows: Array<{ seq: number }>) => rows.map((r) => r.seq);

describe("the timeline", () => {
  it("groups by local day, and a repeat does not fold across midnight", () => {
    const days = byDay(activityRows(log, true));
    expect(days.map((d) => seqs(d.rows))).toEqual([
      [4, 3],
      [2, 1],
    ]);
  });

  it("holds what arrives below the reader's mark, and counts items, not events", () => {
    const before = activityRows(log, true);
    const after = activityRows([...log, ...more], true);
    const h = holdRows(after, 4, 7);
    // The stop ends a row already listed: not a new item, and the row says so in place.
    expect(h.waiting).toBe(2);
    expect(h.shown.map((r) => r.key)).toEqual(before.map((r) => r.key));
    expect(h.shown.at(-1)?.result?.ok).toBe(true);
    expect(seqs(holdRows(after, null, 7).shown)).toEqual([7, 6, 4, 3, 2, 1]);
  });

  it("counts only what passes the filter", () => {
    const commits = activityRows([...log, ...more], true).filter((r) => r.type === "commit");
    expect(holdRows(commits, 4, 7)).toMatchObject({ waiting: 1, shown: [{ seq: 4 }] });
  });

  it("does not hold a log that restarted, nor a list with nothing in it to read", () => {
    const rows = activityRows(log, true);
    expect(holdRows(rows, 900, 4)).toEqual({ shown: rows, waiting: 0 });
    const only = activityRows(more, true).filter((r) => r.type === "decision");
    expect(holdRows(only, 4, 7)).toEqual({ shown: only, waiting: 0 });
  });

  it("keeps a row's key when the oldest events fall off the capped feed", () => {
    const keys = activityRows(log, true).map((r) => r.key);
    expect(activityRows(log.slice(1), true).map((r) => r.key)).toEqual(keys.slice(0, 3));
  });
});
