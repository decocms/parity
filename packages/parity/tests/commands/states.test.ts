import { describe, expect, it } from "vitest";
import { type StateEffect, diffEffects, statesVerdict } from "../../src/commands/states.ts";

/**
 * By default every change is read on the hovered element (not revealed), which
 * is the comparable case. `revealedProps` marks the ones that came in with
 * content the hover opened.
 */
const effect = (
  target: string,
  properties: string[],
  label: string | null = null,
  opts: { uncomparableProps?: string[]; renumberedNodes?: number } = {},
): StateEffect => {
  const uncomparable = new Set(opts.uncomparableProps ?? []);
  return {
    target,
    label,
    changedProps: properties.length,
    properties: [...properties].sort(),
    changes: [...properties].sort().map((prop) => ({
      node: uncomparable.has(prop) ? `${target}>panel[0]` : target,
      prop,
      comparable: !uncomparable.has(prop),
    })),
    renumberedNodes: opts.renumberedNodes ?? uncomparable.size,
  };
};

/** Hovered, and nothing moved — the evidence that separates LOST from UNPAIRED. */
const inertEffect = (target: string, label: string | null = null): StateEffect => ({
  target,
  label,
  changedProps: 0,
  properties: [],
  changes: [],
  renumberedNodes: 0,
});

describe("diffEffects", () => {
  // "The hover is gone" is the point of the command — but only when the cand
  // element was actually found and stayed inert. With no cand element at all
  // this is UNPAIRED: see the LOST vs UNPAIRED block below for why that
  // distinction is load-bearing rather than pedantic.
  it("reports an effect prod has and cand lost", () => {
    const { lost, unpaired, added, changed } = diffEffects(
      [effect("nav>a[0]", ["color", "background-color"], "Sale")],
      [inertEffect("nav>a[0]", "Sale")],
    );
    expect(lost.map((e) => e.target)).toEqual(["nav>a[0]"]);
    expect(lost[0]?.properties).toEqual(["background-color", "color"]);
    expect(unpaired).toEqual([]);
    expect(added).toEqual([]);
    expect(changed).toEqual([]);
  });

  it("reports an effect the migration added", () => {
    const { added, lost } = diffEffects([], [effect("nav>a[0]", ["transform"])]);
    expect(added.map((e) => e.target)).toEqual(["nav>a[0]"]);
    expect(lost).toEqual([]);
  });

  it("reports an effect whose property set changed", () => {
    const { changed, lost, added } = diffEffects(
      [effect("nav>a[0]", ["color", "text-decoration-line"])],
      [effect("nav>a[0]", ["color"])],
    );
    expect(changed).toHaveLength(1);
    expect(changed[0]?.prod.properties).toEqual(["color", "text-decoration-line"]);
    expect(changed[0]?.cand.properties).toEqual(["color"]);
    expect(lost).toEqual([]);
    expect(added).toEqual([]);
  });

  it("is clean when both sides move the same properties", () => {
    const both = [effect("nav>a[0]", ["color"]), effect("nav>a[1]", ["opacity"])];
    const { lost, added, changed } = diffEffects(both, structuredClone(both));
    expect([lost, added, changed]).toEqual([[], [], []]);
  });

  // Effects are recorded per hovered element, and the same element is only
  // hovered once per side, so a target seen on both sides must never also be
  // counted as added.
  it("never counts a matched target as added", () => {
    const { added } = diffEffects(
      [effect("a", ["color"])],
      [effect("a", ["color"]), effect("b", ["opacity"])],
    );
    expect(added.map((e) => e.target)).toEqual(["b"]);
  });
});

