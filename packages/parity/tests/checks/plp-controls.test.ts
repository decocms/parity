import { describe, expect, it } from "vitest";
import { plpControls } from "../../src/checks/plp-controls.ts";
import type { FlowCapture, StepCapture, Viewport } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

type Side = "prod" | "cand";
const ids = (...xs: string[]) => xs.map((x) => `/p-${x}/p`);
const BEFORE = ids("a", "b", "c", "d", "e", "f", "g", "h");
const AFTER = ids("c", "e", "a", "h", "b", "d", "g", "f");
const ASC = [10, 20, 30, 40, 50, 60, 70, 80];

function filters(
  side: Side,
  detail: Record<string, unknown>,
  status: StepCapture["status"] = "ok",
  vp: Viewport = "mobile",
): StepCapture {
  return {
    step: 5,
    name: "open-filters",
    side,
    viewport: vp,
    status,
    durationMs: 1,
    screenshotPath: "",
    detail,
  };
}
function sort(
  side: Side,
  detail: Record<string, unknown>,
  status: StepCapture["status"] = "ok",
  vp: Viewport = "mobile",
): StepCapture {
  return {
    step: 6,
    name: "apply-sort",
    side,
    viewport: vp,
    status,
    durationMs: 1,
    screenshotPath: "",
    detail,
  };
}
function flow(
  side: Side,
  steps: StepCapture[],
  vp: Viewport = "mobile",
  withListing = true,
): FlowCapture {
  return {
    flow: "plp",
    side,
    viewport: vp,
    pages: withListing
      ? [makePageCapture({ side, viewport: vp, url: "https://x.test/relogio/masculino" })]
      : [],
    steps,
    totalDurationMs: 1,
  };
}

const OPENS = {
  triggerFound: true,
  alreadyVisible: false,
  obscured: false,
  opened: true,
  openedKind: "dialog",
};
const DEAD = { triggerFound: true, alreadyVisible: false, obscured: false, opened: false };
const VISIBLE = { triggerFound: false, alreadyVisible: true, facetsBefore: 9 };
const NO_TRIGGER = { triggerFound: false, alreadyVisible: false, reason: "no-trigger" };
const NO_SORT = { controlFound: false, reason: "no-control" };
const REACTS = {
  controlFound: true,
  isPrice: true,
  direction: "asc",
  before: BEFORE,
  after: AFTER,
  pricesAfter: ASC,
  urlChanged: true,
  labelChanged: true,
  fullNavigation: false,
};
const sortOf = (over: Record<string, unknown>) => ({ ...REACTS, ...over });

function run(
  prod: StepCapture[] | null,
  cand: StepCapture[] | null,
  viewports: Viewport[] = ["mobile"],
) {
  return plpControls(
    makeContext({
      viewports,
      prodFlows: prod ? [flow("prod", prod)] : [],
      candFlows: cand ? [flow("cand", cand)] : [],
    }),
  );
}
// Filters alone: the sort step is clean on both sides so only the filter verdict moves.
const withSortOk = (side: Side, f: StepCapture) => [f, sort(side, REACTS)];
const live = (r: ReturnType<typeof run>) => r.issues.filter((i) => !i.inconclusive);

describe("plp-controls: scope", () => {
  it("is skipped, never pass, when the plp flow was not part of the run", () => {
    const r = plpControls(makeContext());
    expect(r.status).toBe("skipped");
    expect(r.summary).toMatch(/plp flow was not part/);
  });

  it("is skipped with the reason when a plp flow ran but recorded neither control step (no listing page visited)", () => {
    const r = plpControls(
      makeContext({
        prodFlows: [flow("prod", [], "mobile", false)],
        candFlows: [flow("cand", [], "mobile", false)],
      }),
    );
    expect(r.status).toBe("skipped");
    expect(r.compared).toBe(0);
    expect(r.summary).toMatch(/nothing compared: .*no (open-filters|apply-sort) step recorded/);
  });

  it("never passes when every control was unjudgeable on prod", () => {
    const r = run(
      [filters("prod", NO_TRIGGER, "skipped"), sort("prod", NO_SORT, "skipped")],
      [filters("cand", OPENS), sort("cand", REACTS)],
    );
    expect(r.status).toBe("skipped");
    expect(r.compared).toBe(0);
    expect(r.inconclusive).toBe(2);
    expect(live(r)).toEqual([]);
  });
});

