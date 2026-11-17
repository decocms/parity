import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scrollFullPage, waitForSkeletonsToResolve } from "../../src/engine/collect.ts";

/**
 * The autoscroll's inter-step skeleton wait runs in the browser, so this runs ITS function body
 * against a simulated document with virtual time (same approach as scroll-full-page-cap.test.ts).
 * What is under test is what the wait is willing to wait for: a placeholder that is still
 * resolving (a slow shelf) must be waited for, and one that never clears must not cost the whole
 * per-step cap on every step. No site content: the placeholders are synthetic.
 */
const VIEWPORT = 800;
const CAP = 1500;
const TOTAL_CAP = 20_000;

interface FakeSkeleton {
  /** Document y of the top edge. */
  y: number;
  h?: number;
  className?: string;
  /** Disconnected this long after it first enters the viewport; never when omitted. */
  clearsAfterMs?: number;
  /** A rendered element has size; a `display: none` placeholder reports 0x0. */
  zero?: boolean;
}

interface FakeEl {
  tagName: string;
  className: string;
  isConnected: boolean;
  matches: () => boolean;
  getBoundingClientRect: () => { top: number; bottom: number; width: number; height: number };
}

function install(opts: { height: number; skeletons: FakeSkeleton[] }) {
  let scrollY = 0;
  const scrolls: Array<{ y: number; t: number }> = [];
  const els: FakeEl[] = [];
  const seen = new Set<FakeEl>();
  const spec = new Map<FakeEl, FakeSkeleton>();
  for (const s of opts.skeletons) {
    const h = s.zero ? 0 : (s.h ?? 200);
    const el: FakeEl = {
      tagName: "DIV",
      className: s.className ?? "bg-gray-300 animate-pulse",
      isConnected: true,
      matches: () => el.isConnected,
      getBoundingClientRect: () => ({
        top: s.y - scrollY,
        bottom: s.y + h - scrollY,
        width: s.zero ? 0 : 300,
        height: h,
      }),
    };
    els.push(el);
    spec.set(el, s);
  }
  vi.stubGlobal("window", {
    innerHeight: VIEWPORT,
    scrollTo(_x: number, y: number) {
      scrollY = y;
      scrolls.push({ y, t: Date.now() });
      for (const el of els) {
        const s = spec.get(el)!;
        const inView = s.y + (s.h ?? 200) > y && s.y < y + VIEWPORT;
        if (inView && !seen.has(el) && s.clearsAfterMs !== undefined) {
          seen.add(el);
          setTimeout(() => {
            el.isConnected = false;
          }, s.clearsAfterMs);
        }
      }
    },
  });
  vi.stubGlobal("document", {
    documentElement: { scrollHeight: opts.height },
    querySelectorAll: () => els.filter((e) => e.isConnected),
  });
  return { scrolls, els };
}

function pageRunningInline() {
  return {
    evaluate: async (fn: (a: unknown) => unknown, arg: unknown) => {
      let done = false;
      const p = Promise.resolve(fn(arg)).finally(() => {
        done = true;
      });
      while (!done) await vi.advanceTimersByTimeAsync(50);
      return p;
    },
    waitForTimeout: (ms: number) => vi.advanceTimersByTimeAsync(ms),
  };
}

// biome-ignore lint/suspicious/noExplicitAny: minimal Playwright Page stand-in
const run = () => scrollFullPage(pageRunningInline() as any, 600_000, false);

