import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { newContext } from "../../src/engine/browser.ts";
import {
  installDataLayerRecorder,
  sinkAnalyticsCollectors,
  trackStepDataLayer,
} from "../../src/engine/datalayer.ts";

type Handler = (e: unknown) => void;

const stubCtx = () => {
  const route = vi.fn();
  const cdpHandlers: Record<string, Handler> = {};
  const cdp = {
    send: vi.fn(async () => undefined),
    on: vi.fn((name: string, fn: Handler) => {
      cdpHandlers[name] = fn;
    }),
  };
  const holder: { ctx?: unknown } = {};
  const page = { context: () => holder.ctx };
  const ctx = {
    route,
    exposeBinding: vi.fn(),
    addInitScript: vi.fn(),
    addCookies: vi.fn(),
    pages: vi.fn((): unknown[] => []),
    on: vi.fn(),
    newPage: vi.fn(async () => page),
    newCDPSession: vi.fn(async () => cdp),
    tracing: { start: vi.fn() },
  };
  holder.ctx = ctx;
  return { ctx, route, cdp, cdpHandlers, page };
};

const collect = "https://www.google-analytics.com/g/collect?v=2";

describe("analytics sink: every context, never ctx.route", () => {
  it("newContext blocks collectors on its pages and never calls ctx.route (route disables the HTTP cache)", async () => {
    const { ctx, route, cdp } = stubCtx();
    const browser = { newContext: vi.fn(async () => ctx) };
    const made = await newContext(browser as never, { viewport: "desktop" });
    expect(route).not.toHaveBeenCalled();
    expect(ctx.exposeBinding).not.toHaveBeenCalledWith("__parityDlPush", expect.anything());
    await made.newPage();
    expect(ctx.newCDPSession).toHaveBeenCalledTimes(1);
    expect(cdp.send).toHaveBeenCalledWith("Fetch.enable", expect.anything());
  });

  it("answers a collector 204 and lets everything else through, query-string look-alikes included", async () => {
    const { ctx, cdp, cdpHandlers } = stubCtx();
    sinkAnalyticsCollectors(ctx as never);
    await ctx.newPage();
    const paused = (url: string, requestId: string) =>
      cdpHandlers["Fetch.requestPaused"]?.({ requestId, request: { url, headers: {} } });
    paused(collect, "a");
    paused("https://shop.example.com/out?u=https://www.google-analytics.com/g/collect", "b");
    paused("https://evilgoogle-analytics.com/g/collect", "c");
    const calls = cdp.send.mock.calls as unknown as [string, { requestId?: string }][];
    const by = (id: string) => calls.find(([, a]) => a?.requestId === id)?.[0];
    expect(by("a")).toBe("Fetch.fulfillRequest");
    expect(by("b")).toBe("Fetch.continueRequest");
    expect(by("c")).toBe("Fetch.continueRequest");
  });

  it("a second newPage on the same context is guarded too, a popup is guarded once", async () => {
    const { ctx, page } = stubCtx();
    sinkAnalyticsCollectors(ctx as never);
    await ctx.newPage();
    (ctx.on.mock.calls[0]?.[1] as Handler)(page); // popup announcement for an already-guarded page
    await ctx.newPage();
    expect(ctx.newCDPSession).toHaveBeenCalledTimes(1);
  });
});

describe("dataLayer recorder install", () => {
  it("the flow install never routes, and is idempotent per context", async () => {
    const { ctx, route } = stubCtx();
    await installDataLayerRecorder(ctx as never);
    await installDataLayerRecorder(ctx as never);
    expect(route).not.toHaveBeenCalled();
    expect(ctx.exposeBinding).toHaveBeenCalledTimes(1);
  });
});

/** Runs the real init script against a fake page and returns what it sent. */
async function runRecorder(opts: { top?: boolean } = {}) {
  const { ctx } = stubCtx();
  await installDataLayerRecorder(ctx as never);
  const content = (ctx.addInitScript.mock.calls[0]?.[0] as { content: string }).content;
  const sent: { event: string; t: number }[] = [];
  const win: Record<string, unknown> = {
    __parityDlPush: (j: string) => sent.push(JSON.parse(j)),
  };
  win.top = opts.top === false ? {} : win;
  const intervals: (() => void)[] = [];
  vm.runInNewContext(content, {
    window: win,
    performance: { timeOrigin: 1_000_000, now: () => 250 },
    setInterval: (fn: () => void) => intervals.push(fn),
  });
  return { win, sent, intervals };
}