describe("effect target paths", () => {
  // The box-tree and motion readers walk DOWN from the selector, so a hover
  // effect's path has to be built by walking UP and stopping there. Walking to
  // `document` produced `body[0]>section[3]>div[0]>header[0]>…` against their
  // `header>…`, so the two tables could not be cross-referenced — which was the
  // whole reason for rebuilding the path. Found by running the command against
  // a live migration, not by reading it.
  it("is selector-relative and rooted at the selector's own tag", () => {
    const effects = [
      effect("header>div[0]>div[1]>nav[0]>ul[0]>li[0]>button[0]", ["color"], "New In"),
    ];
    const { unpaired } = diffEffects(effects, []);
    expect(unpaired[0]?.target.startsWith("header")).toBe(true);
    expect(unpaired[0]?.target).not.toContain("body[");
  });

  // Pairing is by exact path, so a prod path rooted at the selector and a cand
  // path rooted at `document` would never match and every effect would read as
  // both lost and added.
  it("pairs prod and cand effects that share a selector-relative path", () => {
    const p = [effect("header>nav[0]>a[0]", ["color"])];
    const c = [effect("header>nav[0]>a[0]", ["color"])];
    const { lost, added, changed } = diffEffects(p, c);
    expect([lost, added, changed]).toEqual([[], [], []]);
  });
});

describe("diffEffects — cross-stack pairing", () => {
  // The real case, from a live deco-fresh → FastStore migration. Prod's nav
  // items are `<button>`s that open a menu; the port made them `<a>`s that also
  // navigate — a deliberate difference. Path-only pairing reported five working
  // hovers as lost and eight as added, with zero changed: the most misleading
  // output the command can produce, because "cand moves nothing" reads as a
  // defect rather than as a pairing failure.
  it("pairs across a changed element type by label", () => {
    const p = [effect("header>div[1]>nav[0]>ul[0]>li[0]>button[0]", ["color", "opacity"], "New In")];
    const c = [effect("header>div[0]>nav[0]>ul[0]>li[0]>a[0]", ["color"], "New In")];
    const { lost, added, changed } = diffEffects(p, c);
    expect(lost).toEqual([]);
    expect(added).toEqual([]);
    expect(changed).toHaveLength(1);
    expect(changed[0]?.prod.properties).toEqual(["color", "opacity"]);
    expect(changed[0]?.cand.properties).toEqual(["color"]);
  });

  it("prefers an exact path match over a label match", () => {
    const p = [effect("header>a[0]", ["color"], "Shop")];
    const c = [effect("header>a[0]", ["color"], "Shop"), effect("header>div[0]>a[0]", ["opacity"], "Shop")];
    const { changed, added } = diffEffects(p, c);
    expect(changed).toEqual([]);
    expect(added.map((e) => e.target)).toEqual(["header>div[0]>a[0]"]);
  });

  it("ignores a label repeated on the cand side", () => {
    const p = [effect("header>button[0]", ["color"], "Buy")];
    const c = [effect("header>a[0]", ["color"], "Buy"), effect("header>a[1]", ["color"], "Buy")];
    const { lost, unpaired, added } = diffEffects(p, c);
    // Unpaired, not lost: an ambiguous label is a failure to identify the
    // element, which is not evidence that it stopped reacting.
    expect(lost).toEqual([]);
    expect(unpaired).toHaveLength(1);
    expect(added).toHaveLength(2);
  });

  // Two prod effects sharing a label must not both claim the single cand
  // effect: the first pairs, the second is genuinely unmatched. Props differ
  // here so the pair lands in `changed` and both outcomes are visible at once.
  it("never pairs one cand effect with two prod effects", () => {
    const p = [
      effect("header>button[0]", ["color", "opacity"], "Buy"),
      effect("header>button[1]", ["color", "opacity"], "Buy"),
    ];
    const c = [effect("header>a[0]", ["color"], "Buy")];
    const { lost, unpaired, added, changed } = diffEffects(p, c);
    expect(changed).toHaveLength(1);
    expect(lost).toEqual([]);
    expect(unpaired.map((e) => e.target)).toEqual(["header>button[1]"]);
    expect(added).toEqual([]);
  });

  // Renamed from "genuinely lost": nothing pairing is precisely the case that
  // is NOT genuinely lost, and the old name encoded the bug.
  it("reports an unmatched prod effect as unpaired, never as lost", () => {
    const p = [effect("header>button[0]", ["color"], "Only in prod")];
    const d = diffEffects(p, []);
    expect(d.lost).toEqual([]);
    expect(d.unpaired).toHaveLength(1);
  });
});

