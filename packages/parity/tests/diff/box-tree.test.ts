import { describe, expect, it } from "vitest";
import {
  alignBoxTrees,
  isBoxTreeInconclusive,
  diffBoxTrees,
  formatBoxTreeDiff,
  isGeometryClean,
  parsePx,
} from "../../src/diff/box-tree.ts";
import type { BoxNode } from "../../src/engine/box-tree.ts";

const node = (over: Partial<BoxNode> & { key: string }): BoxNode => ({
  tag: over.key.split(">").pop()?.replace(/\[\d+\]$/, "") ?? "div",
  depth: over.key.split(">").length - 1,
  label: null,
  rect: { x: 0, y: 0, width: 100, height: 100 },
  styles: {},
  text: null,
  ...over,
});

describe("parsePx", () => {
  it("parses single px values, including negatives and decimals", () => {
    expect(parsePx("32px")).toBe(32);
    expect(parsePx("-8px")).toBe(-8);
    expect(parsePx(" 12.5px ")).toBe(12.5);
    expect(parsePx("0px")).toBe(0);
  });

  // Anything without one unambiguous magnitude has to fall through to a string
  // comparison: `margin: auto` vs `margin: 0px` is a real difference, and
  // inventing a number for it would rank it wrongly.
  it("returns null for anything that is not one px length", () => {
    for (const v of ["auto", "normal", "50%", "8px 16px", "1em", "rgb(0,0,0)", "", "  "]) {
      expect(parsePx(v), v).toBeNull();
    }
  });
});

describe("alignBoxTrees", () => {
  it("pairs nodes by structural key", () => {
    const a = [node({ key: "header" }), node({ key: "header>div[0]" })];
    const b = [node({ key: "header" }), node({ key: "header>div[0]" })];
    const { pairs, onlyInProd, onlyInCand } = alignBoxTrees(a, b);
    expect(pairs).toHaveLength(2);
    expect(onlyInProd).toEqual([]);
    expect(onlyInCand).toEqual([]);
  });

  // The two sides are different stacks. They agree on `data-section` and agree
  // on almost no wrapper markup, so a label match has to survive a structural
  // mismatch or every real cross-stack comparison reports the whole tree as
  // unmatched.
  it("falls back to a unique label when the structure diverges", () => {
    const a = [node({ key: "header>div[0]", label: "Header/Menu" })];
    const b = [node({ key: "header>section[0]>div[0]", label: "Header/Menu" })];
    const { pairs, onlyInProd, onlyInCand } = alignBoxTrees(a, b);
    expect(pairs).toHaveLength(1);
    expect(onlyInProd).toEqual([]);
    expect(onlyInCand).toEqual([]);
  });

  it("does not use a label that appears more than once on a side", () => {
    const a = [node({ key: "header>div[0]", label: "card" })];
    const b = [
      node({ key: "header>li[0]", label: "card" }),
      node({ key: "header>li[1]", label: "card" }),
    ];
    const { pairs, onlyInProd } = alignBoxTrees(a, b);
    expect(pairs).toEqual([]);
    expect(onlyInProd).toHaveLength(1);
  });

  it("never pairs one candidate node twice", () => {
    const a = [node({ key: "x", label: "L" }), node({ key: "y", label: "L" })];
    const b = [node({ key: "x", label: "L" })];
    const { pairs, onlyInProd } = alignBoxTrees(a, b);
    expect(pairs).toHaveLength(1);
    expect(onlyInProd.map((n) => n.key)).toEqual(["y"]);
  });

  it("reports nodes present on only one side", () => {
    const a = [node({ key: "header" }), node({ key: "header>nav[0]" })];
    const b = [node({ key: "header" })];
    const { onlyInProd, onlyInCand } = alignBoxTrees(a, b);
    expect(onlyInProd.map((n) => n.key)).toEqual(["header>nav[0]"]);
    expect(onlyInCand).toEqual([]);
  });
});

