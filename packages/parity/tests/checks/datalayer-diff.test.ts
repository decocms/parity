import { describe, expect, it } from "vitest";
import { datalayerDiff } from "../../src/checks/datalayer-diff.ts";
import { ANALYTICS_SINK_URL } from "../../src/engine/datalayer.ts";
import type { DataLayerEvent, FlowCapture, Side } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";

const ev = (event: string, over: Partial<DataLayerEvent> = {}, items = 1): DataLayerEvent => ({
  event,
  keys: ["ecommerce"],
  ecommerce: {
    keys: ["currency", "items", "value"],
    itemCount: items,
    itemKeys: ["item_id", "item_name", "price"],
    currency: true,
    value: true,
  },
  ...over,
});

function flow(side: Side, events?: Record<string, DataLayerEvent[]>, status = "ok"): FlowCapture {
  return {
    flow: "purchase-journey",
    side,
    viewport: "mobile",
    pages: [],
    totalDurationMs: 1,
    dataLayerCovered: true,
    steps: Object.entries(events ?? { pdp: [] }).map(([n, dl], i) => ({
      step: i,
      name: n,
      side,
      viewport: "mobile" as const,
      status: status as "ok",
      durationMs: 1,
      screenshotPath: "",
      ...(dl.length ? { dataLayer: dl } : {}),
    })),
  };
}
const run = (p?: FlowCapture, c?: FlowCapture) =>
  datalayerDiff(
    makeContext({ prodFlows: p ? [p] : [], candFlows: c ? [c] : [], viewports: ["mobile"] }),
  );

describe("datalayer-diff", () => {
  it("same events with different prices and ids is clean (false-positive fixture)", () => {
    // Values are not recorded at all; item count above zero may differ between catalogs.
    const r = run(
      flow("prod", { pdp: [ev("view_item", {}, 1)], plp: [ev("view_item_list", {}, 24)] }),
      flow("cand", { pdp: [ev("view_item", {}, 1)], plp: [ev("view_item_list", {}, 12)] }),
    );
    expect(r.issues).toEqual([]);
    expect(r.status).toBe("pass");
    expect(r.compared).toBe(2);
  });

  it("flags add_to_cart missing on cand", () => {
    const r = run(
      flow("prod", { "add-to-cart": [ev("add_to_cart")], pdp: [ev("view_item")] }),
      flow("cand", { "add-to-cart": [], pdp: [ev("view_item")] }),
    );
    // cand pushed view_item, so this is not the "no tracking at all" case.
    expect(r.issues.map((i) => i.id)).toEqual([
      "datalayer-diff:missing:mobile/purchase-journey/add-to-cart:add_to_cart",
    ]);
    expect(r.issues[0]?.severity).toBe("high");
    expect(r.status).toBe("fail");
  });

  it("flags a double page_view on cand", () => {
    const pv = { event: "page_view", keys: [] };
    const r = run(flow("prod", { home: [pv] }), flow("cand", { home: [pv, pv] }));
    expect(r.issues.map((i) => i.id)).toEqual([
      "datalayer-diff:duplicate:mobile/purchase-journey/home:page_view",
    ]);
  });

  it("flags a payload that lost its keys, items, currency or value", () => {
    const bare = ev("add_to_cart", {
      ecommerce: { keys: ["items"], itemCount: 0, itemKeys: [], currency: false, value: false },
    });
    const r = run(flow("prod", { a: [ev("add_to_cart")] }), flow("cand", { a: [bare] }));
    expect(r.issues).toHaveLength(1);
    const d = r.issues[0]?.details ?? "";
    expect(d).toContain("ecommerce keys missing on cand: currency, value");
    expect(d).toContain("cand has no items");
    expect(d).toContain("currency present on prod");
    expect(d).toContain("value present on prod");
  });

  it("is skipped, never a pass, when neither side has a dataLayer", () => {
    const r = run(flow("prod"), flow("cand"));
    expect(r.status).toBe("skipped");
    expect(r.issues).toEqual([]);
  });

  it("is skipped on a single side", () => {
    expect(run(flow("prod", { a: [ev("view_item")] }), undefined).status).toBe("skipped");
  });

  it("cand with no dataLayer traffic is one finding per flow, not one per event", () => {
    const r = run(
      flow("prod", { a: [ev("view_item")], b: [ev("add_to_cart")] }),
      flow("cand", { a: [], b: [] }),
    );
    expect(r.issues.map((i) => i.id.split(":")[1])).toEqual(["absent"]);
  });

  it("absent cand: every step of the flow is unjudged or carries the finding, never a pass", () => {
    const p = flow("prod", { a: [ev("view_item")], b: [ev("add_to_cart")] });
    const c = flow("cand", { a: [], b: [] });
    const dev = datalayerDiff(
      makeContext({
        prodFlows: [p],
        candFlows: [c],
        viewports: ["mobile"],
        prodPages: [],
        candPages: [{ url: "http://localhost:3000/" } as never],
      }),
    );
    expect(dev.status).not.toBe("pass");
    expect(dev.passed ?? 0).toBe(0);
    const live = run(p, c);
    expect(live.status).toBe("fail");
    expect(live.compared).toBe(1);
    expect(live.passed).toBe(0);
  });

  it("names flows without step events as not covered", () => {
    const home: FlowCapture = { ...flow("prod"), flow: "homepage", steps: [] };
    const r = run(
      { ...flow("prod", { a: [ev("view_item")] }) },
      flow("cand", { a: [ev("view_item")] }),
    );
    expect(r.summary).not.toContain("not covered");
    const r2 = datalayerDiff(
      makeContext({
        prodFlows: [flow("prod", { a: [ev("view_item")] }), home],
        candFlows: [flow("cand", { a: [ev("view_item")] }), { ...home, side: "cand" }],
        viewports: ["mobile"],
      }),
    );
    expect(r2.summary).toContain("not covered (flow has no step events): homepage");
  });

  it("a flow that has steps but emitted no step events (plp) is named as not covered", () => {
    const plp = (side: Side): FlowCapture => ({
      ...flow(side, { a: [ev("view_item_list")] }),
      flow: "plp",
      dataLayerCovered: false,
    });
    const r = datalayerDiff(
      makeContext({
        prodFlows: [flow("prod", { a: [ev("view_item")] }), plp("prod")],
        candFlows: [flow("cand", { a: [ev("view_item")] }), plp("cand")],
        viewports: ["mobile"],
      }),
    );
    expect(r.summary).toContain("plp");
    expect(r.summary).toContain("not covered");
  });

  it("a flow cut short by its deadline (coverage unknown) on either side is inconclusive, never judged", () => {
    const cut = (f: FlowCapture): FlowCapture => ({ ...f, dataLayerCovered: undefined });
    const prod = flow("prod", { a: [ev("view_item")] });
    const cand = flow("cand", { a: [] });
    for (const [p, c] of [
      [cut(prod), cand],
      [prod, cut(cand)],
    ] as const) {
      const r = run(p, c);
      expect(r.issues).toEqual([]); // not even a "missing" finding
      expect(r.status).toBe("skipped");
      expect(r.compared).toBe(0);
      expect(r.inconclusive).toBe(1);
      expect(r.summary).toContain("coverage unknown");
    }
  });

  it("a flow not covered on CAND only is inconclusive too (prod's flag alone used to decide)", () => {
    const cand = { ...flow("cand", { a: [] }), dataLayerCovered: false };
    const r = run(flow("prod", { a: [ev("view_item")] }), cand);
    expect(r.issues).toEqual([]);
    expect(r.compared).toBe(0);
    expect(r.inconclusive).toBe(1);
    expect(r.summary).toContain("not covered");
  });

  it("a step that did not run on cand is inconclusive, not compared", () => {
    const c = flow("cand", { a: [] }, "skipped");
    const r = run(flow("prod", { a: [ev("view_item")] }), c);
    expect(r.compared).toBe(0);
    expect(r.inconclusive).toBe(1);
    expect(r.status).toBe("skipped");
  });
});

