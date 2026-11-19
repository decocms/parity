import { describe, expect, it } from "vitest";
import { rasterize, svgToPng } from "../../src/design/fig/raster.ts";
import { blobPath, renderSvg } from "../../src/design/fig/render-svg.ts";
import { expand, resolveColor } from "../../src/design/fig/scene.ts";
import { at, blob, g, pixel, pi, rectBlob, scene, solid } from "./fixture.ts";

const raster = (s: ReturnType<typeof scene>, id: string, scale = 1, layer?: string) =>
  rasterize(s, id, scale, async () => undefined, layer);

describe("what the render lacks is reported", () => {
  it("an image fill not in the file and text with no glyph data are named in `missing`", async () => {
    const s = scene([
      { guid: g(1), type: "FRAME", name: "Card", size: { x: 20, y: 20 }, transform: at(0, 0) },
      {
        guid: g(2),
        parentIndex: pi(1, "a"),
        type: "RECTANGLE",
        name: "Photo",
        size: { x: 10, y: 10 },
        transform: at(0, 0),
        fillPaints: [{ type: "IMAGE", image: { hash: new Uint8Array(20).fill(0xab) }, visible: true, opacity: 1 }],
      },
      { guid: g(3), parentIndex: pi(1, "b"), type: "TEXT", name: "Label", size: { x: 10, y: 5 }, transform: at(0, 10), textData: { characters: "Sale" } },
    ]);
    const r = await raster(s, "0:1");
    expect(r.missing).toEqual([`text "Label" has no glyph data`, `image ${"ab".repeat(20)} is not in the file`]);
    // A complete render reports nothing.
    expect((await raster(scene([{ guid: g(1), type: "FRAME", size: { x: 4, y: 4 }, transform: at(0, 0) }]), "0:1")).missing).toEqual([]);
  });
});

describe("path blobs", () => {
  it("decodes Figma path blobs; glyphs flip y and scale by font size", () => {
    const b = blob([0], [1, 0, 0], [2, 1, 0], [4, 1, 1, 0, 1, 0, 0], [0]);
    expect(blobPath(b)).toBe("M0 0 L1 0 C1 1 0 1 0 0 Z");
    expect(blobPath(blob([1, 0.5, 1]), 10, 20, 2)).toBe("M11 18");
  });
});

// Symbol with a text child; an instance overrides its fill by overrideKey and carries the
// post-layout size in derivedSymbolData.
const symbol = {
  guid: g(1, 1),
  type: "SYMBOL",
  name: "Chip",
  overrideKey: g(100, 1),
  size: { x: 80, y: 20 },
};
const label = {
  guid: g(2, 1),
  type: "TEXT",
  name: "Label",
  overrideKey: g(200, 1),
  parentIndex: { guid: g(1, 1), position: "a" },
  fillPaints: [solid(0, 0, 0)],
  componentPropRefs: [{ defID: g(9, 1), componentPropNodeField: "VISIBLE" }],
  size: { x: 60, y: 10 },
};
const instance = {
  guid: g(3, 1),
  type: "INSTANCE",
  name: "Chip instance",
  size: { x: 50, y: 20 },
  symbolData: {
    symbolID: g(1, 1),
    symbolOverrides: [{ guidPath: { guids: [g(200, 1)] }, fillPaints: [solid(1, 0, 0)] }],
  },
  derivedSymbolData: [{ guidPath: { guids: [g(200, 1)] }, size: { x: 30, y: 10 } }],
  componentPropAssignments: [],
};

describe("instances", () => {
  const s = scene([symbol, label, instance]);

  it("apply overrides and derived layout by overrideKey", () => {
    const tree = expand(s, instance);
    expect(tree.size).toEqual({ x: 50, y: 20 });
    const kid = tree.kids[0]!;
    expect(kid.fillPaints[0].color.r).toBe(1);
    expect(kid.size).toEqual({ x: 30, y: 10 });
    expect(kid.visible).toBeUndefined();
  });

  it("boolean component props toggle visibility", () => {
    const hidden = {
      ...instance,
      componentPropAssignments: [{ defID: g(9, 1), value: { boolValue: false } }],
    };
    expect(expand(s, hidden).kids[0]?.visible).toBe(false);
  });

  it("text component props replace the text", () => {
    const textLabel = {
      ...label,
      componentPropRefs: [{ defID: g(8, 1), componentPropNodeField: "TEXT_DATA" }],
    };
    const s2 = scene([symbol, textLabel, instance]);
    const inst = {
      ...instance,
      componentPropAssignments: [
        { defID: g(8, 1), value: { textValue: { characters: "Swapped" } } },
      ],
    };
    expect(expand(s2, inst).kids[0]?.textData.characters).toBe("Swapped");
  });
});