describe("scrollFullPage skeleton wait: waits for what is resolving, not for what is permanent", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("a slow-resolving placeholder is still waited for before the scroll moves past it", async () => {
    // Resolves 1.2 s after it comes into view: slower than one step (400 ms), inside the cap.
    const sim = install({
      height: 6000,
      skeletons: [{ y: 2400, h: 400, clearsAfterMs: 1200, className: "shelf skeleton" }],
    });
    const r = await run();
    // The first scroll that brought it into view, and the next scroll after it: the loop stayed
    // put at least until the placeholder cleared (`clearsAfterMs`), it did not scroll on at 400 ms.
    const firstIn = sim.scrolls.findIndex((s) => s.y + VIEWPORT > 2400);
    expect(firstIn).toBeGreaterThan(0);
    const gap = sim.scrolls[firstIn + 1]!.t - sim.scrolls[firstIn]!.t;
    expect(gap).toBeGreaterThanOrEqual(1200);
    expect(sim.els[0]!.isConnected).toBe(false);
    expect(r.skeleton?.permanent).toEqual([]);
    expect(r.skeleton?.waitMs).toBeGreaterThanOrEqual(800);
  });

  it("placeholders that never clear stop costing the cap on every step", async () => {
    // The measured shape: a few placeholders of one kind spread over a long page, none ever clears.
    const skeletons: FakeSkeleton[] = Array.from({ length: 20 }, (_, i) => ({
      y: 600 + i * 700,
      className: "absolute inset-0 animate-pulse z-10",
    }));
    install({ height: 15_000, skeletons });
    const r = await run();
    const old = r.steps * CAP;
    // `giveUp` (2) capped steps, then none: nowhere near steps x cap.
    expect(r.skeleton!.capHits).toBeLessThanOrEqual(2);
    expect(r.skeleton!.waitMs).toBeLessThanOrEqual(2 * CAP + 600);
    expect(old).toBeGreaterThan(10 * r.skeleton!.waitMs);
    expect(r.skeleton!.permanent).toEqual(["DIV.absolute inset-0 animate-pulse z-10"]);
    // Everything after the strikes waited zero.
    expect(r.skeleton!.stepWaits.filter((w) => w > 0).length).toBeLessThanOrEqual(3);
  });

  it("a kind that mostly resolves is not given up: each clear buys another strike", async () => {
    // Three shelves of one kind clear within the cap, then one that does not: one strike against
    // three clears is not net evidence of a decoration, so the kind is still waited for.
    install({
      height: 12_000,
      skeletons: [
        { y: 600, clearsAfterMs: 300, className: "shelf skeleton" },
        { y: 2000, clearsAfterMs: 300, className: "shelf skeleton" },
        { y: 3400, clearsAfterMs: 300, className: "shelf skeleton" },
        { y: 4800, className: "shelf skeleton" },
      ],
    });
    const r = await run();
    expect(r.skeleton!.permanent).toEqual([]);
    expect(r.skeleton!.capHits).toBe(1);
  });

  it("a decoration whose class is shared by one that does clear is still given up (the real-run veto bug)", async () => {
    install({
      height: 12_000,
      skeletons: [
        // Two tall overlays that never clear, in view for several steps each...
        { y: 0, h: 3000, className: "overlay animate-pulse" },
        { y: 100, h: 3000, className: "overlay animate-pulse" },
        // ...and one of the same class that does resolve (seen live, then gone: one clear).
        { y: 300, h: 300, clearsAfterMs: 900, className: "overlay animate-pulse" },
      ],
    });
    const r = await run();
    expect(r.skeleton!.permanent).toEqual(["DIV.overlay animate-pulse"]);
    expect(r.skeleton!.waitMs).toBeLessThanOrEqual(3 * CAP);
  });

  it("does not wait for a placeholder that is off screen, or one that is not rendered", async () => {
    install({
      height: 9000,
      skeletons: [
        { y: 8000, className: "far skeleton" },
        { y: 100, zero: true, className: "hidden skeleton" },
      ],
    });
    const r = await run();
    // Steps while the far one is out of the viewport wait nothing; the hidden one never counts.
    const early = r.skeleton!.stepWaits.slice(0, 5);
    expect(early.every((w) => w === 0)).toBe(true);
  });

  it("the total wait per page is capped, however many genuinely slow placeholders there are", async () => {
    // One slow placeholder in every viewport of a very long page: each step would wait ~1.4 s.
    const skeletons: FakeSkeleton[] = Array.from({ length: 80 }, (_, i) => ({
      y: 400 + i * 640,
      h: 100,
      clearsAfterMs: 1400,
      className: `shelf-${i} skeleton`,
    }));
    install({ height: 60_000, skeletons });
    const r = await run();
    expect(r.skeleton!.waitMs).toBeLessThanOrEqual(TOTAL_CAP + 1500);
    expect(r.skeleton!.waitMs).toBeGreaterThanOrEqual(TOTAL_CAP - 1500);
  });
});

describe("waitForSkeletonsToResolve: the wait before the screenshot", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** A document whose skeleton count and element count are read through `state` at each poll. */
  function doc(state: { live: number; all: number }) {
    vi.stubGlobal("document", {
      querySelectorAll: (sel: string) => new Array(sel === "*" ? state.all : state.live).fill({}),
    });
  }
  const elapsed = async (known?: Parameters<typeof waitForSkeletonsToResolve>[2]) => {
    const t0 = Date.now();
    // biome-ignore lint/suspicious/noExplicitAny: minimal Playwright Page stand-in
    await waitForSkeletonsToResolve(pageRunningInline() as any, 5_000, known);
    return Date.now() - t0;
  };

  it("false positive: a placeholder nothing is loading for, on a page that does not move, does not cost the full wait", async () => {
    doc({ live: 4, all: 900 });
    const ms = await elapsed({ pending: () => 0 });
    expect(ms).toBeGreaterThanOrEqual(1_500);
    expect(ms).toBeLessThan(3_000);
  });

  it("a request in flight keeps the wait going: a slow API is waited for in full", async () => {
    doc({ live: 4, all: 900 });
    expect(await elapsed({ pending: () => 1 })).toBeGreaterThanOrEqual(5_000);
  });

  it("a page that is still changing keeps the wait going even with nothing in flight", async () => {
    const state = { live: 4, all: 900 };
    doc(state);
    const grow = setInterval(() => {
      state.all += 25;
    }, 400);
    const ms = await elapsed({ pending: () => 0 });
    clearInterval(grow);
    expect(ms).toBeGreaterThanOrEqual(5_000);
  });

  it("a placeholder that is resolving is waited for until it is gone", async () => {
    const state = { live: 3, all: 900 };
    doc(state);
    let pending = 1;
    setTimeout(() => {
      state.live = 0;
      pending = 0;
    }, 2_200);
    const ms = await elapsed({ pending: () => pending });
    // Not given up at 1.5 s of "quiet" (a request was in flight), and not held to the 5 s cap.
    expect(ms).toBeGreaterThanOrEqual(2_000);
    expect(ms).toBeLessThan(3_500);
  });

  it("without the pending reader it is the old unconditional wait", async () => {
    doc({ live: 2, all: 900 });
    expect(await elapsed()).toBeGreaterThanOrEqual(5_000);
  });

  it("returns at once when there is nothing", async () => {
    doc({ live: 0, all: 900 });
    expect(await elapsed({ pending: () => 0 })).toBeLessThan(500);
  });

  it("an evaluate that answers nothing usable is no placeholders, not a spin until the cap", async () => {
    // A page mock (or a wedged page) answering a bare number: the wait it replaced read that as a
    // count of 0 and returned; reading `.live` off it must not turn into a 5 s busy loop.
    const page = { evaluate: async () => 0, waitForTimeout: async () => undefined };
    const t0 = Date.now();
    // biome-ignore lint/suspicious/noExplicitAny: minimal Playwright Page stand-in
    await waitForSkeletonsToResolve(page as any, 5_000, { pending: () => 0 });
    expect(Date.now() - t0).toBeLessThan(500);
  });
});
