import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BoxDelta } from "../../src/diff/box-tree.ts";
import type { BBox } from "../../src/diff/heatmap-regions.ts";
import { attributeHotspots, groupFindings } from "../../src/diff/hotspot-findings.ts";
import type { BoxNode } from "../../src/engine/box-tree.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

function node(over: Partial<BoxNode> & Pick<BoxNode, "key" | "rect">): BoxNode {
  return {
    tag: "div",
    depth: 1,
    label: null,
    styles: {},
    text: null,
    ...over,
  };
}

function delta(over: Partial<BoxDelta> & Pick<BoxDelta, "key" | "prop">): BoxDelta {
  return {
    label: null,
    prod: "a",
    cand: "b",
    deltaPx: null,
    weight: 1,
    ...over,
  };
}

const HOTSPOT: BBox = { x: 20, y: 20, width: 40, height: 20, pixelCount: 500 };

describe("attributeHotspots", () => {
  it("names the element under the hotspot and attaches its delta", () => {
    const findings = attributeHotspots({
      hotspots: [HOTSPOT],
      nodes: [
        node({ key: "header", rect: { x: 0, y: 0, width: 400, height: 80 } }),
        node({ key: "header>a[0]", label: "logo", rect: { x: 16, y: 16, width: 96, height: 32 } }),
      ],
      deltas: [
        delta({ key: "header>a[0]", prop: "margin-left", prod: "24px", cand: "19px", deltaPx: -5 }),
      ],
      truncated: false,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.nodes[0]?.key).toBe("header>a[0]");
    expect(findings[0]?.nodes[0]?.deltas[0]?.prop).toBe("margin-left");
    expect(findings[0]?.summary).toContain("logo");
    expect(findings[0]?.summary).toContain("margin-left: 24px → 19px");
  });

  it("prefers the node that has a delta over the one that merely contains the blob", () => {
    const findings = attributeHotspots({
      hotspots: [HOTSPOT],
      nodes: [
        node({ key: "tiny", rect: { x: 20, y: 20, width: 4, height: 4 } }),
        node({ key: "big", rect: { x: 0, y: 0, width: 400, height: 400 } }),
      ],
      deltas: [delta({ key: "big", prop: "font-weight", prod: "400", cand: "600" })],
      truncated: false,
    });
    expect(findings[0]?.nodes[0]?.key).toBe("big");
    expect(findings[0]?.type).toBe("typography");
  });

  it("falls back to the smallest containing node when nothing carries a delta", () => {
    const findings = attributeHotspots({
      hotspots: [HOTSPOT],
      nodes: [
        node({ key: "outer", rect: { x: 0, y: 0, width: 400, height: 400 } }),
        node({ key: "inner", rect: { x: 18, y: 18, width: 50, height: 30 } }),
      ],
      deltas: [],
      truncated: false,
    });
    expect(findings[0]?.nodes[0]?.key).toBe("inner");
  });

  it("an unattributable hotspot says so instead of guessing a type", () => {
    // The dangerous alternative is a confident label on a blob nobody located:
    // the fixer edits the wrong element and the diff does not move.
    const findings = attributeHotspots({
      hotspots: [{ x: 900, y: 900, width: 10, height: 10, pixelCount: 100 }],
      nodes: [node({ key: "header", rect: { x: 0, y: 0, width: 400, height: 80 } })],
      deltas: [],
      truncated: true,
    });
    expect(findings[0]?.type).toBe("unattributed");
    expect(findings[0]?.nodes).toEqual([]);
    expect(findings[0]?.truncated).toBe(true);
    expect(findings[0]?.summary).toMatch(/could not be attributed/);
  });

  it("classifies a translation as an offset and says which way", () => {
    const findings = attributeHotspots({
      hotspots: [HOTSPOT],
      nodes: [node({ key: "logo", label: "logo", rect: { x: 16, y: 16, width: 96, height: 32 } })],
      deltas: [
        delta({ key: "logo", prop: "rect.offsetX", prod: "24px", cand: "19px", deltaPx: -5 }),
      ],
      truncated: false,
    });
    expect(findings[0]?.type).toBe("offset");
    expect(findings[0]?.summary).toContain("5px further left");
  });

  it("an offset outranks a style delta — same content in the wrong place is the simpler fix", () => {
    const findings = attributeHotspots({
      hotspots: [HOTSPOT],
      nodes: [node({ key: "logo", rect: { x: 16, y: 16, width: 96, height: 32 } })],
      deltas: [
        delta({ key: "logo", prop: "font-weight", prod: "400", cand: "600", weight: 9 }),
        delta({ key: "logo", prop: "rect.offsetY", prod: "10px", cand: "13px", deltaPx: 3 }),
      ],
      truncated: false,
    });
    expect(findings[0]?.type).toBe("offset");
    expect(findings[0]?.summary).toContain("3px further down");
  });

  it("flags a different image provider as unreachable-by-CSS", () => {
    const findings = attributeHotspots({
      hotspots: [HOTSPOT],
      nodes: [node({ key: "logo", tag: "img", rect: { x: 16, y: 16, width: 96, height: 32 } })],
      deltas: [],
      truncated: false,
      imageHostDelta: ["images.prod.io", "cdn.cand.dev"],
    });
    expect(findings[0]?.type).toBe("image-source");
    expect(findings[0]?.summary).toContain("cdn.cand.dev");
  });

  it("does NOT blame the image provider for a hotspot with no image under it", () => {
    // `imageHostDelta` is page-wide and every storefront migration has one, so
    // an unguarded check labels a text-rendering defect "not a CSS bug" and the
    // fixer is told to stand down on something real.
    const findings = attributeHotspots({
      hotspots: [HOTSPOT],
      nodes: [node({ key: "h1", tag: "h1", rect: { x: 16, y: 16, width: 96, height: 32 } })],
      deltas: [],
      truncated: false,
      imageHostDelta: ["images.prod.io", "cdn.cand.dev"],
    });
    expect(findings[0]?.type).toBe("unattributed");
  });

  it("caps how many nodes it names per hotspot", () => {
    const findings = attributeHotspots({
      hotspots: [HOTSPOT],
      nodes: Array.from({ length: 10 }, (_, i) =>
        node({ key: `n${i}`, rect: { x: 0, y: 0, width: 100 + i, height: 100 + i } }),
      ),
      deltas: [],
      truncated: false,
      maxNodesPerHotspot: 3,
    });
    expect(findings[0]?.nodes).toHaveLength(3);
  });

  it("false positive: body white vs transparent paints the same canvas — it explains nothing", () => {
    // Live: prod's body is `bg-base-200` (white), cand's is unstyled. body sits
    // under every hotspot, so this delta used to claim a carousel's pixels.
    const findings = attributeHotspots({
      hotspots: [HOTSPOT],
      nodes: [node({ key: "body", tag: "body", rect: { x: 0, y: 0, width: 412, height: 6949 } })],
      deltas: [
        delta({
          key: "body",
          prop: "background-color",
          prod: "rgb(255, 255, 255)",
          cand: "rgba(0, 0, 0, 0)",
        }),
      ],
      truncated: false,
    });
    expect(findings[0]?.type).toBe("unattributed");
    expect(findings[0]?.summary).not.toContain("background-color");
  });

  it("a body background that really changes colour is still a colour finding", () => {
    const findings = attributeHotspots({
      hotspots: [HOTSPOT],
      nodes: [node({ key: "body", tag: "body", rect: { x: 0, y: 0, width: 100, height: 100 } })],
      deltas: [
        delta({
          key: "body",
          prop: "background-color",
          prod: "rgb(255, 255, 255)",
          cand: "rgb(17, 17, 17)",
        }),
      ],
      truncated: false,
    });
    expect(findings[0]?.type).toBe("color");
  });

  it("a sub-pixel offset does not outrank a real colour change on the same node", () => {
    const findings = attributeHotspots({
      hotspots: [HOTSPOT],
      nodes: [node({ key: "btn", tag: "button", rect: { x: 16, y: 16, width: 96, height: 32 } })],
      deltas: [
        delta({
          key: "btn",
          prop: "rect.offsetX",
          prod: "920.02px",
          cand: "920px",
          deltaPx: -0.02,
        }),
        delta({
          key: "btn",
          prop: "background-color",
          prod: "rgb(0, 0, 255)",
          cand: "rgb(255, 0, 0)",
        }),
      ],
      truncated: false,
    });
    expect(findings[0]?.type).toBe("color");
    expect(findings[0]?.because?.prop).toBe("background-color");
  });

  it("a sub-pixel offset alone is still named, so the caller can judge it", () => {
    const findings = attributeHotspots({
      hotspots: [HOTSPOT],
      nodes: [node({ key: "a", tag: "a", rect: { x: 16, y: 16, width: 96, height: 32 } })],
      deltas: [
        delta({ key: "a", prop: "rect.offsetX", prod: "920.02px", cand: "920px", deltaPx: -0.02 }),
      ],
      truncated: false,
    });
    expect(findings[0]?.type).toBe("offset");
    expect(findings[0]?.because?.deltaPx).toBe(-0.02);
  });

  it("returns nothing for no hotspots — and nothing is not a finding", () => {
    expect(attributeHotspots({ hotspots: [], nodes: [], deltas: [], truncated: false })).toEqual(
      [],
    );
  });
});

describe("the type and its sentence agree", () => {
  // `[color] text-align: start → left` is a finding that argues with itself,
  // and it is what you get when the type is picked from one delta and the
  // prose printed from whichever sorted first. A fixer reading it goes after
  // the wrong property.
  it("quotes the property the type was derived from, not the first one", () => {
    const findings = attributeHotspots({
      hotspots: [HOTSPOT],
      nodes: [node({ key: "body", rect: { x: 0, y: 0, width: 100, height: 100 } })],
      deltas: [
        delta({ key: "body", prop: "text-align", prod: "start", cand: "left", weight: 9 }),
        delta({ key: "body", prop: "color", prod: "#111", cand: "#222", weight: 1 }),
      ],
      truncated: false,
    });
    expect(findings[0]?.type).toBe("color");
    expect(findings[0]?.summary).toContain("color: #111 → #222");
    expect(findings[0]?.summary).not.toContain("text-align");
  });

  it("names the node that owns the deciding delta, not merely the first node", () => {
    const findings = attributeHotspots({
      hotspots: [HOTSPOT],
      nodes: [
        node({ key: "wrapper", rect: { x: 0, y: 0, width: 50, height: 50 } }),
        node({ key: "h1", label: "title", rect: { x: 0, y: 0, width: 400, height: 400 } }),
      ],
      deltas: [delta({ key: "h1", prop: "font-weight", prod: "400", cand: "700" })],
      truncated: false,
    });
    expect(findings[0]?.summary).toContain("title");
  });

  it("an unbucketed property is still named rather than called unattributable", () => {
    const findings = attributeHotspots({
      hotspots: [HOTSPOT],
      nodes: [node({ key: "el", rect: { x: 0, y: 0, width: 100, height: 100 } })],
      deltas: [delta({ key: "el", prop: "text-align", prod: "start", cand: "left" })],
      truncated: false,
    });
    expect(findings[0]?.summary).toContain("text-align: start → left");
    expect(findings[0]?.summary).not.toMatch(/could not be attributed/);
  });
});

describe("every classifier bucket is reachable", () => {
  // `POSITION_PROPS` shipped matching `rect.x|y|top|left` — names the box tree
  // never emits (it emits `rect.offsetX`/`rect.offsetY`). The bucket was dead
  // and nothing noticed, because no test named it. This is the floor: the table
  // has five buckets and all five are exercised here.
  const BUCKETS: [string, string][] = [
    ["typography", "font-weight"],
    ["color", "background-color"],
    ["size", "rect.width"],
    ["spacing", "margin-left"],
    ["offset", "rect.offsetX"],
  ];

  it("covers every bucket the classifier declares", () => {
    expect(BUCKETS.length).toBe(5);
  });

  it.each(BUCKETS)("a %s delta is typed %s", (type, prop) => {
    const findings = attributeHotspots({
      hotspots: [HOTSPOT],
      nodes: [node({ key: "el", rect: { x: 0, y: 0, width: 100, height: 100 } })],
      deltas: [delta({ key: "el", prop })],
      truncated: false,
    });
    expect(findings[0]?.type).toBe(type);
    expect(findings[0]?.summary).toContain(prop);
  });

  it("an element in the wrong place is an offset, not unattributed", () => {
    // The motivating defect of the whole migration loop, and the one the dead
    // regex sent for a second round of investigation that had nothing to find.
    const findings = attributeHotspots({
      hotspots: [HOTSPOT],
      nodes: [node({ key: "logo", label: "logo", rect: { x: 0, y: 0, width: 100, height: 100 } })],
      deltas: [
        delta({ key: "logo", prop: "rect.offsetX", prod: "24px", cand: "19px", deltaPx: -5 }),
      ],
      truncated: false,
    });
    expect(findings[0]?.type).toBe("offset");
    expect(findings[0]?.summary).toContain("logo");
    expect(findings[0]?.summary).toContain("5px further left");
    // the direction has to be readable without doing sign arithmetic
    expect(findings[0]?.summary).not.toContain("-5px");
  });
});

describe("groupFindings", () => {
  const card = node({
    key: "main>div[0]",
    label: "card",
    rect: { x: 0, y: 0, width: 400, height: 400 },
  });
  const box = (x: number, w: number): BBox => ({ x, y: 10, width: w, height: 10, pixelCount: w });
  const regions = [box(10, 20), box(50, 80), box(150, 30), box(200, 10), box(250, 40)];
  const colour = delta({
    key: "main>div[0]",
    prop: "border-color",
    prod: "rgb(0, 0, 0)",
    cand: "rgb(9, 9, 9)",
  });

  it("five regions of one element's one property are one line, with the count, the largest box and the same numbers", () => {
    const findings = attributeHotspots({
      hotspots: regions,
      nodes: [card],
      deltas: [colour],
      truncated: false,
    });
    expect(findings).toHaveLength(5);
    expect(new Set(findings.map((f) => f.summary.replace(/at \d+,\d+ — \d+×\d+/, ""))).size).toBe(
      1,
    );
    const g = groupFindings(findings);
    expect(g).toHaveLength(1);
    expect(g[0]?.regions).toBe(5);
    expect(g[0]?.summary).toContain("in 5 regions, largest at 50,10 — 80×10");
    expect(g[0]?.summary).toContain("border-color: rgb(0, 0, 0) → rgb(9, 9, 9)");
    // The findings themselves are untouched: the JSON and pr-delta read them one per region.
    expect(findings).toHaveLength(5);
  });

  it("false positive guard: other values, or regions no delta explains, are never joined", () => {
    const other = { ...colour, cand: "rgb(1, 1, 1)" };
    const a = attributeHotspots({
      hotspots: [regions[0] as BBox],
      nodes: [card],
      deltas: [colour],
      truncated: false,
    });
    const b = attributeHotspots({
      hotspots: [regions[1] as BBox],
      nodes: [card],
      deltas: [other],
      truncated: false,
    });
    const loose = attributeHotspots({
      hotspots: [regions[2] as BBox, regions[3] as BBox],
      nodes: [],
      deltas: [],
      truncated: true,
    });
    const all = [...a, ...b, ...loose];
    expect(all).toHaveLength(4);
    const g = groupFindings(all);
    expect(g).toHaveLength(4);
    expect(g.every((x) => x.regions === 1)).toBe(true);
    expect(g.map((x) => x.summary)).toEqual(all.map((f) => f.summary));
  });
});