describe("diffEffects — LOST vs UNPAIRED", () => {
  const inert = inertEffect;

  // The distinction the whole verdict split exists for. A cand element that was
  // hovered and moved nothing is evidence; a cand element we never found is the
  // absence of evidence. Calling the second one LOST is a confident wrong
  // finding, and it costs more than a gap because it sends someone to rewrite
  // working code.
  it("calls it LOST only when the cand element was hovered and stayed inert", () => {
    const p = [effect("header>a[0]", ["color"], "Buy")];
    const c = [inert("header>a[0]", "Buy")];
    const d = diffEffects(p, c);
    expect(d.lost.map((e) => e.label)).toEqual(["Buy"]);
    expect(d.unpaired).toEqual([]);
  });

  it("calls it UNPAIRED when no counterpart was found at all", () => {
    const d = diffEffects([effect("header>a[0]", ["color"], "Buy")], []);
    expect(d.lost).toEqual([]);
    expect(d.unpaired.map((e) => e.label)).toEqual(["Buy"]);
  });

  it("keeps UNPAIRED out of LOST even when several prod effects go unmatched", () => {
    const p = [
      effect("header>button[0]", ["color"], "A"),
      effect("header>button[1]", ["color"], "B"),
      effect("header>button[2]", ["color"], "C"),
    ];
    const c = [inert("header>a[0]", "A")];
    const d = diffEffects(p, c);
    expect(d.lost.map((e) => e.label)).toEqual(["A"]);
    expect(d.unpaired.map((e) => e.label)).toEqual(["B", "C"]);
  });

  it("treats a no-op on both sides as agreement, not a finding", () => {
    const d = diffEffects([inert("header>a[0]", "Buy")], [inert("header>a[0]", "Buy")]);
    expect([d.lost, d.unpaired, d.added, d.changed]).toEqual([[], [], [], []]);
  });

  it("does not report a cand no-op as an ADDED effect", () => {
    const d = diffEffects([], [inert("header>a[0]"), effect("header>a[1]", ["color"])]);
    expect(d.added.map((e) => e.target)).toEqual(["header>a[1]"]);
  });
});

