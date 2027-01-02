import { describe, expect, it } from "vitest";
import { type AccountWeek, addReading, addSpend, usdPerPoint } from "../../src/llm/week-value.ts";

const WEEK1 = "2027-01-03T07:00:00.000Z";
const WEEK2 = "2027-01-10T07:00:00.000Z";
const read = (w: AccountWeek[], pct: number, resetAt: string | null = WEEK1) =>
  addReading(w, { pct, resetAt }, "2027-01-02T00:00:00.000Z");

describe("what 1% of a subscription's week is worth", () => {
  it("is the list price of the agents over the points the week moved, one entry per week", () => {
    let w = read([], 0.1);
    w = read(addSpend(addSpend(w, 6), 6), 0.14);
    expect(w).toHaveLength(1);
    expect(usdPerPoint(w[0]!)).toBe(3);
    w = read(addSpend(read(w, 0, WEEK2), 6), 0.04, WEEK2);
    expect(w.map(usdPerPoint)).toEqual([3, 1.5]);
  });

  it("says nothing under three points, with no cost, or before the cost has a reading after it", () => {
    expect(usdPerPoint(read(addSpend(read([], 0.1), 9), 0.12)[0]!)).toBeNull();
    expect(usdPerPoint(read(read([], 0.1), 0.5)[0]!)).toBeNull();
    const w = addSpend(read([], 0.1), 9);
    expect(w[0]).toMatchObject({ usd: 0, waiting: 9 });
    expect(addSpend([], 9)).toEqual([]);
    expect(read([], 0.1, null)).toEqual([]);
  });

  it("a week Anthropic gave back early is measured again, and a reset said some minutes apart is the same week", () => {
    let w = read(addSpend(read([], 0.1), 12), 0.14);
    w = read(w, 0.14, "2027-01-03T07:05:00.000Z");
    expect(w).toHaveLength(1);
    w = read(w, 0.02);
    expect(w).toHaveLength(2);
    expect(usdPerPoint(w[0]!)).toBe(3);
  });
});