describe("variable colours", () => {
  const variable = (value: object) => ({
    key: "k",
    variableDataValues: { entries: [{ variableData: { value } }] },
  });
  const bound = { value: { alias: { assetRef: { key: "k" } } } };

  it("a bound variable wins over a stale cached colour, and follows alias chains", () => {
    const s = scene([], [], [variable({ colorValue: { r: 0, g: 0, b: 1, a: 1 } })]);
    expect(resolveColor(s, { r: 1, g: 0, b: 0, a: 1 }, bound).b).toBe(1);
    const chained = scene(
      [],
      [],
      [
        {
          key: "k",
          variableDataValues: {
            entries: [{ variableData: { value: { alias: { assetRef: { key: "k2" } } } } }],
          },
        },
        {
          key: "k2",
          variableDataValues: {
            entries: [{ variableData: { value: { colorValue: { r: 0, g: 1, b: 0, a: 1 } } } }],
          },
        },
      ],
    );
    expect(resolveColor(chained, { r: 1, g: 0, b: 0, a: 1 }, bound).g).toBe(1);
  });

  it("the variable's alpha replaces paint opacity instead of multiplying with it", async () => {
    const s = scene(
      [
        {
          guid: g(1),
          type: "RECTANGLE",
          size: { x: 4, y: 4 },
          // the cache mirrors the variable's alpha into paint.opacity: applying both gives 0.25
          fillPaints: [{ ...solid(1, 0, 0), opacity: 0.5, colorVar: bound }],
        },
      ],
      [],
      [variable({ colorValue: { r: 0, g: 0, b: 1, a: 0.5 } })],
    );
    const [r, gr, b, a] = pixel((await raster(s, "0:1")).png, 2, 2);
    expect([r, gr, b]).toEqual([0, 0, 255]);
    expect(a).toBeGreaterThan(120);
    expect(a).toBeLessThan(135);
  });
});

describe("strokes", () => {
  const stroked = (align: string, weight = 4) =>
    scene(
      [
        {
          guid: g(1),
          type: "FRAME",
          size: { x: 60, y: 60 },
          transform: at(0, 0),
          frameMaskDisabled: true,
        },
        {
          guid: g(2),
          parentIndex: pi(1, "a"),
          type: "RECTANGLE",
          size: { x: 20, y: 20 },
          transform: at(20, 20),
          strokePaints: [solid(1, 0, 0)],
          strokeWeight: weight,
          strokeAlign: align,
          fillGeometry: [{ commandsBlob: 0, windingRule: "NONZERO" }],
          // baked stroke geometry is centred on the outline: ±weight around it (2x the width),
          // as a ring (evenodd) — INSIDE/OUTSIDE is applied by clipping it
          strokeGeometry: [{ commandsBlob: 1, windingRule: "ODD" }],
        },
      ],
      [
        rectBlob(0, 0, 20, 20),
        blob(
          [1, -4, -4],
          [2, 24, -4],
          [2, 24, 24],
          [2, -4, 24],
          [0],
          [1, 4, 4],
          [2, 16, 4],
          [2, 16, 16],
          [2, 4, 16],
          [0],
        ),
      ],
    );

  it("INSIDE keeps only the part of the stroke within the shape", async () => {
    const { png } = await raster(stroked("INSIDE"), "0:1");
    expect(pixel(png, 22, 30)).toEqual([255, 0, 0, 255]); // inside the edge
    expect(pixel(png, 18, 30)[3]).toBe(0); // outside the edge: clipped away
  });

  it("OUTSIDE keeps only the part outside the shape", async () => {
    const { png } = await raster(stroked("OUTSIDE"), "0:1");
    expect(pixel(png, 18, 30)).toEqual([255, 0, 0, 255]);
    expect(pixel(png, 22, 30)[3]).toBe(0);
  });

  it("a frame's own stroke is drawn BEFORE its children", async () => {
    const s = scene([
      {
        guid: g(1),
        type: "FRAME",
        size: { x: 40, y: 40 },
        fillPaints: [solid(1, 1, 1)],
        strokePaints: [solid(1, 0, 0)],
        strokeWeight: 4,
        strokeAlign: "INSIDE",
      },
      {
        guid: g(2),
        parentIndex: pi(1, "a"),
        type: "RECTANGLE",
        size: { x: 40, y: 20 },
        transform: at(0, 0),
        fillPaints: [solid(0, 0, 1)],
      },
    ]);
    const { png } = await raster(s, "0:1");
    expect(pixel(png, 20, 1)).toEqual([0, 0, 255, 255]); // child covers the top border
    expect(pixel(png, 20, 38)).toEqual([255, 0, 0, 255]); // bottom border still shows
  });
});