describe("recorder script", () => {
  it("never defines window.dataLayer", async () => {
    const { win } = await runRecorder();
    expect("dataLayer" in win).toBe(false);
  });

  it("records the same object pushed twice as two events (live pushes are never deduped)", async () => {
    const { win, sent, intervals } = await runRecorder();
    const dl: unknown[] = [];
    win.dataLayer = dl;
    intervals[0]?.();
    const e = { event: "add_to_cart" };
    dl.push(e);
    dl.push(e);
    expect(sent.map((s) => s.event)).toEqual(["add_to_cart", "add_to_cart"]);
  });

  it("does not replay entries already seen when the site swaps in dataLayer.slice()", async () => {
    const { win, sent, intervals } = await runRecorder();
    const pre = { event: "page_view" };
    const dl: unknown[] = [pre];
    win.dataLayer = dl;
    intervals[0]?.();
    expect(sent).toHaveLength(1); // replay of the pre-existing array, once
    const live = { event: "view_item" };
    dl.push(live);
    win.dataLayer = dl.slice();
    intervals[0]?.();
    expect(sent.map((s) => s.event)).toEqual(["page_view", "view_item"]);
  });

  it("stamps with the monotonic-anchored clock", async () => {
    const { win, sent, intervals } = await runRecorder();
    win.dataLayer = [{ event: "x" }];
    intervals[0]?.();
    expect(sent[0]?.t).toBe(1_000_250);
  });

  it("does nothing in an iframe: no polling, no scan hook", async () => {
    const { win, intervals } = await runRecorder({ top: false });
    expect(intervals).toHaveLength(0);
    expect(win.__parityDlScan).toBeUndefined();
  });
});

describe("step assignment by time", () => {
  const MAIN = {};
  const src = { frame: MAIN, page: { mainFrame: () => MAIN } };
  function setup() {
    let push: (src: unknown, json: string) => void = () => {};
    const { ctx } = stubCtx();
    ctx.exposeBinding.mockImplementation(async (_n: string, fn: typeof push) => {
      push = fn;
    });
    let clock = 0;
    const at = (t: number) => {
      clock = t;
    };
    return {
      ctx,
      at,
      push: (event: string, t: number, s: unknown = src) =>
        push(s, JSON.stringify({ event, keys: [], t })),
      install: async () => {
        await installDataLayerRecorder(ctx as never);
        return trackStepDataLayer(ctx as never, () => clock);
      },
    };
  }
  const start = (name: string, index: number) => ({ phase: "start", name, index, total: 9 }) as const;
  const end = (name: string, index: number) =>
    ({ phase: "end", name, index, total: 9, status: "ok", durationMs: 1 }) as const;
  type S = { step: number; name: string; dataLayer?: unknown[] };

  it("assigns by the page timestamp, not by arrival, strips it, and ignores iframes", async () => {
    const h = setup();
    const dl = await h.install();
    h.at(1000);
    dl.onStep(start("a", 1));
    h.at(1100);
    dl.onStep(end("a", 1));
    h.at(1200);
    dl.onStep(start("b", 2));
    h.push("view_item", 1000);
    h.push("late", 1250);
    h.push("ad", 1000, { frame: {}, page: { mainFrame: () => MAIN } });
    h.at(1300);
    dl.onStep(end("b", 2));
    const steps: S[] = [
      { step: 1, name: "a" },
      { step: 2, name: "b" },
    ];
    dl.attach(steps as never);
    expect(steps[0]?.dataLayer).toEqual([{ event: "view_item", keys: [] }]);
    expect(steps[1]?.dataLayer).toEqual([{ event: "late", keys: [] }]);
  });

  it("a repeated step name gets one window per occurrence, not the last one's", async () => {
    const h = setup();
    const dl = await h.install();
    h.at(100);
    dl.onStep(start("add", 1));
    h.at(200);
    dl.onStep(end("add", 1));
    h.at(300);
    dl.onStep(start("add", 2));
    h.at(400);
    dl.onStep(end("add", 2));
    h.push("first", 150);
    h.push("second", 350);
    const steps: S[] = [
      { step: 1, name: "add" },
      { step: 2, name: "add" },
    ];
    dl.attach(steps as never);
    expect(steps[0]?.dataLayer).toEqual([{ event: "first", keys: [] }]);
    expect(steps[1]?.dataLayer).toEqual([{ event: "second", keys: [] }]);
  });

  it("a push exactly on a shared boundary lands in one step only", async () => {
    const h = setup();
    const dl = await h.install();
    h.at(100);
    dl.onStep(start("a", 1));
    h.at(200);
    dl.onStep(end("a", 1));
    dl.onStep(start("b", 2));
    h.at(300);
    dl.onStep(end("b", 2));
    h.push("edge", 200);
    const steps: S[] = [
      { step: 1, name: "a" },
      { step: 2, name: "b" },
    ];
    dl.attach(steps as never);
    expect(steps[0]?.dataLayer).toBeUndefined();
    expect(steps[1]?.dataLayer).toEqual([{ event: "edge", keys: [] }]);
  });

  it("reports whether the flow emitted any step event", async () => {
    const h = setup();
    const dl = await h.install();
    expect(dl.covered).toBe(false);
    dl.onStep(start("a", 1));
    expect(dl.covered).toBe(true);
  });

  it("flush gives up on a wedged page after the bound instead of hanging", async () => {
    vi.useFakeTimers();
    try {
      const h = setup();
      const dl = await h.install();
      h.ctx.pages.mockReturnValue([{ evaluate: () => new Promise(() => {}) }]);
      let done = false;
      const p = dl.flush().then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(2_900);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      await p;
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
