import jpeg from "jpeg-js";
import { describe, expect, it } from "vitest";
import {
  bakeImage,
  collectImages,
  decodeImage,
  drawRect,
  encodePng,
} from "../../src/design/assets/images.ts";
import { collectIcons } from "../../src/design/assets/icons.ts";
import { at, blob, g, pi, scene, solidPng, solid } from "./fixture.ts";

const rgba = (w: number, h: number, f: (x: number, y: number) => number[]) => {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(f(x, y), (y * w + x) * 4);
  return { data, width: w, height: h };
};
const px = (img: { data: Uint8Array; width: number }, x: number, y: number) => [
  ...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4),
];

describe("image baking", () => {
  it("shrinks with an exact-area box filter (a 2x2 checker averages to its mean)", () => {
    const src = rgba(4, 4, (x, y) => ((x + y) % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    const { image, filter } = bakeImage(src, 2, 2, { x: 0, y: 0, w: 2, h: 2 }, 1);
    expect(filter).toBe("box");
    expect(px(image, 0, 0)).toEqual([128, 128, 128, 255]);
  });

  it("enlarges with nearest neighbour: hard pixels, no blending", () => {
    const src = rgba(2, 1, (x) => (x ? [255, 0, 0, 255] : [0, 0, 255, 255]));
    const { image, filter } = bakeImage(src, 8, 4, { x: 0, y: 0, w: 8, h: 4 }, 1);
    expect(filter).toBe("nearest");
    expect(px(image, 3, 0)).toEqual([0, 0, 255, 255]);
    expect(px(image, 4, 0)).toEqual([255, 0, 0, 255]);
  });

  it("keeps the fractional placement in one pass (a half-pixel offset blends once)", () => {
    // 4px-wide white image shrunk 1:1 and placed 0.5px right: the first pixel is half covered
    const src = rgba(4, 1, () => [255, 255, 255, 255]);
    const { image } = bakeImage(src, 6, 1, { x: 0.5, y: 0, w: 4, h: 1 }, 1);
    // not enlarging (w*S == iw) → box. The image spans 0.5..4.5: pixel 0 is empty, 1..3 full, pixel 4
    // half covered — alpha halves, colour stays white (premultiplied, so no grey fringe)
    expect(px(image, 0, 0)[3]).toBe(128);
    expect(px(image, 1, 0)).toEqual([255, 255, 255, 255]);
    expect(px(image, 4, 0)).toEqual([255, 255, 255, 128]);
    expect(px(image, 5, 0)[3]).toBe(0);
  });

  it("composites over a background colour", () => {
    const src = rgba(2, 2, () => [0, 0, 0, 0]);
    const { image } = bakeImage(src, 2, 2, { x: 0, y: 0, w: 2, h: 2 }, 1, [10, 20, 30]);
    expect(px(image, 1, 1)).toEqual([10, 20, 30, 255]);
  });

  it("decodes PNG and JPEG, rejects the rest", () => {
    const png = decodeImage(solidPng(3, 2, () => [9, 8, 7, 255]));
    expect([png.width, png.height, ...px(png, 0, 0)]).toEqual([3, 2, 9, 8, 7, 255]);
    const raw = new Uint8Array(4 * 4 * 4).fill(200);
    const j = decodeImage(
      new Uint8Array(jpeg.encode({ data: raw, width: 4, height: 4 }, 100).data),
    );
    expect([j.width, j.height]).toEqual([4, 4]);
    expect(Math.abs(px(j, 1, 1)[0]! - 200)).toBeLessThan(4);
    expect(() => decodeImage(new Uint8Array([0x52, 0x49, 0x46, 0x46]))).toThrow(/unsupported/);
    expect(decodeImage(encodePng(png)).width).toBe(3);
  });

  it("computes cover / contain / stretch draw boxes, skips tiles", () => {
    expect(drawRect({ imageScaleMode: "FILL" }, 100, 50, 200, 200)).toEqual({
      x: 0,
      y: -25,
      w: 100,
      h: 100,
    });
    expect(drawRect({ imageScaleMode: "FIT" }, 100, 50, 200, 200)).toEqual({
      x: 25,
      y: 0,
      w: 50,
      h: 50,
    });
    const stretch = {
      imageScaleMode: "STRETCH",
      transform: { m00: 0.5, m01: 0, m02: 0.25, m10: 0, m11: 1, m12: 0 },
    };
    expect(drawRect(stretch, 100, 50, 10, 10)).toEqual({ x: -50, y: 0, w: 200, h: 50 });
    expect(drawRect({ imageScaleMode: "TILE" }, 10, 10, 5, 5)).toBeUndefined();
  });

  it("collects every distinct image fill under a node, once", () => {
    const hash = new Uint8Array(20).fill(7);
    const img = { type: "IMAGE", image: { hash }, imageScaleMode: "FILL", visible: true };
    const s = scene([
      { guid: g(1), type: "FRAME", size: { x: 50, y: 50 } },
      {
        guid: g(2),
        parentIndex: pi(1, "a"),
        type: "RECTANGLE",
        name: "Photo",
        size: { x: 20, y: 10 },
        fillPaints: [img],
      },
      {
        guid: g(3),
        parentIndex: pi(1, "b"),
        type: "RECTANGLE",
        name: "Photo",
        size: { x: 20, y: 10 },
        fillPaints: [img],
      },
      {
        guid: g(4),
        parentIndex: pi(1, "c"),
        type: "RECTANGLE",
        name: "Hidden",
        visible: false,
        size: { x: 1, y: 1 },
        fillPaints: [img],
      },
    ]);
    const uses = collectImages(s, "0:1");
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatchObject({
      hash: "07".repeat(20),
      ew: 20,
      eh: 10,
      name: "photo-07070707",
    });
  });
});

describe("icon collection", () => {
  const rectBlob = blob([1, 0, 0], [2, 4, 0], [2, 4, 4], [0]);
  const s = scene(
    [
      { guid: g(1), type: "FRAME", name: "Page", size: { x: 400, y: 400 } },
      // small frame of vectors: an icon
      {
        guid: g(2),
        parentIndex: pi(1, "a"),
        type: "FRAME",
        name: "Cart Icon",
        size: { x: 24, y: 24 },
        transform: at(0, 0),
      },
      {
        guid: g(3),
        parentIndex: pi(2, "a"),
        type: "VECTOR",
        name: "path",
        size: { x: 4, y: 4 },
        fillPaints: [solid(0, 0, 0)],
        fillGeometry: [{ commandsBlob: 0, windingRule: "NONZERO" }],
      },
      // small frame with text: not an icon
      { guid: g(4), parentIndex: pi(1, "b"), type: "FRAME", name: "Badge", size: { x: 24, y: 24 } },
      { guid: g(5), parentIndex: pi(4, "a"), type: "VECTOR", name: "bg", size: { x: 4, y: 4 } },
      { guid: g(6), parentIndex: pi(4, "b"), type: "TEXT", name: "label", size: { x: 4, y: 4 } },
      // a vector directly on the page: an icon of its own
      {
        guid: g(7),
        parentIndex: pi(1, "c"),
        type: "VECTOR",
        name: "Logo",
        size: { x: 90, y: 20 },
        fillGeometry: [{ commandsBlob: 0, windingRule: "NONZERO" }],
      },
      // hidden: skipped
      {
        guid: g(8),
        parentIndex: pi(1, "d"),
        type: "VECTOR",
        name: "Ghost",
        visible: false,
        size: { x: 4, y: 4 },
      },
    ],
    [rectBlob],
  );

  it("exports vector layers and vector-only small frames as SVG", () => {
    const icons = collectIcons(s, "0:1");
    // "Badge" has text, so the frame is not an icon — its vector layer still is an asset
    expect(icons.map((i) => i.name)).toEqual(["cart-icon", "bg", "logo"]);
    expect(icons[0]?.svg).toMatch(/^<svg/);
    expect([icons[0]?.width, icons[1]?.width, icons[2]?.width]).toEqual([24, 4, 90]);
  });
});