describe("effects and layers", () => {
  const shadowed = (showShadowBehindNode: boolean) =>
    scene([
      { guid: g(1), type: "FRAME", size: { x: 40, y: 40 }, frameMaskDisabled: true },
      {
        guid: g(2),
        parentIndex: pi(1, "a"),
        type: "RECTANGLE",
        size: { x: 20, y: 20 },
        transform: at(10, 10),
        effects: [
          {
            type: "DROP_SHADOW",
            color: { r: 0, g: 0, b: 0, a: 1 },
            offset: { x: 0, y: 0 },
            radius: 2,
            showShadowBehindNode,
            visible: true,
          },
        ],
      },
    ]);

  it("a drop shadow is knocked out under its own shape", async () => {
    const knocked = pixel((await raster(shadowed(false), "0:1")).png, 20, 20);
    expect(knocked[3]).toBe(0); // the see-through shape shows nothing beneath it
    const behind = pixel((await raster(shadowed(true), "0:1")).png, 20, 20);
    expect(behind[3]).toBeGreaterThan(200); // showShadowBehindNode keeps it
    // and the halo outside the shape is drawn either way
    expect(pixel((await raster(shadowed(false), "0:1")).png, 9, 20)[3]).toBeGreaterThan(0);
  });

  it("`descendant` picks the first VISIBLE layer with that name", () => {
    const s = scene([
      { guid: g(1), type: "FRAME", size: { x: 30, y: 10 } },
      {
        guid: g(2),
        parentIndex: pi(1, "a"),
        type: "RECTANGLE",
        name: "Icon",
        visible: false,
        size: { x: 5, y: 5 },
      },
      {
        guid: g(3),
        parentIndex: pi(1, "b"),
        type: "RECTANGLE",
        name: "Icon",
        size: { x: 7, y: 7 },
      },
    ]);
    expect(renderSvg(s, "0:1", { imageHref: () => "", descendant: "Icon" }).width).toBe(7);
    expect(() => renderSvg(s, "0:1", { imageHref: () => "", descendant: "Nope" })).toThrow(
      /no layer named/,
    );
  });
});

describe("render area", () => {
  // A card that does not clip, with a badge hanging 12px above it, plus a clipped frame
  // whose overflowing child must not grow the picture.
  const s = scene([
    { guid: g(1), type: "FRAME", size: { x: 50, y: 40 }, frameMaskDisabled: true },
    {
      guid: g(2),
      parentIndex: pi(1, "a"),
      type: "RECTANGLE",
      size: { x: 20, y: 10 },
      transform: at(5, -12),
      fillPaints: [solid(1, 0, 0)],
    },
    {
      guid: g(3),
      parentIndex: pi(1, "b"),
      type: "FRAME",
      size: { x: 10, y: 10 },
      transform: at(0, 20),
    },
    {
      guid: g(4),
      parentIndex: pi(3, "a"),
      type: "RECTANGLE",
      size: { x: 10, y: 10 },
      transform: at(45, 0),
    },
  ]);

  it("`drawn` includes children overflowing an unclipped node; `box` keeps the node's own box", async () => {
    const box = renderSvg(s, "0:1", { imageHref: () => "" });
    expect([box.width, box.height]).toEqual([50, 40]);
    const drawn = renderSvg(s, "0:1", { imageHref: () => "", area: "drawn" });
    expect([drawn.width, drawn.height, drawn.origin]).toEqual([50, 52, { x: 0, y: 12 }]);
    // the badge is in the picture, at the top
    const { png } = await rasterize(s, "0:1", 1, async () => undefined, undefined, "drawn");
    expect(pixel(png, 10, 2).slice(0, 3)).toEqual([255, 0, 0]);
  });
});

describe("raster", () => {
  it("initialises the WASM once and renders at the requested scale", async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="2"><rect width="4" height="2" fill="#0f0"/></svg>';
    const [a, b] = await Promise.all([svgToPng(svg, 3), svgToPng(svg, 1)]);
    expect(pixel(a, 11, 5)).toEqual([0, 255, 0, 255]);
    expect(new DataView(a.buffer, a.byteOffset).getUint32(16)).toBe(12);
    expect(new DataView(b.buffer, b.byteOffset).getUint32(16)).toBe(4);
  });
});
