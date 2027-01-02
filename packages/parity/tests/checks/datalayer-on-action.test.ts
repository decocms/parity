import { describe, expect, it } from "vitest";
import { datalayerOnAction } from "../../src/checks/datalayer-on-action.ts";
import { runCheckTimed } from "../../src/checks/index.ts";
import type { ActionEvents, DataLayerEvent, PageCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePairedPages } from "../helpers/make-page-capture.ts";

const ev = (event: string, ...keys: string[]): DataLayerEvent => ({ event, keys });
const did = (action: ActionEvents["action"], ...dataLayer: DataLayerEvent[]): ActionEvents => ({
  ...{ action, done: true, dataLayer },
});
const not = (action: ActionEvents["action"], reason: string): ActionEvents => ({
  ...{ action, done: false, reason, dataLayer: [] },
});
const add = ev("acmeAdd", "product");

const ctxOf = (
  prod: ActionEvents[] | undefined,
  cand: ActionEvents[] | undefined,
  over: { prod?: Partial<PageCapture>; cand?: Partial<PageCapture>; ctx?: object } = {},
) => {
  const pair = makePairedPages({
    prodOver: { dataLayer: [], dataLayerActions: prod, ...over.prod },
    candOver: { dataLayer: [], dataLayerActions: cand, ...over.cand },
  });
  return {
    ...makeContext({ prodPages: [pair.prod], candPages: [pair.cand] }),
    tagsBlocked: true,
    ...over.ctx,
  };
};
const run = (...a: Parameters<typeof ctxOf>) => datalayerOnAction(ctxOf(...a));

describe("datalayer-on-action", () => {
  it("a button that pushes nothing is a finding that names the event, its keys and the action", () => {
    const r = run([did("buy", add)], [did("buy")]);
    expect(r).toMatchObject({ status: "warn", compared: 1, passed: 0 });
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({
      ...{ id: "datalayer-on-action:missing:/::mobile:buy:acmeAdd", page: "/::mobile" },
      ...{ category: "functional", severity: "medium" },
    });
    expect(r.issues[0]?.summary).toContain("when the buy button is pressed");
    expect(r.issues[0]?.details).toContain("`acmeAdd`; keys: product");
    expect(run([did("buy", ev("add_to_cart"))], [did("buy")]).status).toBe("fail");
  });

  it("judges an event pushed once on load and again by the action: a product view by a variant", () => {
    const view = ev("view_item", "ecommerce");
    const r = run([did("variant", view)], [did("variant")], { prod: { dataLayer: [view] }, cand: { dataLayer: [view] } });
    expect(r.issues.map((i) => i.id.split(":")[1])).toEqual(["missing"]);
  });

  it("files an event pushed twice for one action, and missing keys", () => {
    const r = run([did("variant", add)], [did("variant", ev("acmeAdd"), ev("acmeAdd"))]);
    expect(r.issues.map((i) => i.id.split(":")[1])).toEqual(["duplicate", "shape"]);
  });

  it("false positives: what production does not do every time, by the action alone, or only in another place", () => {
    const clean = (...a: Parameters<typeof ctxOf>) => expect(run(...a).issues).toEqual([]);
    const other = ev("acmeOther");
    // In only one of production's two loads.
    clean([did("buy", add, other)], [did("buy", add)], {
      prod: { dataLayerActionsAgain: [did("buy", add)] },
    });
    // A carousel's impression in the window of an action: production pushes it again and again on load too.
    clean([did("buy", add, other)], [did("buy", add)], { prod: { dataLayer: [other, other] } });
    // Production repeats it; the candidate has one of its own.
    clean([did("buy", add, add)], [did("buy", add, add, add, ev("own"))]);
    // The cart opens by itself after buying on one side, and by a click on the other.
    clean([did("buy", add), did("cart", ev("view_cart"))], [did("buy", add, ev("view_cart")), did("cart")]);
    // The two lists show different products first, and one has no discount.
    const pick = (...itemKeys: string[]): DataLayerEvent => ({
      ...ev("select_item", "ecommerce"),
      ecommerce: { keys: ["items"], itemCount: 1, itemKeys, currency: false, value: false },
    });
    clean([did("product-click", pick("id", "discount"))], [did("product-click", pick("id"))]);
  });

  it("an event of another gesture does not stand in for the action's", () => {
    const r = run([did("variant", add), did("buy", ev("b"))], [did("variant"), did("buy", ev("b"), add)]);
    expect(r.issues.map((i) => i.id.split(":").slice(-2).join(":"))).toEqual(["variant:acmeAdd"]);
  });

  it("an action that could not be made on cand is inconclusive with the reason, never a missing event", () => {
    const r = run([did("buy", add)], [not("buy", "no buy button was found")]);
    expect(r).toMatchObject({ status: "skipped", compared: 0, inconclusive: 1 });
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({ inconclusive: true, severity: "low" });
    expect(r.issues[0]?.summary).toContain("no buy button was found");
  });

  it("nothing judged is never a pass, and says which", async () => {
    const cases: Array<[ReturnType<typeof ctxOf>, RegExp]> = [
      [ctxOf([did("buy", add)], [did("buy", add)], { ctx: { tagsBlocked: undefined } }), /tags were not blocked/],
      [ctxOf(undefined, [did("buy", add)]), /production's actions were not recorded/],
      [ctxOf([not("buy", "the buy button is disabled")], [did("buy")]), /not recorded on production: the buy button is disabled/],
      [ctxOf([did("buy")], [did("buy")]), /production pushes nothing/],
      [ctxOf([did("buy", add)], undefined), /cand was not probed/],
      [ctxOf([did("buy", add)], undefined, { cand: { status: 500 } }), /cand answered 500/],
    ];
    for (const [ctx, why] of cases) {
      const r = await runCheckTimed(datalayerOnAction, ctx);
      expect(r.status, String(why)).toBe("skipped");
      expect(r.summary).toMatch(why);
      expect(r.issues).toEqual([]);
    }
  });

  it("with the purchase journey off buying and the cart are left out, and a product click is not", () => {
    const capabilitiesOff = { "purchase-journey": { reason: "a catalog" } };
    const r = run(
      [did("product-click", ev("acmeClick"), ev("select_item")), did("buy", add), did("cart", ev("c"))],
      [did("product-click")],
      { ctx: { capabilitiesOff } },
    );
    expect(r.issues.map((i) => i.id.split(":").at(-1))).toEqual(["acmeClick"]);
    expect(r.excluded?.capability).toBe("purchase-journey");
  });
});