describe("diffBoxTrees", () => {
  it("reports a numeric delta with its magnitude and sign", () => {
    const a = [node({ key: "h", styles: { "margin-top": "32px" } })];
    const b = [node({ key: "h", styles: { "margin-top": "24px" } })];
    const d = diffBoxTrees(a, b);
    expect(d.deltas).toHaveLength(1);
    expect(d.deltas[0]).toMatchObject({
      prop: "margin-top",
      prod: "32px",
      cand: "24px",
      deltaPx: -8,
    });
  });

  // 1px is subpixel rounding and font-metric noise between two engines
  // rendering the same thing. Reporting it would bury the real deltas, which is
  // the exact failure the whole module exists to avoid.
  it("drops differences within tolerance", () => {
    const a = [node({ key: "h", styles: { "margin-top": "32px" } })];
    const b = [node({ key: "h", styles: { "margin-top": "32.5px" } })];
    expect(diffBoxTrees(a, b).deltas).toEqual([]);
    expect(diffBoxTrees(a, b, { tolerancePx: 0 }).deltas).toHaveLength(1);
  });

  it("compares the rect as pseudo-properties", () => {
    const a = [node({ key: "h", rect: { x: 0, y: 0, width: 100, height: 72 } })];
    const b = [node({ key: "h", rect: { x: 0, y: 0, width: 100, height: 64 } })];
    const d = diffBoxTrees(a, b);
    expect(d.deltas.map((x) => x.prop)).toEqual(["rect.height"]);
    expect(d.deltas[0]?.deltaPx).toBe(-8);
  });

  it("keeps non-numeric changes with no magnitude", () => {
    const a = [node({ key: "h", styles: { "object-fit": "cover" } })];
    const b = [node({ key: "h", styles: { "object-fit": "contain" } })];
    const d = diffBoxTrees(a, b);
    expect(d.deltas[0]).toMatchObject({ prop: "object-fit", deltaPx: null });
  });

  // A flex-direction flip or `object-fit: cover → contain` breaks a component
  // in a way no px delta describes, so it has to outrank a spacing nudge even
  // though it has no magnitude to sort by.
  it("ranks a structural value change above a small spacing delta", () => {
    const a = [
      node({ key: "a", styles: { "flex-direction": "row" } }),
      node({ key: "b", styles: { "margin-top": "10px" } }),
    ];
    const b = [
      node({ key: "a", styles: { "flex-direction": "column" } }),
      node({ key: "b", styles: { "margin-top": "4px" } }),
    ];
    expect(diffBoxTrees(a, b).deltas.map((d) => d.prop)).toEqual([
      "flex-direction",
      "margin-top",
    ]);
  });

  it("orders numeric deltas biggest first", () => {
    const a = [
      node({ key: "a", styles: { "margin-top": "40px" } }),
      node({ key: "b", styles: { "margin-top": "10px" } }),
    ];
    const b = [
      node({ key: "a", styles: { "margin-top": "38px" } }),
      node({ key: "b", styles: { "margin-top": "-10px" } }),
    ];
    const d = diffBoxTrees(a, b);
    expect(d.deltas.map((x) => x.key)).toEqual(["b", "a"]);
  });

  it("is stable across runs for equal weights", () => {
    const a = [
      node({ key: "z", styles: { "margin-top": "10px" } }),
      node({ key: "a", styles: { "margin-top": "10px" } }),
    ];
    const b = [
      node({ key: "z", styles: { "margin-top": "20px" } }),
      node({ key: "a", styles: { "margin-top": "20px" } }),
    ];
    expect(diffBoxTrees(a, b).deltas.map((x) => x.key)).toEqual(["a", "z"]);
  });

  it("caps the reported deltas", () => {
    const mk = (v: string) =>
      Array.from({ length: 10 }, (_, i) => node({ key: `n${i}`, styles: { "margin-top": v } }));
    expect(diffBoxTrees(mk("0px"), mk("50px"), { maxDeltas: 3 }).deltas).toHaveLength(3);
  });

  it("is clean when both trees agree", () => {
    const a = [node({ key: "h" }), node({ key: "h>i[0]", styles: { "margin-top": "8px" } })];
    expect(isGeometryClean(diffBoxTrees(a, structuredClone(a)))).toBe(true);
  });

  it("is not clean when a node exists on only one side", () => {
    const d = diffBoxTrees([node({ key: "h" }), node({ key: "h>i[0]" })], [node({ key: "h" })]);
    expect(isGeometryClean(d)).toBe(false);
  });
});

