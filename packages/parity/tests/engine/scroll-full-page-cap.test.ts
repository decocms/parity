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

interface Sim {
  scrolls: number[];
  height: () => number;
}

function install(opts: { start: number; batches: number; latencyMs: number }): Sim {
  let height = opts.start;
  let appended = 0;
  let pending = false;
  const scrolls: number[] = [];
  const win = {
    innerHeight: VIEWPORT,
    scrollTo(_x: number, y: number) {
      scrolls.push(y);
      if (y + VIEWPORT >= height - 50 && !pending && appended < opts.batches) {
        pending = true;
        setTimeout(() => {
          height += BATCH;
          appended++;
          pending = false;
        }, opts.latencyMs);
      }
    },
  };
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", {
    documentElement: {
      get scrollHeight() {
        return height;
      },
    },
    querySelectorAll: () => [],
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

describe("scrollFullPage: a page that appends on scroll is stopped at a fixed number of batches", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ["quick (gate)", true, TOLERANCES.scrollGrowth.gateCapEvents.value],
    ["full", false, TOLERANCES.scrollGrowth.captureCapEvents.value],
  ])(
    "%s: stops at the cap, flags the page, and does not go back to the bottom",
    async (_n, quick, cap) => {
      const sim = install({ start: 3000, batches: Number.POSITIVE_INFINITY, latencyMs: 100 });
      const r = await run(quick);
      expect(r.growth).toMatchObject({ grew: true, stoppedBy: "cap", growthEvents: cap });
      // Stopped when the cap-th batch was seen: the height read is a function of the cap, not of time.
      expect(r.finalHeight).toBe(3000 + cap * BATCH);
      expect(r.growth?.finalHeight).toBe(r.finalHeight);
      // The last scroll is the return to the top; the bottom (which would trigger batch cap+1) is not revisited.
      expect(sim.scrolls.at(-1)).toBe(0);
      expect(sim.scrolls.slice(-2, -1)[0]).not.toBe(r.finalHeight);
    },
  );

  it("the stop point does not depend on how fast the server answers", async () => {
    const heights: number[] = [];
    for (const latencyMs of [30, 200, 450]) {
      install({ start: 3000, batches: Number.POSITIVE_INFINITY, latencyMs });
      const r = await run(true);
      expect(r.growth?.stoppedBy).toBe("cap");
      heights.push(r.finalHeight);
      vi.unstubAllGlobals();
    }
    expect(new Set(heights).size).toBe(1);
  });

  it("a merely long page (height stable while scrolling) is unaffected", async () => {
    const sim = install({ start: 40_000, batches: 0, latencyMs: 100 });
    const r = await run(true);
    expect(r.growth).toMatchObject({ grew: false, stoppedBy: "end", growthEvents: 0 });
    expect(r.finalHeight).toBe(40_000);
    // It still went to the bottom and back.
    expect(sim.scrolls.some((y) => y + VIEWPORT >= 40_000 - 50)).toBe(true);
    expect(sim.scrolls.at(-1)).toBe(0);
  });

  it("false positive: a page whose feed ends before the cap is `end`, not `cap`, and not `grew`", async () => {
    install({ start: 3000, batches: 2, latencyMs: 100 });
    const r = await run(true);
    expect(r.growth).toMatchObject({ grew: false, stoppedBy: "end", growthEvents: 2 });
    expect(r.finalHeight).toBe(3000 + 2 * BATCH);
  });
});