describe("plp-controls: filters", () => {
  it("flags a trigger that does nothing on cand while prod opens a drawer: high", () => {
    const r = run(
      withSortOk("prod", filters("prod", OPENS)),
      withSortOk("cand", filters("cand", DEAD)),
    );
    expect(r.status).toBe("fail");
    const i = live(r);
    expect(i).toHaveLength(1);
    expect(i[0]!.id).toBe("plp-controls:mobile:filters:dead-control");
    expect(i[0]!.severity).toBe("high");
    expect(r.compared).toBe(2);
    expect(r.passed).toBe(1);
  });

  it("is silent when both open a drawer with different markup (dialog vs fixed panel)", () => {
    const r = run(
      withSortOk("prod", filters("prod", { ...OPENS, openedKind: "dialog" })),
      withSortOk("cand", filters("cand", { ...OPENS, openedKind: "panel", panel: "div.fixed" })),
    );
    expect(r.status).toBe("pass");
    expect(r.compared).toBe(2);
    expect(r.passed).toBe(2);
  });

  it("is silent when the facets are already visible on both sides (desktop sidebar)", () => {
    const desk = (side: Side) => [
      filters(side, VISIBLE, "ok", "desktop"),
      sort(side, REACTS, "ok", "desktop"),
    ];
    const r = plpControls(
      makeContext({
        viewports: ["desktop"],
        prodFlows: [flow("prod", desk("prod"), "desktop")],
        candFlows: [flow("cand", desk("cand"), "desktop")],
      }),
    );
    expect(r.status).toBe("pass");
    expect(r.compared).toBe(2);
  });

  it("is silent when prod shows a sidebar and cand a working drawer", () => {
    const r = run(
      withSortOk("prod", filters("prod", VISIBLE)),
      withSortOk("cand", filters("cand", OPENS)),
    );
    expect(r.status).toBe("pass");
  });

  it("reports a click received by a consent banner as a blocked click, not as a dead filter", () => {
    const r = run(
      withSortOk("prod", filters("prod", OPENS)),
      withSortOk("cand", filters("cand", { ...DEAD, obscured: true, hit: "div#cookie-consent" })),
    );
    const i = live(r);
    expect(i).toHaveLength(1);
    expect(i[0]!.id).toBe("plp-controls:mobile:filters:blocked-click");
    expect(i[0]!.severity).toBe("medium");
    expect(i[0]!.summary).toMatch(/intercepted .*div#cookie-consent/);
    expect(i.some((x) => x.id.endsWith("dead-control"))).toBe(false);
    expect(r.status).toBe("warn");
  });

  it("is inconclusive, not a finding, when prod's own click was intercepted", () => {
    const r = run(
      withSortOk("prod", filters("prod", { ...DEAD, obscured: true, hit: "div#cookie-consent" })),
      withSortOk("cand", filters("cand", DEAD)),
    );
    expect(live(r)).toEqual([]);
    expect(r.inconclusive).toBe(1);
  });

  it("is inconclusive when prod's own trigger is dead (nothing proves it can open)", () => {
    const r = run(
      withSortOk("prod", filters("prod", DEAD)),
      withSortOk("cand", filters("cand", DEAD)),
    );
    expect(live(r)).toEqual([]);
    expect(r.inconclusive).toBe(1);
    expect(r.passed).toBe(1);
  });

  it("flags a control missing on cand as medium, and nothing when it is missing on prod", () => {
    const missing = run(
      withSortOk("prod", filters("prod", OPENS)),
      withSortOk("cand", filters("cand", NO_TRIGGER, "skipped")),
    );
    expect(live(missing)[0]!.id).toBe("plp-controls:mobile:filters:control-missing");
    expect(live(missing)[0]!.severity).toBe("medium");
    const onProd = run(
      withSortOk("prod", filters("prod", NO_TRIGGER, "skipped")),
      withSortOk("cand", filters("cand", OPENS)),
    );
    expect(live(onProd)).toEqual([]);
    expect(onProd.inconclusive).toBe(1);
  });
});

describe("plp-controls: sort", () => {
  const okFilters = (side: Side) => filters(side, OPENS);

  it("flags a sort that changes cand's URL and label but not the order while prod reorders: high", () => {
    const r = run(
      [okFilters("prod"), sort("prod", REACTS)],
      [
        okFilters("cand"),
        sort("cand", sortOf({ after: BEFORE, pricesAfter: [30, 10, 20, 80, 40, 50, 60, 70] })),
      ],
    );
    expect(r.status).toBe("fail");
    const i = live(r);
    expect(i).toHaveLength(1);
    expect(i[0]!.id).toBe("plp-controls:mobile:sort:no-reorder");
    expect(i[0]!.severity).toBe("high");
    expect(i[0]!.summary).toMatch(/changes cand's URL or label but not the product order/);
    // the recorded evidence travels with the finding
    expect(i[0]!.details).toContain(BEFORE[0]);
    expect(i[0]!.details).toContain(AFTER[0]);
  });

  it("flags a sort that does nothing at all (no URL, label or order change) as high", () => {
    const r = run(
      [okFilters("prod"), sort("prod", REACTS)],
      [
        okFilters("cand"),
        sort("cand", sortOf({ after: BEFORE, urlChanged: false, labelChanged: false })),
      ],
    );
    expect(live(r)[0]!.summary).toMatch(/does nothing on cand/);
    expect(live(r)[0]!.severity).toBe("high");
  });

  it("flags a price sort that reorders but whose prices are not in order, while prod's are: medium", () => {
    const r = run(
      [okFilters("prod"), sort("prod", REACTS)],
      [okFilters("cand"), sort("cand", sortOf({ pricesAfter: [80, 20, 70, 10, 60, 30, 50, 40] }))],
    );
    const i = live(r);
    expect(i).toHaveLength(1);
    expect(i[0]!.id).toBe("plp-controls:mobile:sort:price-order");
    expect(i[0]!.severity).toBe("medium");
    expect(r.status).toBe("warn");
  });

  it("tolerates one out-of-place price (a promotional price outside the sort key)", () => {
    const r = run(
      [okFilters("prod"), sort("prod", REACTS)],
      [okFilters("cand"), sort("cand", sortOf({ pricesAfter: [10, 20, 30, 25, 50, 60, 70, 80] }))],
    );
    expect(r.status).toBe("pass");
  });

  it("is silent when prod's sort is a full navigation and cand's is client-side and both end reordered", () => {
    const r = run(
      [okFilters("prod"), sort("prod", sortOf({ fullNavigation: true }))],
      [okFilters("cand"), sort("cand", sortOf({ fullNavigation: false }))],
    );
    expect(r.status).toBe("pass");
    expect(r.passed).toBe(2);
  });

  it("does not read an infinite-scroll list that slid between reads as unsorted (compare the intersection)", () => {
    const slid = ids("x", "a", "b", "c", "d", "e", "f", "g");
    const r = run(
      [okFilters("prod"), sort("prod", REACTS)],
      [okFilters("cand"), sort("cand", sortOf({ after: slid, pricesAfter: [] }))],
    );
    expect(live(r)).toEqual([]);
    expect(r.inconclusive).toBe(1);
  });

  it("does not read a prod list that slid as a sort that worked, so cand is not compared against it", () => {
    const slid = ids("x", "a", "b", "c", "d", "e", "f", "g");
    const r = run(
      [okFilters("prod"), sort("prod", sortOf({ after: slid }))],
      [okFilters("cand"), sort("cand", sortOf({ after: BEFORE }))],
    );
    expect(live(r)).toEqual([]);
    expect(r.inconclusive).toBe(1);
  });

  it("is inconclusive when prod's own sort does not reorder or the list has fewer than 2 products", () => {
    const dead = run(
      [okFilters("prod"), sort("prod", sortOf({ after: BEFORE }))],
      [okFilters("cand"), sort("cand", sortOf({ after: BEFORE }))],
    );
    expect(live(dead)).toEqual([]);
    expect(dead.inconclusive).toBe(1);
    const tiny = run(
      [okFilters("prod"), sort("prod", sortOf({ before: ids("a"), after: ids("a") }))],
      [okFilters("cand"), sort("cand", REACTS)],
    );
    expect(live(tiny)).toEqual([]);
    expect(tiny.inconclusive).toBe(1);
  });

  it("flags a sort control missing on cand as medium; missing on prod is inconclusive", () => {
    const onCand = run(
      [okFilters("prod"), sort("prod", REACTS)],
      [okFilters("cand"), sort("cand", NO_SORT, "skipped")],
    );
    expect(live(onCand)[0]!.id).toBe("plp-controls:mobile:sort:control-missing");
    expect(live(onCand)[0]!.severity).toBe("medium");
    const onProd = run(
      [okFilters("prod"), sort("prod", NO_SORT, "skipped")],
      [okFilters("cand"), sort("cand", REACTS)],
    );
    expect(live(onProd)).toEqual([]);
    expect(onProd.inconclusive).toBe(1);
  });

  it("judges each viewport on its own: a defect on desktop only is filed on desktop", () => {
    const side = (s: Side) => [
      flow(s, [filters(s, OPENS), sort(s, REACTS)], "mobile"),
      flow(
        s,
        [
          filters(s, s === "prod" ? OPENS : DEAD, "ok", "desktop"),
          sort(s, REACTS, "ok", "desktop"),
        ],
        "desktop",
      ),
    ];
    const r = plpControls(
      makeContext({
        viewports: ["mobile", "desktop"],
        prodFlows: side("prod"),
        candFlows: side("cand"),
      }),
    );
    expect(live(r).map((i) => i.id)).toEqual(["plp-controls:desktop:filters:dead-control"]);
    expect(r.compared).toBe(4);
    expect(r.passed).toBe(3);
  });
});

describe("plp-controls: single-site (parity e2e)", () => {
  it("flags a trigger that took the click and opened nothing", () => {
    const r = run(null, withSortOk("cand", filters("cand", DEAD)));
    expect(live(r)[0]!.id).toBe("plp-controls:mobile:filters:dead-control");
    expect(r.summary).toMatch(/single-site/);
  });

  it("flags a price sort that leaves the order unchanged, unless the list was already in that order", () => {
    const dead = sort(
      "cand",
      sortOf({ after: BEFORE, pricesBefore: [30, 10, 20, 80, 40, 50, 60, 70] }),
    );
    expect(live(run(null, [filters("cand", OPENS), dead]))[0]!.id).toBe(
      "plp-controls:mobile:sort:no-reorder",
    );
    const already = sort("cand", sortOf({ after: BEFORE, pricesBefore: ASC }));
    const r = run(null, [filters("cand", OPENS), already]);
    expect(live(r)).toEqual([]);
    expect(r.inconclusive).toBe(1);
  });

  it("flags a price sort whose prices are not monotonic, and passes a clean one", () => {
    const bad = run(null, [
      filters("cand", OPENS),
      sort("cand", sortOf({ pricesAfter: [80, 20, 70, 10, 60, 30, 50, 40] })),
    ]);
    expect(live(bad)[0]!.id).toBe("plp-controls:mobile:sort:price-order");
    const good = run(null, [filters("cand", OPENS), sort("cand", REACTS)]);
    expect(good.status).toBe("pass");
    expect(good.passed).toBe(2);
  });

  it("does not call a missing control a defect on its own", () => {
    const r = run(null, [filters("cand", NO_TRIGGER, "skipped"), sort("cand", NO_SORT, "skipped")]);
    expect(live(r)).toEqual([]);
    expect(r.status).toBe("skipped");
  });
});

describe("plp-controls: root cause shared with plp-sorting", () => {
  it("tags sort:no-reorder with the listing's sort root cause, and nothing else", () => {
    const r = run(
      [filters("prod", OPENS), sort("prod", REACTS)],
      [filters("cand", DEAD), sort("cand", sortOf({ after: BEFORE }))],
    );
    const byId = Object.fromEntries(live(r).map((i) => [i.id.split(":").slice(2).join(":"), i]));
    expect(byId["sort:no-reorder"]!.rootCause).toBe("plp-sort-no-reorder:/relogio/masculino");
    expect(byId["filters:dead-control"]!.rootCause).toBeUndefined();
  });
});
