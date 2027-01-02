import { describe, expect, it } from "vitest";
import { type AccountWeek, addReading, addSpend, sameMix, usdPerPoint, weekMix } from "../../src/llm/week-value.ts";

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

  it("keeps the tokens per model, and tells a change of mix from a change of limit", () => {
    const t = (cacheRead: number, output: number) => ({ "model-a": { input: 0, output, cacheRead, cacheWrite: 0 } });
    const week = (usd: number, tokens: ReturnType<typeof t>) => addSpend(addSpend(read([], 0), usd, tokens), usd, tokens)[0]!;
    const a = week(3, t(900_000, 100_000));
    expect(a.tokens["model-a"]).toEqual({ input: 0, output: 200_000, cacheRead: 1_800_000, cacheWrite: 0 });
    expect(weekMix(a)).toEqual({ cache: 0.9, usdPerMillion: 3 });
    expect(sameMix(a, week(6, t(1_800_000, 200_000)))).toBe(true);
    expect(sameMix(a, week(6, t(500_000, 500_000)))).toBe(false);
    expect(sameMix(a, addSpend(read([], 0), 6)[0]!)).toBeNull();
  });

  it("believes no cost or token count that is not one (a joined computer sends them)", () => {
    const w = read([], 0);
    expect(addSpend(w, Number.NaN)).toBe(w);
    expect(addSpend(w, "9" as unknown as number)).toBe(w);
    const bad = { "model-a": { input: -1, output: 0, cacheRead: 0, cacheWrite: 0 }, "a b": null } as never;
    expect(addSpend(w, 1, bad)[0]).toMatchObject({ waiting: 1, tokens: {} });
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
