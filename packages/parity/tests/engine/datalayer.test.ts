import { describe, expect, it, vi } from "vitest";
import { newContext } from "../../src/engine/browser.ts";
import { installDataLayerRecorder, trackStepDataLayer } from "../../src/engine/datalayer.ts";

const stubCtx = () => {
  const route = vi.fn();
  const ctx = {
    route,
    exposeBinding: vi.fn(),
    addInitScript: vi.fn(),
    addCookies: vi.fn(),
    pages: () => [],
    tracing: { start: vi.fn() },
  };
  return { ctx, route };
};

describe("dataLayer recorder install", () => {
  it("newContext (vitals/capture contexts) never routes: routing disables the HTTP cache", async () => {
    const { ctx, route } = stubCtx();
    const browser = { newContext: vi.fn(async () => ctx) };
    await newContext(browser as never, { viewport: "desktop" });
    expect(route).not.toHaveBeenCalled();
    expect(ctx.exposeBinding).not.toHaveBeenCalledWith("__parityDlPush", expect.anything());
  });

  it("the flow install routes once, and is idempotent per context", async () => {
    const { ctx, route } = stubCtx();
    await installDataLayerRecorder(ctx as never);
    await installDataLayerRecorder(ctx as never);
    expect(route).toHaveBeenCalledTimes(1);
  });

  it("the recorder script never defines window.dataLayer and dedups by identity", async () => {
    const { ctx } = stubCtx();
    await installDataLayerRecorder(ctx as never);
    const content = (ctx.addInitScript.mock.calls[0]?.[0] as { content: string }).content;
    expect(content).not.toMatch(/defineProperty\(window/);
    expect(content).toContain("new WeakSet()");
  });
});

describe("step assignment by time", () => {
  it("assigns by the page timestamp, not by arrival, and strips it", async () => {
    let push: (src: unknown, json: string) => void = () => {};
    const { ctx } = stubCtx();
    ctx.exposeBinding.mockImplementation(async (_n: string, fn: typeof push) => {
      push = fn;
    });
    await installDataLayerRecorder(ctx as never);
    const dl = trackStepDataLayer(ctx as never);
    const main = {};
    const src = { frame: main, page: { mainFrame: () => main } };
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const t0 = 1000;
    dl.onStep({ phase: "start", name: "a", index: 0, total: 2 });
    vi.setSystemTime(1100);
    dl.onStep({ phase: "end", name: "a", index: 0, total: 2, status: "ok", durationMs: 1 });
    vi.setSystemTime(1200);
    dl.onStep({ phase: "start", name: "b", index: 1, total: 2 });
    // Delivered after step a ended, but pushed (t) inside its window.
    push(src, JSON.stringify({ event: "view_item", keys: [], t: t0 }));
    push(src, JSON.stringify({ event: "late", keys: [], t: 1250 }));
    // An iframe's push is ignored.
    push(
      { frame: {}, page: { mainFrame: () => main } },
      JSON.stringify({ event: "ad", keys: [], t: t0 }),
    );
    vi.setSystemTime(1300);
    dl.onStep({ phase: "end", name: "b", index: 1, total: 2, status: "ok", durationMs: 1 });
    const steps = [{ name: "a" }, { name: "b" }] as { name: string; dataLayer?: unknown[] }[];
    dl.attach(steps as never);
    expect(steps[0]?.dataLayer).toEqual([{ event: "view_item", keys: [] }]);
    expect(steps[1]?.dataLayer).toEqual([{ event: "late", keys: [] }]);
    vi.useRealTimers();
  });
});
