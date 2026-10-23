// purchase-journey steps 1-3 reuse the dedicated homepage/plp/pdp captures of
// the same side × viewport instead of re-capturing the page. These tests drive
// the real flows (`runFlow`) over a fake browser, with `capturePage` stubbed so
// every full capture is counted and tagged by the screenshot it would write.
import type { BrowserContext, Page } from "playwright";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pairCaptures } from "../../../src/checks/lib/pairing.ts";
import { runFlow } from "../../../src/engine/flows/index.ts";
import type { FlowContext } from "../../../src/engine/flows/shared.ts";
import type { FlowCapture, FlowName, PageCapture, Side } from "../../../src/types/schema.ts";
import { makePageCapture } from "../../helpers/make-page-capture.ts";

const fullCaptures: string[] = [];

vi.mock("../../../src/engine/collect.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../../src/engine/collect.ts")>();
  return {
    ...orig,
    capturePage: vi.fn(async (page: Page, opts: { url: string; side: Side; screenshotPath: string }) => {
      fullCaptures.push(opts.screenshotPath);
      await page.goto(opts.url);
      return makePageCapture({
        url: opts.url,
        finalUrl: opts.url,
        side: opts.side,
        viewport: "desktop",
        screenshotPath: opts.screenshotPath,
      });
    }),
  };
});

const PDP_HREF = "/camiseta-pima/p";

/** Any method the fake does not define answers `null` asynchronously — "found nothing". */
function stub<T extends object>(obj: T): T {
  return new Proxy(obj, {
    get: (t, prop) =>
      prop in t || prop === "then" ? Reflect.get(t, prop) : async () => null,
  });
}

/**
 * Enough of a Playwright page for steps 1-3: the PLP exposes one product link,
 * everything else finds nothing, so steps 4-9 end failed/skipped.
 */
function fakeContext(): { ctx: BrowserContext; shots: { path?: string; fullPage?: boolean }[] } {
  const shots: { path?: string; fullPage?: boolean }[] = [];
  const ctx = {} as BrowserContext;
  const newPage = async (): Promise<Page> => {
    let current = "about:blank";
    const onPlp = () => current.includes("/roupas");
    const locator = (sel: string): unknown =>
      stub({
        filter: () => locator(sel),
        first: () => locator(sel),
        last: () => locator(sel),
        nth: () => locator(sel),
        locator: () => locator(sel),
        or: () => locator(sel),
        and: () => locator(sel),
        count: async () => (onPlp() && sel.includes("href") ? 1 : 0),
        getAttribute: async () => (onPlp() ? PDP_HREF : null),
        isVisible: async () => false,
        all: async () => [],
        innerText: async () => "",
        textContent: async () => "",
        allInnerTexts: async () => [],
        allTextContents: async () => [],
      });
    const page = stub({
      goto: async (u: string) => {
        current = u;
        return { status: () => 200 };
      },
      url: () => current,
      waitForLoadState: async () => undefined,
      waitForTimeout: async () => undefined,
      waitForSelector: async () => null,
      waitForFunction: async () => null,
      evaluate: async () => null,
      content: async () => "",
      title: async () => "",
      locator,
      getByRole: locator,
      getByText: locator,
      screenshot: async (o: { path?: string; fullPage?: boolean }) => {
        shots.push(o);
        return Buffer.from("");
      },
      on: () => undefined,
      off: () => undefined,
      close: async () => undefined,
      context: () => ctx,
      keyboard: stub({}),
      mouse: stub({}),
    });
    return page as unknown as Page;
  };
  Object.assign(ctx, { newPage, cookies: async () => [], pages: () => [] });
  return { ctx, shots };
}

function flowCtx(ctx: BrowserContext, side: Side): FlowContext {
  return {
    baseUrl: side === "prod" ? "https://prod.example/" : "https://cand.example/",
    side,
    viewport: "desktop",
    rc: { plpUrlHint: "/roupas" } as FlowContext["rc"],
    ctx,
    outDir: "/tmp/shots",
    recoveryBudget: 0,
  };
}

/** What `parity run` does per side × viewport: one context, flows in order. */
async function runSide(side: Side, flows: FlowName[]): Promise<FlowCapture[]> {
  const { ctx } = fakeContext();
  const out: FlowCapture[] = [];
  for (const f of flows) out.push(await runFlow(f, flowCtx(ctx, side)));  return out;
}