describe("formatBoxTreeDiff", () => {
  it("says clean, and says when a cap made that unprovable", () => {
    const a = [node({ key: "h" }), node({ key: "h>i[0]" })];
    expect(formatBoxTreeDiff(diffBoxTrees(a, structuredClone(a)))).toContain("clean");
    const t = diffBoxTrees(a, structuredClone(a), { truncated: true });
    expect(formatBoxTreeDiff(t)).toContain("absence is not proof");
  });

  it("prints the delta with a signed magnitude", () => {
    const a = [node({ key: "header>div[0]", styles: { "margin-top": "32px" } })];
    const b = [node({ key: "header>div[0]", styles: { "margin-top": "24px" } })];
    const out = formatBoxTreeDiff(diffBoxTrees(a, b));
    expect(out).toContain("header>div[0]");
    expect(out).toContain("margin-top");
    expect(out).toContain("32px → 24px");
    expect(out).toContain("-8");
  });

  it("lists unmatched nodes with their label", () => {
    const a = [node({ key: "h" }), node({ key: "h>nav[0]", label: "Header/Menu" })];
    const out = formatBoxTreeDiff(diffBoxTrees(a, [node({ key: "h" })]));
    expect(out).toContain("only in prod");
    expect(out).toContain("Header/Menu");
  });
});

/**
 * The inverted header, from a real pair: the two stacks order the mobile and
 * desktop rows oppositely, so their structural paths collide. Pairing by path
 * first put prod's visible desktop row against the port's `display: none`
 * mobile one, and the resulting `flex → none` / `1380px → 0px` rows sorted to
 * the top of the report — a mispairing always produces bigger numbers than a
 * real defect, so the genuine findings ended up buried under it.
 */
function invertedHeader() {
  const prod = [
    node({ key: "header", rect: { x: 0, y: 0, width: 1380, height: 100 } }),
    node({ key: "header>div[0]" }),
    // Mobile scrim: present but tall on the desktop viewport.
    node({
      key: "header>div[0]>div[0]",
      styles: { display: "block" },
      rect: { x: 0, y: 0, width: 1380, height: 900 },
    }),
    node({ key: "header>div[0]>div[1]", rect: { x: 0, y: 0, width: 1380, height: 28 } }),
    node({
      key: "header>div[0]>div[1]>div[0]",
      styles: { display: "flex", position: "fixed" },
      rect: { x: 0, y: 0, width: 1380, height: 28 },
    }),
    node({ key: "header>div[0]>div[1]>div[0]>nav[0]" }),
    node({ key: "header>div[0]>div[1]>div[0]>nav[0]>ul[0]" }),
    node({ key: "header>div[0]>div[1]>div[0]>nav[0]>ul[0]>li[0]" }),
    node({ key: "header>div[0]>div[1]>div[0]>nav[0]>ul[0]>li[0]>button[0]", text: "New In" }),
  ];
  const cand = [
    node({ key: "header", rect: { x: 0, y: 0, width: 1380, height: 100 } }),
    node({ key: "header>div[0]" }),
    node({
      key: "header>div[0]>div[0]",
      styles: { display: "flex", position: "sticky" },
      rect: { x: 0, y: 0, width: 1380, height: 28 },
    }),
    node({ key: "header>div[0]>div[0]>nav[0]" }),
    node({ key: "header>div[0]>div[0]>nav[0]>ul[0]" }),
    node({ key: "header>div[0]>div[0]>nav[0]>ul[0]>li[0]" }),
    node({ key: "header>div[0]>div[0]>nav[0]>ul[0]>li[0]>a[0]", text: "New In" }),
    // Mobile, collapsed on this viewport.
    node({
      key: "header>div[0]>div[1]",
      styles: { display: "none" },
      rect: { x: 0, y: 0, width: 0, height: 0 },
    }),
    node({
      key: "header>div[0]>div[1]>div[0]",
      styles: { display: "none" },
      rect: { x: 0, y: 0, width: 0, height: 0 },
    }),
  ];
  return { prod, cand };
}

