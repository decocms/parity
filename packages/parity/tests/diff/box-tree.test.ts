import { describe, expect, it } from "vitest";
import {
  alignBoxTrees,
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
    const a = [node({ key: "h", styles: { "margin-top": "8px" } })];
    expect(isGeometryClean(diffBoxTrees(a, structuredClone(a)))).toBe(true);
  });

  it("is not clean when a node exists on only one side", () => {
    const d = diffBoxTrees([node({ key: "h" }), node({ key: "h>i[0]" })], [node({ key: "h" })]);
    expect(isGeometryClean(d)).toBe(false);
  });
});

describe("formatBoxTreeDiff", () => {
  it("says clean, and says when a cap made that unprovable", () => {
    const a = [node({ key: "h" })];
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
