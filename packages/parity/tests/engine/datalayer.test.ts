import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  ANALYTICS_SINK_URL,
  SINK_PATTERNS,
  installDataLayerRecorder,
  sinkAnalyticsCollectors,
  sinkBrowser,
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
  const mkPage = () => ({ context: () => holder.ctx });
  const page = mkPage();
  const ctx = {
    route,
    exposeBinding: vi.fn(),
    addInitScript: vi.fn(),
    addCookies: vi.fn(),
    pages: vi.fn((): unknown[] => []),
    on: vi.fn(),
    newPage: vi.fn(async () => mkPage()),
    newCDPSession: vi.fn(async () => cdp),
    tracing: { start: vi.fn() },
  };
  holder.ctx = ctx;
  return { ctx, route, cdp, cdpHandlers, page, mkPage };
};

const collect = "https://www.google-analytics.com/g/collect?v=2";

describe("analytics sink: every context, never ctx.route", () => {
  it("a browser from sinkBrowser guards every context and browser.newPage(), never ctx.route()", async () => {
    const { ctx, route, cdp } = stubCtx();
    const browser = {
      newContext: vi.fn(async () => ctx),
      newPage: vi.fn(async () => ctx.newPage()),
    };
    await sinkBrowser(browser as never);
    const made = await browser.newContext();
    await made.newPage();
    expect(route).not.toHaveBeenCalled();
    expect(ctx.exposeBinding).not.toHaveBeenCalledWith("__parityDlPush", expect.anything());
    expect(ctx.newCDPSession).toHaveBeenCalledTimes(1);
    expect(cdp.send).toHaveBeenCalledWith("Fetch.enable", expect.anything());
    // `browser.newPage()` (report/brand.ts) gets the same: its page is guarded before it returns.
    const solo = stubCtx();
    const owned = solo.mkPage();
    const b2 = {
      newContext: vi.fn(),
      newPage: vi.fn(async () => owned),
    };
    solo.ctx.pages.mockReturnValue([owned]);
    await sinkBrowser(b2 as never);
    const page = await b2.newPage();
    expect(page).toBe(owned);
    expect(solo.ctx.newCDPSession).toHaveBeenCalledTimes(1);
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

  it("each newPage is guarded once; a popup announcement for a guarded page does not guard it twice", async () => {
    const { ctx, mkPage } = stubCtx();
    sinkAnalyticsCollectors(ctx as never);
    const first = await ctx.newPage();
    const second = await ctx.newPage();
    expect(second).not.toBe(first);
    expect(ctx.newCDPSession).toHaveBeenCalledTimes(2);
    (ctx.on.mock.calls[0]?.[1] as Handler)(first); // popup announcement for an already-guarded page
    expect(ctx.newCDPSession).toHaveBeenCalledTimes(2);
    (ctx.on.mock.calls[0]?.[1] as Handler)(mkPage()); // a popup Playwright just announced
    await vi.waitFor(() => expect(ctx.newCDPSession).toHaveBeenCalledTimes(3));
  });

  it("is idempotent per context", async () => {
    const { ctx } = stubCtx();
    expect(sinkAnalyticsCollectors(ctx as never)).toBe(sinkAnalyticsCollectors(ctx as never));
  });

  it("an iframe or worker target is held, sunk and resumed, and its collectors answered 204", async () => {
    const { ctx, cdp, cdpHandlers } = stubCtx();
    sinkAnalyticsCollectors(ctx as never);
    await ctx.newPage();
    const sent: { method: string; params: Record<string, unknown> }[] = [];
    cdp.send.mockImplementation((async (m: string, p: Record<string, unknown>) => {
      if (m === "Target.sendMessageToTarget") {
        const msg = JSON.parse(p.message as string);
        sent.push({ method: msg.method, params: msg.params });
        // the child answers every command
        queueMicrotask(() =>
          cdpHandlers["Target.receivedMessageFromTarget"]?.({
            sessionId: p.sessionId,
            message: JSON.stringify({ id: msg.id, result: {} }),
          }),
        );
      }
    }) as never);
    cdpHandlers["Target.attachedToTarget"]?.({
      sessionId: "oopif-1",
      waitingForDebugger: true,
      targetInfo: { type: "iframe" },
    });
    await vi.waitFor(() =>
      expect(sent.map((s) => s.method)).toContain("Runtime.runIfWaitingForDebugger"),
    );
    const methods = sent.map((s) => s.method);
    expect(methods.indexOf("Fetch.enable")).toBeGreaterThanOrEqual(0);
    expect(methods.indexOf("Fetch.enable")).toBeLessThan(
      methods.indexOf("Runtime.runIfWaitingForDebugger"),
    );
    // a request paused INSIDE the child is fulfilled through the tunnel
    cdpHandlers["Target.receivedMessageFromTarget"]?.({
      sessionId: "oopif-1",
      message: JSON.stringify({
        method: "Fetch.requestPaused",
        params: { requestId: "w1", request: { url: collect, headers: {} } },
      }),
    });
    await vi.waitFor(() =>
      expect(
        sent.some((s) => s.method === "Fetch.fulfillRequest" && s.params.requestId === "w1"),
      ).toBe(true),
    );
  });
});

describe("sink URL lists", () => {
  // The CDP glob dialect: `*` any run, `?` exactly one char.
  const globRe = (g: string) =>
    new RegExp(
      `^${g
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".")}$`,
    );
  const paused = (url: string) => SINK_PATTERNS.some((g) => globRe(g).test(url));

  it.each([
    "https://www.google-analytics.com/g/collect?v=2",
    "https://region1.google-analytics.com/g/collect?v=2",
    "https://www.google-analytics.com/j/collect",
    "https://analytics.google.com/g/collect",
    "https://a.analytics.google.com/g/collect",
    "https://stats.g.doubleclick.net/g/collect",
    "https://a.stats.g.doubleclick.net/g/collect",
    "https://www.googleadservices.com/pagead/conversion/123/?x=1",
    "https://www.google.com/ccm/collect?x=1",
    "https://www.google.com/pagead/1p-ccm/collect?x=1",
    "https://www.facebook.com/tr/?id=1",
    "https://www.facebook.com/tr?id=1",
    "https://analytics.tiktok.com/api/v2/pixel",
    "https://ct.pinterest.com/v3/?x=1",
    "https://px.ads.linkedin.com/collect?x=1",
    "https://bat.bing.com/action/0?x=1",
  ])("%s is answered and therefore paused", (url) => {
    // A URL the regex answers but the globs never pause is silently sent to the client's analytics.
    expect(ANALYTICS_SINK_URL.test(url)).toBe(true);
    expect(paused(url)).toBe(true);
  });

  it("every URL the regex answers is paused by some glob (floor: the corpus is non-empty)", () => {
    const corpus = SINK_PATTERNS.map((g) =>
      g.replace("*://*", "https://x.").replace(/\*/g, "collect"),
    );
    expect(corpus.length).toBeGreaterThanOrEqual(10);
    for (const u of corpus) if (ANALYTICS_SINK_URL.test(u)) expect(paused(u)).toBe(true);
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
  const beacons: { hello: boolean; t: number }[] = [];
  const win: Record<string, unknown> = {
    __parityDlPush: (j: string) => {
      const e = JSON.parse(j);
      (e.hello ? beacons : sent).push(e);
    },
  };
  win.top = opts.top === false ? {} : win;
  const intervals: (() => void)[] = [];
  vm.runInNewContext(content, {
    window: win,
    performance: { timeOrigin: 1_000_000, now: () => 250 },
    setInterval: (fn: () => void) => intervals.push(fn),
  });
  return { win, sent, intervals, beacons };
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

  it("sends a hello beacon at start and on a timer, so Node can pair clocks", async () => {
    const { beacons, intervals } = await runRecorder();
    expect(beacons).toEqual([{ hello: true, t: 1_000_250 }]);
    intervals[1]?.();
    expect(beacons).toHaveLength(2);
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
      // `skew`: how far the page's clock reads from Node's. A hello beacon (page reading taken at
      // the current Node clock) precedes the push, as the recorder sends one at start and every second.
      push: (event: string, t: number, s: unknown = src, skew = 0) => {
        push(s, JSON.stringify({ hello: true, t: clock + skew }));
        push(s, JSON.stringify({ event, keys: [], t: t + skew }));
      },
      install: async () => {
        await installDataLayerRecorder(ctx as never, () => clock);
        return trackStepDataLayer(ctx as never, () => clock);
      },
    };
  }
  const start = (name: string, index: number) =>
    ({ phase: "start", name, index, total: 9 }) as const;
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

  it("stays correct when the page's clock is offset from Node's (sleep, NTP step)", async () => {
    const h = setup();
    const dl = await h.install();
    h.at(1000);
    dl.onStep(start("a", 1));
    h.at(1100);
    dl.onStep(end("a", 1));
    dl.onStep(start("b", 2));
    h.at(1200);
    // The page's monotonic clock reads 7s ahead; a raw page stamp of 8150 would land in no step.
    h.push("in-a", 1050, src, 7000);
    h.push("in-b", 1150, src, 7000);
    h.at(1300);
    dl.onStep(end("b", 2));
    const steps: S[] = [
      { step: 1, name: "a" },
      { step: 2, name: "b" },
    ];
    dl.attach(steps as never);
    expect(steps[0]?.dataLayer).toEqual([{ event: "in-a", keys: [] }]);
    expect(steps[1]?.dataLayer).toEqual([{ event: "in-b", keys: [] }]);
  });

  it("follows an offset that changes mid-run: the latest hello wins", async () => {
    const h = setup();
    const dl = await h.install();
    h.at(100);
    dl.onStep(start("a", 1));
    h.at(200);
    h.push("before", 150, src, 0);
    dl.onStep(end("a", 1));
    h.at(300);
    dl.onStep(start("b", 2));
    h.at(400);
    h.push("after", 350, src, -90_000); // the machine slept: page now reads 90s behind
    dl.onStep(end("b", 2));
    const steps: S[] = [
      { step: 1, name: "a" },
      { step: 2, name: "b" },
    ];
    dl.attach(steps as never);
    expect(steps[0]?.dataLayer).toEqual([{ event: "before", keys: [] }]);
    expect(steps[1]?.dataLayer).toEqual([{ event: "after", keys: [] }]);
  });

  it("an unclosed window does not swallow a later same-name step, and a closed one is preferred", async () => {
    const h = setup();
    const dl = await h.install();
    h.at(100);
    dl.onStep(start("add", 1)); // never ends
    h.at(300);
    dl.onStep(start("add", 2));
    h.at(400);
    dl.onStep(end("add", 2));
    h.push("second", 350);
    const steps: S[] = [
      { step: 1, name: "add" },
      { step: 2, name: "add" },
    ];
    dl.attach(steps as never);
    expect(steps[0]?.dataLayer).toBeUndefined(); // unclosed: unattributable, not stolen
    expect(steps[1]?.dataLayer).toEqual([{ event: "second", keys: [] }]);
  });

  it("an unclosed window is consumed by the step that matched it", async () => {
    const h = setup();
    const dl = await h.install();
    h.at(100);
    dl.onStep(start("add", 1)); // never ends
    h.at(300);
    dl.onStep(start("add", 2));
    h.at(400);
    dl.onStep(end("add", 2));
    h.push("second", 350);
    // The same-name steps arrive in the other order: the unclosed window must still not
    // be handed out twice.
    const steps: S[] = [
      { step: 9, name: "add" },
      { step: 1, name: "add" },
    ];
    dl.attach(steps as never);
    expect(steps[0]?.dataLayer).toEqual([{ event: "second", keys: [] }]);
    expect(steps[1]?.dataLayer).toBeUndefined();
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