describe("alignBoxTrees — evidence order", () => {
  it("pairs a text-identified leaf across a changed element type", () => {
    const { prod, cand } = invertedHeader();
    const { pairs } = alignBoxTrees(prod, cand);
    const leaf = pairs.find(
      ([p]) => p.key === "header>div[0]>div[1]>div[0]>nav[0]>ul[0]>li[0]>button[0]",
    );
    expect(leaf?.[1].key).toBe("header>div[0]>div[0]>nav[0]>ul[0]>li[0]>a[0]");
  });

  it("propagates the leaf anchor up to the two desktop rows", () => {
    const { prod, cand } = invertedHeader();
    const { pairs } = alignBoxTrees(prod, cand);
    const row = pairs.find(([p]) => p.key === "header>div[0]>div[1]>div[0]");
    expect(row?.[1].key).toBe("header>div[0]>div[0]");
  });

  it("never pairs the visible desktop row against the hidden mobile one", () => {
    const { prod, cand } = invertedHeader();
    const { pairs } = alignBoxTrees(prod, cand);
    for (const [p, c] of pairs) {
      const wrong = p.styles.display === "flex" && c.styles.display === "none";
      expect(wrong).toBe(false);
    }
  });

  // The point of the pairing work: what survives to the top of the table is the
  // real difference, not the artifact of a collided index.
  it("reports the real difference instead of a 1380px artifact", () => {
    const { prod, cand } = invertedHeader();
    const diff = diffBoxTrees(prod, cand);
    expect(diff.deltas.some((d) => d.prop === "position")).toBe(true);
    expect(diff.deltas.some((d) => d.deltaPx !== null && Math.abs(d.deltaPx) > 800)).toBe(false);
  });

  it("still pairs by path where no anchor exists", () => {
    const prod = [node({ key: "div", styles: { color: "red" } }), node({ key: "div>span[0]" })];
    const cand = [node({ key: "div", styles: { color: "blue" } }), node({ key: "div>span[0]" })];
    const { pairs, onlyInProd } = alignBoxTrees(prod, cand);
    expect(pairs).toHaveLength(2);
    expect(onlyInProd).toHaveLength(0);
  });

  // A path pairing is the weakest evidence there is, so it does not get to
  // claim that a rendered box and a collapsed one are the same element. When an
  // anchor proves the identity the pairing stands and the collapse is reported.
  it("refuses a path-only pairing between a rendered and a collapsed box", () => {
    const prod = [node({ key: "div>a[0]", rect: { x: 0, y: 0, width: 200, height: 40 } })];
    const cand = [
      node({ key: "div>a[0]", styles: { display: "none" }, rect: { x: 0, y: 0, width: 0, height: 0 } }),
    ];
    expect(alignBoxTrees(prod, cand).pairs).toHaveLength(0);
  });

  it("keeps that pairing when a label proves the two are the same element", () => {
    const prod = [
      node({
        key: "div>a[0]",
        label: "Header/Cta",
        styles: { display: "block" },
        rect: { x: 0, y: 0, width: 200, height: 40 },
      }),
    ];
    const cand = [
      node({
        key: "div>b[3]",
        label: "Header/Cta",
        styles: { display: "none" },
        rect: { x: 0, y: 0, width: 0, height: 0 },
      }),
    ];
    const { pairs } = alignBoxTrees(prod, cand);
    expect(pairs).toHaveLength(1);
    expect(diffBoxTrees(prod, cand).deltas.some((d) => d.prop === "display")).toBe(true);
  });

  it("drops a repeated text run rather than pairing two unrelated elements", () => {
    const prod = [node({ key: "ul>li[0]", text: "Shop" }), node({ key: "ul>li[1]", text: "Shop" })];
    const cand = [node({ key: "ul>li[9]", text: "Shop" })];
    expect(alignBoxTrees(prod, cand).pairs).toHaveLength(0);
  });
});

/**
 * The menu scrim, from the same real header one round later. Prod's
 * `#overlay` — a 900px full-screen dim layer behind the open menu, no text —
 * and the port's desktop nav row both sit at `header>div[0]>div[0]`. Their
 * shared parent is unpaired, so nothing should have offered the pairing; the
 * nearest paired *ancestor* was the subtree root three levels up, and treating
 * that as sufficient produced 18 of the 25 rows in the report.
 */
