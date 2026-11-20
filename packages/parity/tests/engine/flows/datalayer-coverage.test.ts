import { afterEach, describe, expect, it, vi } from "vitest";
import { FLOW_DEADLINE_MS, runFlow } from "../../../src/engine/flows/index.ts";
import type { FlowContext } from "../../../src/engine/flows/shared.ts";

// `flowPlp` is the stand-in flow: each test decides what it does.
const plp = vi.hoisted(() => ({ run: async (_ctx: unknown): Promise<unknown> => ({}) }));
vi.mock("../../../src/engine/flows/simple.ts", () => ({
  flowHomepage: vi.fn(),
  flowPdp: vi.fn(),
  flowPlp: (ctx: unknown) => plp.run(ctx),
}));

const step = {
  step: 1,
  name: "a",
  side: "prod",
  viewport: "desktop",
  status: "ok",
  durationMs: 1,
  screenshotPath: "",
};
const fakeCtx = () =>
  ({
    side: "prod",
    viewport: "desktop",
    ctx: { exposeBinding: vi.fn(), addInitScript: vi.fn(), pages: () => [] },
  }) as unknown as FlowContext;

afterEach(() => vi.useRealTimers());

describe("runFlow dataLayerCovered is tri-state", () => {
  it("true when the flow emitted step events", async () => {
    plp.run = async (c) => {
      const ctx = c as FlowContext;
      ctx.onStep?.({ phase: "start", name: "a", index: 1, total: 1 });
      ctx.onStep?.({ phase: "end", name: "a", index: 1, total: 1, status: "ok", durationMs: 1 });
      return { pages: [], steps: [step] };
    };
    expect((await runFlow("plp", fakeCtx())).dataLayerCovered).toBe(true);
  });

  it("false when it returned steps but emitted no step event", async () => {
    plp.run = async () => ({ pages: [], steps: [step] });
    expect((await runFlow("plp", fakeCtx())).dataLayerCovered).toBe(false);
  });

  it("unset (unknown) when the deadline cut the flow before its first step, not false", async () => {
    vi.useFakeTimers();
    plp.run = () => new Promise(() => {}); // wedged
    const p = runFlow("plp", fakeCtx());
    await vi.advanceTimersByTimeAsync(FLOW_DEADLINE_MS.plp + 10);
    const r = await p;
    expect(r.steps?.[0]?.name).toBe("flow-timeout");
    expect(r.dataLayerCovered).toBeUndefined();
  });

  it("the deadline timer is cleared before the flush, not after it", async () => {
    vi.useFakeTimers();
    plp.run = async () => ({ pages: [], steps: [step] });
    const ctx = fakeCtx();
    (ctx.ctx as unknown as { pages: () => unknown[] }).pages = () => [
      { evaluate: () => new Promise(() => {}) },
    ];
    const p = runFlow("plp", ctx);
    await vi.advanceTimersByTimeAsync(1_000); // inside the flush, which waits on a wedged page
    expect(vi.getTimerCount()).toBe(1); // the flush's own bound; the 240s deadline is gone
    await vi.advanceTimersByTimeAsync(3_000);
    await p;
    expect(vi.getTimerCount()).toBe(0);
  });
});
