import { describe, expect, it } from "vitest";
import { colorKey, dimensions, resolveSwatches } from "../../src/sinks/deco-tanstack/index.ts";

describe("dimensions", () => {
  it("reads PNG and JPEG headers", () => {
    const png = Buffer.alloc(24);
    png.writeUInt32BE(0x89504e47, 0);
    png.writeUInt32BE(1440, 16);
    png.writeUInt32BE(400, 20);
    expect(dimensions(png)).toEqual({ width: 1440, height: 400 });
    // SOI, an APP0 segment of length 4, then SOF0 with height 300 and width 1200 ending on the last byte
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0x01, 0x2c, 0x04, 0xb0]);
    expect(dimensions(jpg)).toEqual({ width: 1200, height: 300 });
  });
});

describe("swatches", () => {
  it("colorKey strips accents and case", () => {
    expect(colorKey(" Azul Marinho Médio ")).toBe("azul marinho medio");
  });

  it("the most common colour thumb wins globally; products keep only what differs", () => {
    const r = resolveSwatches([
      { product: "a", key: "preto", colorFile: "/c/1.jpg" },
      { product: "b", key: "preto", colorFile: "/c/1.jpg" },
      { product: "c", key: "preto", colorFile: "/c/9.jpg" }, // collision: pinned per product
      { product: "d", key: "floral", colorFile: "/c/5.jpg", productFile: "/p/77.jpg" }, // printed fabric
    ]);
    expect(r.byColor).toEqual({ preto: "/c/1.jpg", floral: "/c/5.jpg" });
    expect(r.byProduct).toEqual({ c: { preto: "/c/9.jpg" }, d: { floral: "/p/77.jpg" } });
    expect(r.collisions).toHaveLength(1);
  });

  it("a colour whose thumb failed to download gets no URL", () => {
    expect(resolveSwatches([{ product: "a", key: "preto" }])).toMatchObject({ byColor: {}, byProduct: {} });
  });
});