describe("analytics sink", () => {
  it.each([
    "https://www.google-analytics.com/g/collect?v=2",
    "https://region1.google-analytics.com/g/collect?v=2",
    "https://www.google-analytics.com/collect?v=1",
    "https://www.facebook.com/tr/?id=1",
    "https://analytics.google.com/g/collect?v=2",
  ])("blocks %s", (u) => expect(ANALYTICS_SINK_URL.test(u)).toBe(true));
  it.each([
    "https://www.googletagmanager.com/gtm.js?id=GTM-X",
    "https://www.googletagmanager.com/gtag/js?id=G-X",
    "https://connect.facebook.net/en_US/fbevents.js",
    "https://shop.example.com/api/collect",
    "https://shop.example.com/out?u=https://www.google-analytics.com/g/collect",
    "https://evilgoogle-analytics.com/g/collect",
  ])("lets %s through", (u) => expect(ANALYTICS_SINK_URL.test(u)).toBe(false));

  it("with purchase-journey off, only the e-commerce events are left out, and that is said", () => {
    const pv = { event: "page_view", keys: [] };
    const off = (p: FlowCapture, c: FlowCapture) =>
      datalayerDiff({
        ...makeContext({ prodFlows: [p], candFlows: [c], viewports: ["mobile"] }),
        capabilitiesOff: { "purchase-journey": { reason: "siteProfile: content", source: "default" } },
      });
    const excluded = { capability: "purchase-journey", reason: "siteProfile: content", part: "e-commerce events" };

    const lost = off(flow("prod", { pdp: [ev("view_item"), pv] }), flow("cand", { pdp: [ev("x")] }));
    expect(lost.issues.map((i) => i.id)).toEqual(["datalayer-diff:missing:mobile/purchase-journey/pdp:page_view"]);
    expect(lost).toMatchObject({ status: "warn", excluded });

    // Only commerce events on the page: nothing was compared, so it is not a pass.
    const none = off(flow("prod", { pdp: [ev("view_item")] }), flow("cand", { pdp: [ev("view_item")] }));
    expect(none).toMatchObject({ status: "skipped", issues: [], excluded });
    expect(none.summary).toContain("e-commerce events excluded: purchase-journey is off");
  });
});
