import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOLERANCES } from "../../src/checks/tolerances.ts";
import { scrollFullPage } from "../../src/engine/collect.ts";

/**
 * `scrollFullPage` runs inside the browser, so this test runs ITS function body against a
 * simulated feed: `window`/`document` are stubbed, time is virtual, and the page appends a batch
 * `latencyMs` after the scroll reaches its bottom (the way an IntersectionObserver sentinel
 * does). No Chromium; what is under test is the loop's stop rule.
 */
const VIEWPORT = 800;
const BATCH = 1500;
/** A batch small enough that a page shorter than the gate's depth can still hit the growth cap inside it. */
const SMALL_BATCH = 500;

interface Sim {
  scrolls: number[];
  height: () => number;
}

function install(opts: {
  start: number;
  batches: number;
  latencyMs: number;
  batch?: number;
  /** Placeholders that never clear (the document-wide skeleton match the real storefront had). */
  stuckSkeletons?: number;
  /** The one element `querySelector` finds, at this document position (null = it matches nothing). */
  component?: { top: number; height: number } | null;
}): Sim {
  let height = opts.start;
  let appended = 0;
  let pending = false;
  const scrolls: number[] = [];
  let scrollY = 0;
  const win = {
    innerHeight: VIEWPORT,
    scrollTo(_x: number, y: number) {
      scrolls.push(y);
      scrollY = y;
      if (y + VIEWPORT >= height - 50 && !pending && appended < opts.batches) {
        pending = true;
        setTimeout(() => {
          height += opts.batch ?? BATCH;
          appended++;
          pending = false;
        }, opts.latencyMs);
      }
    },
  };
  vi.stubGlobal("window", win);
  const c = opts.component;
  vi.stubGlobal("document", {
    querySelector: () =>
      c
        ? {
            getBoundingClientRect: () => ({
              top: c.top - scrollY,
              bottom: c.top + c.height - scrollY,
              height: c.height,
            }),
          }
        : null,
    documentElement: {
      get scrollHeight() {
        return height;
      },
    },
    // Fixed-position overlays: always in the viewport, never clear, all the same kind.
    querySelectorAll: () =>
      new Array(opts.stuckSkeletons ?? 0).fill({
        tagName: "DIV",
        className: "overlay animate-pulse",
        isConnected: true,
        matches: () => true,
        getBoundingClientRect: () => ({ top: 10, bottom: 60, width: 100, height: 50 }),
      }),
  });
  return { scrolls, height: () => height };
}

/** A Playwright `page` whose `evaluate` runs the callback here, advancing virtual time until it settles. */
function pageRunningInline() {
  return {
    evaluate: async (fn: (a: unknown) => Promise<unknown>, arg: unknown) => {
      let done = false;
      const p = fn(arg).finally(() => {
        done = true;
      });
      while (!done) await vi.advanceTimersByTimeAsync(50);
      return p;
    },
  };
}

const run = (quick: boolean) =>
  // biome-ignore lint/suspicious/noExplicitAny: minimal Playwright Page stand-in
  scrollFullPage(pageRunningInline() as any, 600_000, quick);

const DEPTH = TOLERANCES.scrollGrowth.gateDepthViewports.value;

describe("scrollFullPage: a page that appends on scroll is stopped at a fixed number of batches", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    [
      "quick (gate), a page shorter than the depth",
      true,
      TOLERANCES.scrollGrowth.gateCapEvents.value,
      900,
      SMALL_BATCH,
    ],
    ["full", false, TOLERANCES.scrollGrowth.captureCapEvents.value, 3000, BATCH],
  ])(
    "%s: stops at the cap, flags the page, and does not go back to the bottom",
    async (_n, quick, cap, start, batch) => {
      const sim = install({ start, batches: Number.POSITIVE_INFINITY, latencyMs: 100, batch });
      const r = await run(quick);
      expect(r.growth).toMatchObject({ grew: true, stoppedBy: "cap", growthEvents: cap });
      // Stopped when the cap-th batch was seen: the height read is a function of the cap, not of time.
      expect(r.finalHeight).toBe(start + cap * batch);
      expect(r.growth?.finalHeight).toBe(r.finalHeight);
      // The last scroll is the return to the top; the bottom (which would trigger batch cap+1) is not revisited.
      expect(sim.scrolls.at(-1)).toBe(0);
      expect(sim.scrolls.slice(-2, -1)[0]).not.toBe(r.finalHeight);
    },
  );

  it("the stop point does not depend on how fast the server answers", async () => {
    const heights: number[] = [];
    for (const latencyMs of [30, 200, 450]) {
      install({ start: 900, batches: Number.POSITIVE_INFINITY, latencyMs, batch: SMALL_BATCH });
      const r = await run(true);
      expect(r.growth?.stoppedBy).toBe("cap");
      heights.push(r.finalHeight);
      vi.unstubAllGlobals();
    }
    expect(new Set(heights).size).toBe(1);
  });

  it("a merely long page (height stable while scrolling) is unaffected by the full walk", async () => {
    const sim = install({ start: 40_000, batches: 0, latencyMs: 100 });
    const r = await run(false);
    expect(r.growth).toMatchObject({ grew: false, stoppedBy: "end", growthEvents: 0 });
    expect(r.finalHeight).toBe(40_000);
    // It still went to the bottom and back.
    expect(sim.scrolls.some((y) => y + VIEWPORT >= 40_000 - 50)).toBe(true);
    expect(sim.scrolls.at(-1)).toBe(0);
  });

  it("false positive: a page whose feed ends before the cap is `end`, not `cap`, and not `grew`", async () => {
    install({ start: 3000, batches: 2, latencyMs: 100 });
    const r = await run(false);
    expect(r.growth).toMatchObject({ grew: false, stoppedBy: "end", growthEvents: 2 });
    expect(r.finalHeight).toBe(3000 + 2 * BATCH);
  });
});