describe("diffEffects — what is comparable", () => {
  // Measured on production, not assumed. Hovering `Men` at 1440 and reading all
  // five nav items 900ms later: four move `rect.y` by 1px and nothing else; the
  // hovered one adds `background-color`. `font-size`, `letter-spacing`,
  // `line-height`, `opacity` and both margins are UNCHANGED on every item.
  //
  // They appeared in the diff because the hover inserts 64 nodes INSIDE the
  // header (69 descendants → 133, measured), which renumbers sibling indices —
  // so the same structural path resolves to a different element before and
  // after, and the "change" is two unrelated elements subtracted from each
  // other. Not a property-category problem, which is what the first version of
  // this rule guessed.
  it("quarantines properties read across a DOM mutation", () => {
    const p = [
      effect(
        "header>button[0]",
        ["rect.offsetY", "font-size", "letter-spacing", "grid-template-rows", "rect.height"],
        "Men",
        {
          uncomparableProps: ["font-size", "letter-spacing", "grid-template-rows", "rect.height"],
          renumberedNodes: 4,
        },
      ),
    ];
    const c = [effect("header>a[0]", ["background-color"], "Men")];
    const { changed } = diffEffects(p, c);
    expect(changed[0]?.onElement).toEqual(["rect.offsetY"]);
    expect(changed[0]?.notComparable).toEqual([
      "font-size",
      "grid-template-rows",
      "letter-spacing",
      "rect.height",
    ]);
  });

  // The inverse error the property-category split had to make: a nav item that
  // genuinely grows on hover was waved off because `rect.height` was on a list.
  // Read on the hovered element with no mutation, it is a finding.
  it("keeps a geometry change on the hovered element as a real finding", () => {
    const p = [effect("header>button[0]", ["rect.height", "color"], "Men")];
    const c = [effect("header>a[0]", ["color"], "Men")];
    const { changed } = diffEffects(p, c);
    expect(changed[0]?.onElement).toEqual(["rect.height"]);
    expect(changed[0]?.notComparable).toEqual([]);
  });

  // A hover that changes nothing structurally leaves every path stable, so the
  // whole diff is comparable however exotic the properties are.
  it("trusts the whole diff when the hover restructures nothing", () => {
    const p = [
      effect("header>button[0]", ["grid-template-rows", "font-size"], "Men", {
        renumberedNodes: 0,
      }),
    ];
    const c = [effect("header>a[0]", ["font-size"], "Men")];
    const { changed } = diffEffects(p, c);
    expect(changed[0]?.onElement).toEqual(["grid-template-rows"]);
    expect(changed[0]?.notComparable).toEqual([]);
  });

  // The hovered element's own path survives a mutation: the insertions are
  // inside or beside it, never in its ancestor chain.
  it("trusts the hovered element's own path even under mutation", () => {
    const p = [
      {
        ...effect("header>button[0]", ["background-color", "opacity"], "Men"),
        changes: [
          { node: "header>button[0]", prop: "background-color", comparable: true },
          { node: "header>panel[0]>span[3]", prop: "opacity", comparable: false },
        ],
        renumberedNodes: 1,
      },
    ];
    const c = [effect("header>a[0]", [], "Men")];
    const { changed, lost } = diffEffects(p, c);
    expect(lost.map((e) => e.label)).toEqual(["Men"]);
    expect(changed).toEqual([]);
  });

  it("reports properties cand moves that prod does not", () => {
    const p = [effect("header>button[0]", ["color"], "X")];
    const c = [effect("header>a[0]", ["color", "transform"], "X")];
    const { changed } = diffEffects(p, c);
    expect(changed[0]?.extra).toEqual(["transform"]);
    expect(changed[0]?.missing).toEqual([]);
  });
});

describe("diffEffects — LOST vs UNPAIRED", () => {
  const inert = inertEffect;

  // The distinction the whole verdict split exists for. A cand element that was
  // hovered and moved nothing is evidence; a cand element we never found is the
  // absence of evidence. Calling the second one LOST is a confident wrong
  // finding, and it costs more than a gap because it sends someone to rewrite
  // working code.
  it("calls it LOST only when the cand element was hovered and stayed inert", () => {
    const p = [effect("header>a[0]", ["color"], "Buy")];
    const c = [inert("header>a[0]", "Buy")];
    const d = diffEffects(p, c);
    expect(d.lost.map((e) => e.label)).toEqual(["Buy"]);
    expect(d.unpaired).toEqual([]);
  });

  it("calls it UNPAIRED when no counterpart was found at all", () => {
    const d = diffEffects([effect("header>a[0]", ["color"], "Buy")], []);
    expect(d.lost).toEqual([]);
    expect(d.unpaired.map((e) => e.label)).toEqual(["Buy"]);
  });

  it("keeps UNPAIRED out of LOST even when several prod effects go unmatched", () => {
    const p = [
      effect("header>button[0]", ["color"], "A"),
      effect("header>button[1]", ["color"], "B"),
      effect("header>button[2]", ["color"], "C"),
    ];
    const c = [inert("header>a[0]", "A")];
    const d = diffEffects(p, c);
    expect(d.lost.map((e) => e.label)).toEqual(["A"]);
    expect(d.unpaired.map((e) => e.label)).toEqual(["B", "C"]);
  });

  it("treats a no-op on both sides as agreement, not a finding", () => {
    const d = diffEffects([inert("header>a[0]", "Buy")], [inert("header>a[0]", "Buy")]);
    expect([d.lost, d.unpaired, d.added, d.changed]).toEqual([[], [], [], []]);
  });

  it("does not report a cand no-op as an ADDED effect", () => {
    const d = diffEffects([], [inert("header>a[0]"), effect("header>a[1]", ["color"])]);
    expect(d.added.map((e) => e.target)).toEqual(["header>a[1]"]);
  });
});

