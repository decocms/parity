import type { HubEvent } from "./hub.ts";

export type Bucket = "done" | "accepted" | "remaining";
const bucketOf = (status: string): Bucket =>
  status === "done" || status === "skipped" || status === "vanished" ? "done" : status === "as-is" || status === "upgrade" ? "accepted" : "remaining";

/** Component split over time. Walks the `status` events backwards from today's statuses, so the last point is exactly now. */
export function componentSeries(comps: Array<{ name: string; status: string }>, events: HubEvent[]) {
  // A row found to be no component of the store is no work done: it left the count, not the "remaining" pile.
  const cur = new Map(comps.filter((c) => c.status !== "vanished").map((c) => [c.name, c.status]));
  const moves = events
    .filter((e) => e.type === "status" && e.kind === "component" && typeof e.name === "string")
    .sort((a, b) => a.ts.localeCompare(b.ts));
  const count = () => {
    const n = { done: 0, accepted: 0, remaining: 0 };
    for (const s of cur.values()) n[bucketOf(s)]++;
    return n;
  };
  // Taken before the walk: the walk rewinds `cur`, so a count after it is the oldest point, not now.
  const now = count();
  const pts = [{ t: Date.now(), ...now }];
  for (let i = moves.length - 1; i >= 0; i--) {
    const e = moves[i]!;
    // A component no longer in the library (renamed, dropped) would add a row the total does not
    // have, and the stack would overflow the chart.
    if (!cur.has(e.name as string)) continue;
    cur.set(e.name as string, typeof e.from === "string" ? e.from : "pending");
    pts.unshift({ t: Date.parse(e.ts), ...count() });
  }
  return { pts, moves: moves.length, now };
}
