import { describe, expect, it } from "vitest";
import { runCheckTimed } from "../../src/checks/index.ts";
import { datalayerOnLoad, steadyEvents } from "../../src/checks/datalayer-on-load.ts";
import type { DataLayerEvent, PageCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePairedPages } from "../helpers/make-page-capture.ts";

const ev = (event: string, ...keys: string[]): DataLayerEvent => ({ event, keys });
const items = (event: string, itemKeys: string[], itemCount = 1): DataLayerEvent => ({
  ...ev(event, "ecommerce"),
  ecommerce: { keys: ["items"], itemCount, itemKeys, currency: false, value: false },
});
const view = ev("acmeView", "pageType", "url");

const ctxOf = (
  prod: DataLayerEvent[] | undefined,
  cand: DataLayerEvent[] | undefined,
  over: { prod?: Partial<PageCapture>; cand?: Partial<PageCapture>; ctx?: object } = {},
) => {
  const pair = makePairedPages({
    prodOver: { dataLayer: prod, ...over.prod },
    candOver: { dataLayer: cand, ...over.cand },
  });
  return {
    ...makeContext({ prodPages: [pair.prod], candPages: [pair.cand] }),
    tagsBlocked: true,
    ...over.ctx,
  };
};
const run = (...a: Parameters<typeof ctxOf>) => datalayerOnLoad(ctxOf(...a));

describe("datalayer-on-load", () => {
  it("false positives: other counts of a repeated event, extra events and another order are clean", () => {
    const shelf = (n: number) => items("acmeImpression", ["id", "name"], n);
    const r = run([view, shelf(4), shelf(8)], [ev("own"), shelf(2), shelf(2), shelf(2), view]);
    expect(r).toMatchObject({ status: "pass", issues: [], compared: 1, passed: 1 });
  });

  it("names the page, the event and its keys when cand never pushes it, and how to fix it", () => {
    const r = run([view], []);
    expect(r.status).toBe("warn");
    expect(r.issues[0]).toMatchObject({
      id: "datalayer-on-load:missing:/::mobile:acmeView",
      page: "/::mobile",
      category: "functional",
    });
    expect(r.issues[0]?.details).toContain("`acmeView`; keys: pageType, url");
    expect(r.issues[0]?.suggestedFix).toMatch(/same event name.*once per page view.*owner's decision/);
  });

  it("files missing keys, and a single event pushed twice", () => {
    const r = run([view], [ev("acmeView", "url"), ev("acmeView", "url")]);
    expect(r.issues.map((i) => i.id.split(":")[1])).toEqual(["duplicate", "shape"]);
    expect(r.issues[1]?.details).toContain("payload keys missing on cand: pageType");
  });

  it("false positive: an event, or a key, in only one of production's two loads is not held against cand", () => {
    const again = { prod: { dataLayerAgain: [ev("acmeView", "url")] } };
    expect(run([view, ev("stock")], [ev("acmeView", "url")], again).issues).toEqual([]);
    // In both loads, and not on cand: still a finding.
    expect(run([view], [], again).issues).toHaveLength(1);
    // A key only some of the pushes have is not asked of every one.
    expect(steadyEvents([ev("a", "x", "y"), ev("a", "x")])).toEqual([
      { event: "a", keys: ["x"], once: false },
    ]);
  });

  it("false positive: two different products are not held to the same keys, but to the same names", () => {
    const over = { ctx: { differentProduct: true } };
    expect(run([items("stock", ["id", "discount"])], [items("stock", ["id"])], over).issues).toEqual(
      [],
    );
    expect(run([view], [], over).issues).toHaveLength(1);
  });

  it("nothing judged is never a pass, and says which: tags on, not recorded, an error page, production silent", async () => {
    const cases: Array<[ReturnType<typeof ctxOf>, RegExp, number | undefined]> = [
      [ctxOf([view], [view], { ctx: { tagsBlocked: undefined } }), /not measured: the tags/, undefined],
      [ctxOf(undefined, [view]), /prod not recorded/, 1],
      [ctxOf([view], undefined), /cand not recorded/, 1],
      [ctxOf([view], [], { cand: { status: 404 } }), /cand answered 404/, 1],
      [ctxOf([], [view]), /production pushes no event/, 0],
    ];
    for (const [ctx, why, inconclusive] of cases) {
      const r = await runCheckTimed(datalayerOnLoad, ctx);
      expect(r.status, String(why)).toBe("skipped");
      expect(r.summary).toMatch(why);
      expect(r.issues).toEqual([]);
      expect(r.inconclusive).toBe(inconclusive);
    }
  });

  it("with the purchase journey off only the e-commerce names are left out", () => {
    const capabilitiesOff = { "purchase-journey": { reason: "a blog" } };
    const r = run([view, ev("view_item")], [], { ctx: { capabilitiesOff } });
    expect(r.issues.map((i) => i.id.split(":").at(-1))).toEqual(["acmeView"]);
    expect(r.excluded?.part).toBe("e-commerce events");
  });
});