describe("diffEffects — LOST vs UNPAIRED", () => {
  const inert = inertEffect;

  // The distinction the whole verdict split exists for. A cand element that was
  // hovered and moved nothing is evidence; a cand element we never found is the
  // absence of evidence. Calling the second one LOST is a confident wrong
  // finding, and it costs more than a gap because it sends someone to rewrite
  // working code.
  it("calls it LOST only when the cand element was hovered and stayed inert", () => {
    const p = [effect("header>a[0]", ["color"], "Buy")];
    const c = [inert("header>a[0]", "Buy")];
    const d = diffEffects(p, c);
    expect(d.lost.map((e) => e.label)).toEqual(["Buy"]);
    expect(d.unpaired).toEqual([]);
  });

  it("calls it UNPAIRED when no counterpart was found at all", () => {
    const d = diffEffects([effect("header>a[0]", ["color"], "Buy")], []);
    expect(d.lost).toEqual([]);
    expect(d.unpaired.map((e) => e.label)).toEqual(["Buy"]);
  });

  it("keeps UNPAIRED out of LOST even when several prod effects go unmatched", () => {
    const p = [
      effect("header>button[0]", ["color"], "A"),
      effect("header>button[1]", ["color"], "B"),
      effect("header>button[2]", ["color"], "C"),
    ];
    const c = [inert("header>a[0]", "A")];
    const d = diffEffects(p, c);
    expect(d.lost.map((e) => e.label)).toEqual(["A"]);
    expect(d.unpaired.map((e) => e.label)).toEqual(["B", "C"]);
  });

  it("treats a no-op on both sides as agreement, not a finding", () => {
    const d = diffEffects([inert("header>a[0]", "Buy")], [inert("header>a[0]", "Buy")]);
    expect([d.lost, d.unpaired, d.added, d.changed]).toEqual([[], [], [], []]);
  });

  it("does not report a cand no-op as an ADDED effect", () => {
    const d = diffEffects([], [inert("header>a[0]"), effect("header>a[1]", ["color"])]);
    expect(d.added.map((e) => e.target)).toEqual(["header>a[1]"]);
  });
});


describe("statesVerdict", () => {
  // "every hover that changes something in prod changes the same in cand" is
  // vacuously true when no hover changed anything on either side. The counts
  // are printed either way, so the counts have to be load-bearing or they are
  // decoration a reader skips exactly when it matters.
  it("calls a run that exercised nothing inconclusive", () => {
    expect(statesVerdict({ prodEffects: 0, candEffects: 0, motionMatched: 0 })).toEqual({
      exercised: false,
      inconclusive: true,
    });
  });

  // Declared motion is the other half of the command: a static component with
  // paired elements and no transitions was measured, and agreeing is a result.
  it("is not inconclusive when declared motion paired something", () => {
    expect(statesVerdict({ prodEffects: 0, candEffects: 0, motionMatched: 12 }).inconclusive).toBe(
      false,
    );
  });

  it("is exercised when either side moved on hover", () => {
    expect(statesVerdict({ prodEffects: 7, candEffects: 0, motionMatched: 0 }).exercised).toBe(true);
    expect(statesVerdict({ prodEffects: 0, candEffects: 5, motionMatched: 0 }).exercised).toBe(true);
  });
});