function menuScrim() {
  const prod = [
    node({ key: "header" }),
    node({ key: "header>div[0]", label: "shop-header" }),
    node({
      key: "header>div[0]>div[0]",
      label: "overlay",
      styles: { display: "block", position: "absolute", "background-color": "rgba(85,85,85,0.4)" },
      rect: { x: 0, y: 0, width: 1380, height: 900 },
    }),
    node({ key: "header>div[0]>div[1]" }),
    node({ key: "header>div[0]>div[1]>div[0]", label: "navigationContainer", text: "New In Men Women" }),
  ];
  const cand = [
    node({ key: "header" }),
    node({ key: "header>div[0]" }),
    node({
      key: "header>div[0]>div[0]",
      styles: { display: "flex", position: "relative", "background-color": "rgba(0,0,0,0)" },
      rect: { x: 0, y: 0, width: 1350, height: 28 },
      text: "New In Men Women",
    }),
  ];
  return { prod, cand };
}

describe("alignBoxTrees — a pairing needs a paired parent", () => {
  it("never measures the menu scrim against the nav row", () => {
    const { prod, cand } = menuScrim();
    for (const [p, c] of alignBoxTrees(prod, cand).pairs) {
      expect([p.label, c.key]).not.toEqual(["overlay", "header>div[0]>div[0]"]);
    }
  });

  // The text carries the identity here: prod's navigationContainer holds the
  // same three labels as the port's nav row, and nothing else on either side
  // does.
  it("pairs the two nav rows on their text instead", () => {
    const { prod, cand } = menuScrim();
    const { pairs } = alignBoxTrees(prod, cand);
    const row = pairs.find(([p]) => p.label === "navigationContainer");
    expect(row?.[1].key).toBe("header>div[0]>div[0]");
  });

  // A box carrying text and a box carrying none have nothing in common, and
  // position alone does not make them the same element. `textContent` includes
  // descendants, so this reads as "these two subtrees are unrelated".
  it("refuses a path-only pairing between a text-bearing and an empty box", () => {
    const prod = [node({ key: "div" }), node({ key: "div>span[0]", text: "Adicionar" })];
    const cand = [node({ key: "div" }), node({ key: "div>span[0]" })];
    const { pairs } = alignBoxTrees(prod, cand);
    expect(pairs.map(([p]) => p.key)).toEqual(["div"]);
  });

  /**
   * A node with no counterpart whose descendants pair is not a mispairing —
   * it is a wrapper the port dropped, and both real fixtures have one. But
   * printing it as plain "only in prod" reads as a missing element, which is
   * how a reader ends up hunting for content that is not gone.
   */
  it.each([
    ["inverted header", invertedHeader],
    ["menu scrim", menuScrim],
  ])("marks an unpaired wrapper whose contents paired (%s)", (_name, fixture) => {
    const { prod, cand } = fixture();
    const diff = diffBoxTrees(prod, cand);
    const wrappers = diff.onlyInProd.filter((n) => n.contentsPaired);
    expect(wrappers.length).toBeGreaterThan(0);
    expect(formatBoxTreeDiff(diff)).toContain("wrapper only in prod — its contents paired");
  });

  it("does not call a genuinely missing element a wrapper", () => {
    const prod = [node({ key: "h" }), node({ key: "h>nav[0]", label: "Header/Menu" })];
    const diff = diffBoxTrees(prod, [node({ key: "h" })]);
    expect(diff.onlyInProd.every((n) => !n.contentsPaired)).toBe(true);
    expect(formatBoxTreeDiff(diff)).toContain("only in prod (Header/Menu)");
  });
});

