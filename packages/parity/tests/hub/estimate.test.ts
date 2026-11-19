import { describe, expect, it } from "vitest";
import { MIN_TIMED_RUNS, type WorkCell, estimateMilestone } from "../../src/hub/estimate.ts";

const MIN = 60_000;
const cells = (n: number): WorkCell[] => [
  { agent: "porter", n, medianMs: 20 * MIN, p90Ms: 40 * MIN },
  { agent: "parity:fixer", n, medianMs: 10 * MIN, p90Ms: 30 * MIN },
];
const rounds = [{ activeMs: 60 * MIN, agentWallMs: 50 * MIN }];
const remaining = { port: 4, fix: 4, verify: 0 };

describe("estimateMilestone", () => {
  it("says no data, with the count, below the floor: never a number", () => {
    const e = estimateMilestone({ remaining, work: cells(MIN_TIMED_RUNS / 2 - 1), rounds, slots: 2 });
    expect(e).toMatchObject({ status: "none", timedRuns: MIN_TIMED_RUNS - 2 });
    expect(JSON.stringify(e)).not.toMatch(/lowMs/);
    expect(estimateMilestone({ remaining, work: [], rounds: [], slots: 2 }).status).toBe("none");
  });

  it("gives an ordered range once there is data", () => {
    const e = estimateMilestone({ remaining, work: cells(6), rounds, slots: 2 });
    if (e.status !== "range") throw new Error("expected a range");
    expect(e.lowMs).toBeGreaterThan(0);
    expect(e.lowMs).toBeLessThan(e.highMs);
    expect(e.pooled).toEqual([]); // both agents have their own runs
  });

  it("more slots means a shorter estimate", () => {
    const at = (slots: number) => {
      const e = estimateMilestone({ remaining, work: cells(6), rounds, slots });
      if (e.status !== "range") throw new Error("expected a range");
      return e;
    };
    expect(at(4).highMs).toBeLessThan(at(1).highMs);
    expect(at(4).lowMs).toBeLessThan(at(1).lowMs);
    expect(at(0).slots).toBe(1); // no headroom right now still estimates, one at a time
  });

  it("adds the per-round overhead, ignoring rounds with no agent in them", () => {
    const lean = estimateMilestone({ remaining, work: cells(6), rounds: [{ activeMs: 50 * MIN, agentWallMs: 50 * MIN }], slots: 2 });
    const heavy = estimateMilestone({ remaining, work: cells(6), rounds: [{ activeMs: 50 * MIN, agentWallMs: 10 * MIN }, { activeMs: 9000 * MIN, agentWallMs: 0 }], slots: 2 });
    if (lean.status !== "range" || heavy.status !== "range") throw new Error("expected ranges");
    expect(heavy.lowMs).toBeGreaterThan(lean.lowMs);
    expect(heavy.lowMs - lean.lowMs).toBe(heavy.batches * 40 * MIN); // the 9000 min round did not count
  });

  it("borrows the pool for a kind with too few runs, and names it", () => {
    const e = estimateMilestone({ remaining: { port: 1, fix: 1, verify: 3 }, work: cells(6), rounds, slots: 2 });
    if (e.status !== "range") throw new Error("expected a range");
    expect(e.pooled).toEqual(["qa"]);
  });

  it("nothing remaining is done, not zero minutes of work", () => {
    expect(estimateMilestone({ remaining: { port: 0, fix: 0, verify: 0 }, work: cells(6), rounds, slots: 2 })).toEqual({ status: "done" });
  });
});
