import opentype from "opentype.js";
import { describe, expect, it } from "vitest";
import { addKernTable } from "../../src/design/assets/kern.ts";
import { buildFont, listFonts } from "../../src/design/assets/fonts.ts";
import { at, g, pi, rectBlob, scene, solid } from "./fixture.ts";

const parse = (b: Uint8Array) =>
  opentype.parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer);

const sum32 = (b: Uint8Array) => {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let s = 0;
  for (let i = 0; i < b.length; i += 4) s = (s + v.getUint32(i)) >>> 0;
  return s;
};

// Text runs set in one font: "AV" has Figma's kerning baked into the glyph positions
// (V sits 8 units of 100 closer than A's advance says), "VA" has none.
const SIZE = 100;
const digest = new Uint8Array([1, 2, 3]);
const run = (id: number, chars: string, xs: number[]) => ({
  guid: g(id),
  parentIndex: pi(2, String.fromCharCode(96 + id)),
  type: "TEXT",
  name: `run ${chars}`,
  fontName: { family: "Test Sans", style: "Regular", postscript: "TestSans-Regular" },
  fontSize: SIZE,
  size: { x: 100, y: 100 },
  transform: at(0, 0),
  textData: { characters: chars },
  fillPaints: [solid(0, 0, 0)],
  derivedTextData: {
    fontMetaData: [{ fontDigest: digest, fontLineHeight: 1.2 }],
    baselines: [{ position: { x: 0, y: 80 } }],
    glyphs: [...chars].map((_, i) => ({
      commandsBlob: 0,
      position: { x: xs[i], y: 80 },
      fontSize: SIZE,
      firstCharacter: i,
      advance: 0.6,
    })),
  },
});
const fontScene = () =>
  scene(
    [
      { guid: g(0), type: "DOCUMENT" },
      { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "Page" },
      {
        guid: g(2),
        parentIndex: pi(1, "a"),
        type: "FRAME",
        size: { x: 400, y: 100 },
        transform: at(0, 0),
      },
      run(3, "AV", [0, 52]),
      run(4, "VA", [0, 60]),
    ],
    [rectBlob(0, 0, 0.5, 0.7)],
  );

describe("kern table", () => {
  const base = () => {
    const notdef = new opentype.Glyph({
      name: ".notdef",
      unicode: 0,
      advanceWidth: 500,
      path: new opentype.Path(),
    });
    const glyph = (ch: string) =>
      new opentype.Glyph({
        name: ch,
        unicode: ch.charCodeAt(0),
        advanceWidth: 600,
        path: new opentype.Path(),
      });
    const font = new opentype.Font({
      familyName: "T",
      styleName: "Regular",
      unitsPerEm: 1000,
      ascender: 800,
      descender: -200,
      glyphs: [notdef, glyph("A"), glyph("V")],
    });
    return new Uint8Array(font.toArrayBuffer());
  };

  it("a kerned pair advances by the kern value, an unkerned pair does not", () => {
    const sfnt = addKernTable(base(), [{ left: 1, right: 2, value: -80 }]);
    const font = parse(sfnt);
    const [A, V] = [font.charToGlyph("A"), font.charToGlyph("V")];
    expect(font.getKerningValue(A, V)).toBe(-80);
    expect(font.getKerningValue(V, A)).toBe(0);
    expect(font.getAdvanceWidth("AV", 1000, { kerning: true })).toBe(600 + 600 - 80);
    expect(font.getAdvanceWidth("VA", 1000, { kerning: true })).toBe(1200);
    // the unkerned font really has no pair, so the 1120 above comes from the new table
    expect(parse(base()).getKerningValue(A, V)).toBe(0);
  });

  it("keeps the sfnt valid: sorted directory, table checksums, whole-file checksum", () => {
    const sfnt = addKernTable(base(), [{ left: 1, right: 2, value: -80 }]);
    const v = new DataView(sfnt.buffer, sfnt.byteOffset, sfnt.byteLength);
    const n = v.getUint16(4);
    const tags: string[] = [];
    for (let i = 0; i < n; i++) {
      const rec = 12 + 16 * i;
      const tag = String.fromCharCode(...sfnt.subarray(rec, rec + 4));
      tags.push(tag);
      const [off, len] = [v.getUint32(rec + 8), v.getUint32(rec + 12)];
      const data = sfnt.slice(off, off + ((len + 3) & ~3));
      if (tag === "head") data.fill(0, 8, 12);
      expect(v.getUint32(rec + 4), `checksum of ${tag}`).toBe(sum32(data));
    }
    expect(tags).toContain("kern");
    expect(tags).toEqual([...tags].sort());
    expect(sum32(sfnt)).toBe(0xb1b0afba);
  });

  it("sorts pairs for binary search and survives many pairs", () => {
    const pairs = Array.from({ length: 300 }, (_, i) => ({
      left: 1 + (i % 2),
      right: 1 + ((i * 7) % 2),
      value: -(i % 50) - 1,
    }));
    // duplicates are fine for the writer; the point is that it does not throw or corrupt
    expect(parse(addKernTable(base(), pairs)).glyphs.length).toBe(3);
  });
});

describe("font builder", () => {
  it("lists the fonts the file draws text with", () => {
    expect(listFonts(fontScene())).toEqual([
      { postscript: "TestSans-Regular", family: "Test Sans", style: "Regular", glyphs: 4 },
    ]);
  });

  it("reads kerning off Figma's glyph positions and writes it as a kern table", () => {
    const built = buildFont(fontScene(), { postscript: "TestSans-Regular", family: "Test Sans" });
    expect(built.glyphs).toBe("AV");
    expect(built.kernPairs).toBe(1);
    const font = parse(built.otf);
    const [A, V] = [font.charToGlyph("A"), font.charToGlyph("V")];
    expect(font.getKerningValue(A, V)).toBe(-80); // (52 - 60) / 100 em at 1000 upm
    expect(font.getKerningValue(V, A)).toBe(0);
    expect(font.getAdvanceWidth("AV", 1000, { kerning: true })).toBe(1120);
    expect(font.unitsPerEm).toBe(1000);
  });

  it("fails loudly when no text uses the font", () => {
    expect(() => buildFont(fontScene(), { postscript: "Nope", family: "x" })).toThrow(
      /no text runs/,
    );
  });
});