describe("diffBoxTrees — nodes whose box is a technique", () => {
  // From a real header: prod's icon button carries an `sr-only` label, the port
  // renders a 180px pill with the text visible. The old output was five rows —
  // width, position, overflow, white-space, and the parent's width — for one
  // fact.
  it("collapses an sr-only label into one row", () => {
    const prod = [
      node({
        key: "button>span[0]",
        styles: { position: "absolute", overflow: "hidden", "white-space": "nowrap" },
        rect: { x: 0, y: 0, width: 1, height: 1 },
        text: "Buscar",
      }),
    ];
    const cand = [
      node({
        key: "button>span[0]",
        styles: { position: "static", overflow: "visible", "white-space": "normal" },
        rect: { x: 0, y: 0, width: 46.73, height: 20 },
        text: "Buscar",
      }),
    ];
    const deltas = diffBoxTrees(prod, cand).deltas;
    expect(deltas.map((d) => d.prop)).toEqual(["visually-hidden"]);
    expect(deltas[0]).toMatchObject({ prod: "yes", cand: "no" });
  });

  it("compares two sr-only labels normally", () => {
    const sr = (over: Partial<BoxNode>) =>
      node({
        key: "button>span[0]",
        styles: { position: "absolute", color: "rgb(0, 0, 0)" },
        rect: { x: 0, y: 0, width: 1, height: 1 },
        ...over,
      });
    const deltas = diffBoxTrees(
      [sr({})],
      [sr({ styles: { position: "absolute", color: "rgb(255, 255, 255)" } })],
    ).deltas;
    expect(deltas.map((d) => d.prop)).toEqual(["color"]);
  });
});

describe("alignBoxTrees — words as the last resort", () => {
  /**
   * The residue every structural guard misses: prod's action cluster begins
   * with a 32px icon button where the port's begins with a 180px search pill.
   * Same paired parent, same path segment, both rendered, both carrying text —
   * and `rect.width 32px → 180px` reads as a defect worth fixing.
   */
  const cluster = () => ({
    prod: [
      node({ key: "div" }),
      node({
        key: "div>button[0]",
        rect: { x: 0, y: 0, width: 32, height: 32 },
        text: "Minha conta",
      }),
      node({
        key: "div>button[1]",
        rect: { x: 40, y: 0, width: 164, height: 18 },
        text: "Buscar",
      }),
    ],
    cand: [
      node({ key: "div" }),
      node({
        key: "div>button[0]",
        rect: { x: 0, y: 0, width: 180, height: 28 },
        text: "Buscar",
      }),
    ],
  });

  it("refuses two boxes whose text shares no word", () => {
    const { prod, cand } = cluster();
    const pairs = alignBoxTrees(prod, cand).pairs;
    expect(pairs.find(([p]) => p.key === "div>button[0]")).toBeUndefined();
  });

  it("pairs the two search triggers on their words instead", () => {
    const { prod, cand } = cluster();
    const row = alignBoxTrees(prod, cand).pairs.find(([p]) => p.key === "div>button[1]");
    expect(row?.[1].key).toBe("div>button[0]");
    // And the real defect survives to the report: +16px wide, +10px tall.
    const deltas = diffBoxTrees(prod, cand).deltas;
    expect(deltas.find((d) => d.prop === "rect.width")?.deltaPx).toBe(16);
  });

  // Truncation at 40 chars and a stray nested label must not break a good
  // pairing, so one shared word is enough.
  it("keeps a pairing that shares a single word", () => {
    const prod = [node({ key: "div>p[0]", text: "Frete grátis acima de" })];
    const cand = [node({ key: "div>p[0]", text: "Frete grátis para todo o Brasil acima de" })];
    expect(alignBoxTrees(prod, cand).pairs).toHaveLength(1);
  });

  // Short strings carry no identity: two prices are not evidence of anything.
  it("does not refuse a pairing over text with no words in it", () => {
    const prod = [node({ key: "div>b[0]", text: "R$ 10" })];
    const cand = [node({ key: "div>b[0]", text: "R$ 12" })];
    expect(alignBoxTrees(prod, cand).pairs).toHaveLength(1);
  });
});