/** The capture every last-wins check (`pairCaptures`) reads, by path. */
function judged(prod: FlowCapture[], cand: FlowCapture[]): Record<string, string> {
  const pages = (fcs: FlowCapture[]): PageCapture[] => fcs.flatMap((f) => f.pages);
  const { pairs } = pairCaptures(pages(prod), pages(cand));
  return Object.fromEntries(
    pairs.map((p) => [p.key, p.prod.screenshotPath.replace(/^\/tmp\/shots\//, "")]),
  );
}

const stepNames = (fc: FlowCapture | undefined) => fc?.steps?.map((s) => s.name) ?? [];

beforeEach(() => {
  fullCaptures.length = 0;
});

describe("purchase-journey reuses dedicated captures", () => {
  it("with homepage,plp,pdp first, steps 1-3 capture nothing and checks read the dedicated captures", async () => {
    const flows: FlowName[] = ["homepage", "plp", "pdp", "purchase-journey"];
    const prod = await runSide("prod", flows);
    const cand = await runSide("cand", flows);

    // No pj-* full capture happened on either side.
    expect(fullCaptures.length).toBeGreaterThan(0);
    expect(fullCaptures.filter((s) => s.includes("/pj-"))).toEqual([]);

    const pj = prod.find((f) => f.flow === "purchase-journey");
    expect(pj?.pages).toEqual([]);
    // Every step still ran and kept its name — checks pair journey steps by name.
    expect(stepNames(pj).slice(0, 3)).toEqual(["visit-home", "navigate-plp", "enter-pdp"]);
    expect(pj?.steps?.slice(0, 3).map((s) => s.status)).toEqual(["ok", "ok", "ok"]);
    expect(pj?.steps?.[0]?.screenshotPath).toBe("/tmp/shots/pj-1-home-desktop-prod.png");

    const read = judged(prod, cand);
    expect(Object.keys(read)).toHaveLength(3);
    // Last-wins among the dedicated flows: the pdp flow walks home → PLP → PDP
    // itself, so it is the last full capture of all three pages.
    expect(read).toEqual({
      "/::desktop": "home-desktop-prod.png",
      "/roupas::desktop": "plp-desktop-prod.png",
      "/camiseta-pima/p::desktop": "pdp-desktop-prod.png",
    });
  }, 60_000);

  it("before this change the journey's own capture was the one judged — the fixture shows the switch", async () => {
    // Journey-only run: nothing to reuse, so it captures in full (today's
    // behaviour) and its pj-* captures are what checks read.
    const prod = await runSide("prod", ["purchase-journey"]);
    const cand = await runSide("cand", ["purchase-journey"]);
    expect(judged(prod, cand)).toEqual({
      "/::desktop": "pj-1-home-desktop-prod.png",
      "/roupas::desktop": "pj-2-plp-desktop-prod.png",
      "/camiseta-pima/p::desktop": "pj-3-pdp-desktop-prod.png",
    });
  }, 60_000);

  it("journey-only still captures fully, with the same step names as a reusing journey", async () => {
    const alone = await runSide("prod", ["purchase-journey"]);
    expect(fullCaptures.filter((s) => s.includes("/pj-"))).toEqual([
      "/tmp/shots/pj-1-home-desktop-prod.png",
      "/tmp/shots/pj-2-plp-desktop-prod.png",
      "/tmp/shots/pj-3-pdp-desktop-prod.png",
    ]);
    expect(alone[0]?.pages).toHaveLength(3);

    const reusing = await runSide("prod", ["homepage", "plp", "pdp", "purchase-journey"]);
    const names = stepNames(alone[0]);
    expect(names.length).toBeGreaterThanOrEqual(3);
    expect(stepNames(reusing.at(-1))).toEqual(names);
  }, 60_000);

  it("reuse is per side × viewport context: another context still captures", async () => {
    const { ctx: a } = fakeContext();
    const { ctx: b } = fakeContext();
    await runFlow("homepage", flowCtx(a, "prod"));
    await runFlow("purchase-journey", flowCtx(b, "prod"));
    expect(fullCaptures).toContain("/tmp/shots/pj-1-home-desktop-prod.png");
  }, 60_000);

  it("a failed dedicated capture is not reused — the journey captures the page itself", async () => {
    const collect = await import("../../../src/engine/collect.ts");
    vi.mocked(collect.capturePage).mockImplementationOnce(async (_p, opts) =>
      makePageCapture({ url: opts.url, side: opts.side, viewport: "desktop", html: "", status: 200 }),
    );
    const { ctx } = fakeContext();
    await runFlow("homepage", flowCtx(ctx, "prod"));
    const pj = await runFlow("purchase-journey", flowCtx(ctx, "prod"));
    expect(pj.pages.map((p) => new URL(p.url).pathname)).toContain("/");
    expect(fullCaptures).toContain("/tmp/shots/pj-1-home-desktop-prod.png");
  }, 60_000);

  it("the light step screenshots the viewport, not the full page", async () => {
    const { ctx, shots } = fakeContext();
    await runFlow("homepage", flowCtx(ctx, "prod"));
    await runFlow("purchase-journey", flowCtx(ctx, "prod"));
    const pj1 = shots.find((s) => s.path?.includes("pj-1-home"));
    expect(pj1).toBeDefined();
    expect(pj1?.fullPage).toBe(false);
  }, 60_000);
});
