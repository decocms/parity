import { describe, expect, it } from "vitest";
import { TOLERANCES } from "../../src/checks/tolerances.ts";
import {
  type ScrollRead,
  countGrowthEvents,
  summarizeScrollGrowth,
} from "../../src/engine/scroll-growth.ts";

const VP = 800; // a growth event is >= 400 px here (minGrowthViewportShare 0.5)
/** Heights of consecutive ticks; every tick after the first scrolled to the bottom (unless `atBottom` says otherwise). */
const seq = (heights: number[], atBottom = true): ScrollRead[] =>
  heights.map((h, i) => [h, i > 0 && atBottom] as const);
const sum = (heights: number[], stoppedBy: "end" | "cap" | "budget" = "end", atBottom = true) =>
  summarizeScrollGrowth({
    reads: seq(heights, atBottom),
    viewportPx: VP,
    initialHeight: heights[0] ?? 0,
    finalHeight: heights.at(-1) ?? 0,
    steps: heights.length,
    stoppedBy,
  });

describe("countGrowthEvents / summarizeScrollGrowth", () => {
  it("true positive: repeated whole-row growth at the bottom is `grew`", () => {
    const g = sum([5000, 6200, 7400, 8600, 9800], "cap");
    expect(g.growthEvents).toBe(4);
    expect(g.grew).toBe(true);
    expect(g).toMatchObject({ initialHeight: 5000, finalHeight: 9800, stoppedBy: "cap" });
  });

  it("false positive: lazy images settling a few px is not growth", () => {
    expect(sum([5000, 5012, 5030, 5031, 5045]).grew).toBe(false);
    expect(countGrowthEvents(seq([5000, 5012, 5030, 5031, 5045]), VP)).toBe(0);
  });

  it("false positive: small increments that add up do not count either (each read vs the last)", () => {
    // 20 reads of +100 px reach +2000 px, but no single rise is half a viewport
    const creep = Array.from({ length: 21 }, (_, i) => 5000 + i * 100);
    expect(sum(creep).grew).toBe(false);
  });

  it("false positive: one late section adding height once is one event, below the flag", () => {
    const g = sum([5000, 5000, 6500, 6500, 6500]);
    expect(g.growthEvents).toBe(1);
    expect(g.grew).toBe(false);
    // two late sections (hero + shelf) are still not a page that keeps extending
    expect(sum([5000, 5900, 6800, 6800]).grew).toBe(false);
  });

  it("false positive: shelves landing mid-page as they come into view are not a feed", () => {
    // Five lazy shelves, each +1200 px, but none of them while the scroll was at the bottom.
    const g = sum([5000, 6200, 7400, 8600, 9800, 11000], "end", false);
    expect(g.growthEvents).toBe(0);
    expect(g.grew).toBe(false);
  });

  it("false positive: a long static page, and no reads at all, are not growth", () => {
    expect(sum([48000, 48000, 48000]).grew).toBe(false);
    expect(sum([]).grew).toBe(false);
    expect(sum([]).growthEvents).toBe(0);
  });

  it("the first read is the baseline: reaching the bottom of a long page is not growth", () => {
    expect(countGrowthEvents(seq([30000]), VP)).toBe(0);
  });

  it("the flag is exactly flagAfterEvents", () => {
    const n = TOLERANCES.scrollGrowth.flagAfterEvents.value;
    const at = (events: number) => Array.from({ length: events + 1 }, (_, i) => 5000 + i * 1000);
    expect(sum(at(n - 1)).grew).toBe(false);
    expect(sum(at(n)).grew).toBe(true);
  });

  it("the gate cap is the flag threshold, and the full cap is above it (stopping at the cap flags it)", () => {
    const T = TOLERANCES.scrollGrowth;
    expect(T.gateCapEvents.value).toBe(T.flagAfterEvents.value);
    expect(T.captureCapEvents.value).toBeGreaterThan(T.gateCapEvents.value);
    for (const t of Object.values(T)) expect(t.basis).toBe("assumed");
  });
});
