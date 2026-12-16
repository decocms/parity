import { describe, expect, it } from "vitest";
import { componentSeries } from "../../../cockpit/src/lib/component-series.ts";
import type { HubEvent } from "../../../cockpit/src/lib/hub.ts";

const move = (ts: string, name: string, from: string, to: string) =>
  ({ ts, type: "status", kind: "component", name, from, to }) as unknown as HubEvent;

describe("componentSeries", () => {
  const comps = [
    { name: "Header", status: "done" },
    { name: "Footer", status: "done" },
    { name: "Shelf", status: "pending" },
  ];
  const events = [
    move("2026-12-16T10:00:00Z", "Header", "pending", "done"),
    move("2026-12-16T11:00:00Z", "Footer", "pending", "done"),
    // A component the library no longer has must not add a row to the stack.
    move("2026-12-16T11:30:00Z", "Gone", "pending", "done"),
  ];

  it("`now` is today's split, not the oldest point the walk rewinds to", () => {
    const s = componentSeries(comps, events);
    expect(s.pts.length).toBeGreaterThan(1);
    expect(s.now).toEqual({ done: 2, accepted: 0, remaining: 1 });
    expect(s.pts.at(-1)).toMatchObject(s.now);
    expect(s.pts[0]).toMatchObject({ done: 0, remaining: 3 });
  });

  it("every point sums to the library's size", () => {
    const s = componentSeries(comps, events);
    for (const p of s.pts) expect(p.done + p.accepted + p.remaining).toBe(comps.length);
  });
});