describe("scrollFullPage quick (the gate): a fixed depth, whatever the page would append", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("stops at the depth on a long page, never visits the bottom, and reads the height it has", async () => {
    const sim = install({ start: 40_000, batches: 0, latencyMs: 100 });
    const r = await run(true);
    expect(r.growth).toMatchObject({ grew: false, stoppedBy: "depth", depthViewports: DEPTH });
    expect(r.finalHeight).toBe(40_000);
    expect(Math.max(...sim.scrolls) + VIEWPORT).toBeLessThan(40_000 - 50);
    // Bounded: DEPTH viewport heights at 0.8 of a viewport per step is a handful of steps, not the page.
    expect(r.steps).toBeLessThanOrEqual(Math.ceil(DEPTH / 0.8) + 1);
    expect(sim.scrolls.at(-1)).toBe(0);
  });

  it("the measured false regression: a feed that appends at the bottom reads the same at any latency, and never triggers", async () => {
    // Real listing: the same build read 15 102, 28 498 and 41 564 px because each run let a
    // different number of batches land at the bottom. Over a fixed depth the bottom is not reached.
    const heights: number[] = [];
    for (const latencyMs of [30, 200, 450, 3000]) {
      const sim = install({ start: 15_000, batches: Number.POSITIVE_INFINITY, latencyMs });
      const r = await run(true);
      expect(r.growth?.stoppedBy).toBe("depth");
      expect(sim.height()).toBe(15_000);
      heights.push(r.finalHeight);
      vi.unstubAllGlobals();
    }
    expect(heights).toEqual([15_000, 15_000, 15_000, 15_000]);
  });

  it("does not wait on placeholders that never clear (the full capture gives up after two capped steps)", async () => {
    install({ start: 15_000, batches: 0, latencyMs: 100, stuckSkeletons: 20 });
    const quick = await run(true);
    vi.unstubAllGlobals();
    install({ start: 15_000, batches: 0, latencyMs: 100, stuckSkeletons: 20 });
    const full = await run(false);
    // Virtual time: quick = steps x 250 ms and no skeleton wait at all. The full walk used to add
    // the 1.5 s cap on EVERY step (this test asserted that); now it pays it on two steps, then
    // knows the kind never clears. (Updated: it encoded the wasteful behaviour.)
    expect(quick.durationMs).toBeLessThan(3_000);
    expect(full.skeleton?.waitMs).toBeLessThanOrEqual(2 * 1500 + 600);
    expect(full.skeleton?.permanent).toEqual(["DIV.overlay animate-pulse"]);
  });

  it("a page shorter than the depth is read at its end, as before", async () => {
    install({ start: 1500, batches: 0, latencyMs: 100 });
    const r = await run(true);
    expect(r.growth).toMatchObject({ grew: false, stoppedBy: "end", depthViewports: DEPTH });
    expect(r.finalHeight).toBe(1500);
  });

  it("the full capture is not depth-limited", async () => {
    install({ start: 40_000, batches: 0, latencyMs: 100 });
    const r = await run(false);
    expect(r.growth?.depthViewports).toBeUndefined();
  });
});

describe("scrollFullPage untilPast (heatmap / section on one component): the walk ends one viewport past it", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  // biome-ignore lint/suspicious/noExplicitAny: minimal Playwright Page stand-in
  const runUntil = () =>
    scrollFullPage(pageRunningInline() as any, 600_000, false, undefined, "#c");

  it("stops once the component is above the viewport, never visiting the bottom of a long page", async () => {
    const sim = install({
      start: 40_000,
      batches: 0,
      latencyMs: 100,
      component: { top: 2_000, height: 600 },
    });
    const r = await runUntil();
    expect(r.growth?.stoppedBy).toBe("depth");
    // Walked past it (its bottom at 2 600 is above the viewport's top at the last step)…
    const deepest = Math.max(...sim.scrolls);
    expect(deepest).toBeGreaterThan(2_600);
    // …and no further than one step beyond: nowhere near the 40 000 px end.
    expect(deepest).toBeLessThan(2_600 + 2 * VIEWPORT);
    expect(sim.scrolls.at(-1)).toBe(0);
  });

  it("false positive: a selector that matches nothing walks to the end, as before", async () => {
    const sim = install({ start: 12_000, batches: 0, latencyMs: 100, component: null });
    const r = await runUntil();
    expect(r.growth?.stoppedBy).toBe("end");
    expect(sim.scrolls.some((y) => y + VIEWPORT >= 12_000 - 50)).toBe(true);
  });

  it("false positive: an element with no box (display: none) does not end the walk", async () => {
    const sim = install({
      start: 12_000,
      batches: 0,
      latencyMs: 100,
      component: { top: 0, height: 0 },
    });
    const r = await runUntil();
    expect(r.growth?.stoppedBy).toBe("end");
    expect(sim.scrolls.some((y) => y + VIEWPORT >= 12_000 - 50)).toBe(true);
  });
});