describe("diffBoxTrees — ranking", () => {
  /**
   * The PLP that motivated the tiers. The legacy page ships its whole listing
   * in one document; the port mounts a three-page window and appends as
   * sentinels cross. `body rect.height 53046px → 5892px` is a true statement
   * about two pagination strategies, uninformative as parity, and structurally
   * the biggest number on the page — and two rows below it sat a heading at
   * twice production's size.
   */
  it("ranks a heading's type above a 47,000px container delta", () => {
    const prod = [
      node({ key: "body", rect: { x: 0, y: 0, width: 1440, height: 53046 } }),
      node({
        key: "body>h1[0]",
        text: "Bazar masculino",
        styles: { "font-size": "22px", "font-weight": "500" },
        rect: { x: 30, y: 0, width: 222, height: 26 },
      }),
    ];
    const cand = [
      node({ key: "body", rect: { x: 0, y: 0, width: 1440, height: 5892 } }),
      node({
        key: "body>h1[0]",
        text: "Bazar masculino",
        styles: { "font-size": "48px", "font-weight": "400" },
        rect: { x: 50, y: 0, width: 507, height: 56 },
      }),
    ];
    const props = diffBoxTrees(prod, cand).deltas.map((d) => d.prop);
    expect(props.slice(0, 2).sort()).toEqual(["font-size", "font-weight"]);
    expect(props.indexOf("rect.height")).toBeGreaterThan(1);
  });

  // A font-size on an empty wrapper is inherited and changes nothing anybody
  // sees, so it does not get to outrank the geometry.
  it("does not promote type on a node with no text", () => {
    const mk = (size: string) => [
      node({ key: "div", styles: { "font-size": size }, rect: { x: 0, y: 0, width: 100, height: 100 } }),
      node({ key: "div>span[0]", rect: { x: 0, y: 0, width: 100, height: 100 } }),
    ];
    const prod = mk("16px");
    const cand = mk("18px");
    cand[1] = node({ key: "div>span[0]", rect: { x: 0, y: 0, width: 400, height: 100 } });
    const deltas = diffBoxTrees(prod, cand).deltas;
    expect(deltas[0]?.prop).toBe("rect.width");
  });

  // Past a few hundred pixels "huge" is all the ordering left, and letting it
  // climb buries every row that localizes a defect.
  it("caps how far a px delta can climb", () => {
    const big = diffBoxTrees(
      [node({ key: "div", rect: { x: 0, y: 0, width: 100, height: 60_000 } })],
      [node({ key: "div", rect: { x: 0, y: 0, width: 100, height: 100 } })],
    ).deltas;
    expect(big[0]?.weight).toBe(999);
    expect(big[0]?.deltaPx).toBe(-59_900);
  });
});


describe("the empty read", () => {
  /**
   * The dangerous failure is not the one that produces a wrong answer, it is
   * the one that produces the answer you were hoping for. A harness route that
   * failed to mount its component leaves the wrapper on both sides, so the diff
   * has nothing to report — and "clean" is exactly what a convergence loop is
   * waiting to hear.
   */
  it("calls a diff of nothing against nothing inconclusive, not clean", () => {
    const wrapper = [node({ key: "div" })];
    const diff = diffBoxTrees(wrapper, structuredClone(wrapper));
    expect(isBoxTreeInconclusive(diff)).toBe(true);
    expect(isGeometryClean(diff)).toBe(false);
    expect(formatBoxTreeDiff(diff)).toContain("INCONCLUSIVE");
  });

  it("is inconclusive when neither side matched anything at all", () => {
    expect(isBoxTreeInconclusive(diffBoxTrees([], []))).toBe(true);
  });

  // Thin but real is a measurement: one element against one element with a
  // difference between them says something.
  it("is not inconclusive when the single pair differs", () => {
    const diff = diffBoxTrees(
      [node({ key: "div", styles: { "margin-top": "32px" } })],
      [node({ key: "div", styles: { "margin-top": "8px" } })],
    );
    expect(isBoxTreeInconclusive(diff)).toBe(false);
  });

  // Neither is "one side has content the other lacks" — that is unmatched, and
  // it is reported as such.
  it("is not inconclusive when one side has content the other lacks", () => {
    const diff = diffBoxTrees([node({ key: "div" }), node({ key: "div>p[0]" })], [node({ key: "div" })]);
    expect(isBoxTreeInconclusive(diff)).toBe(false);
    expect(isGeometryClean(diff)).toBe(false);
  });
});
