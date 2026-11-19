import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeMessage } from "../../src/design/fig/decode.ts";
import { buildScene, pagesOf, topFrameOf, view } from "../../src/design/fig/scene.ts";
import { extractCanvas, listZipEntries, readZipEntry } from "../../src/design/fig/zip.ts";
import { openLocal } from "../../src/design/local.ts";
import { openCached } from "../../src/design/open.ts";
import { openDesign } from "../../src/design/provider.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { at, figKiwi, g, pixel, pi, rectBlob, solid, zip } from "./fixture.ts";

// DOCUMENT > [CANVAS "Cover" > FRAME "Card" > RECT + TEXT, CANVAS "Internal" (hidden plumbing)]
const nodes = [
  { guid: g(0), type: "DOCUMENT", name: "Document" },
  { guid: g(1), parentIndex: pi(0, "b"), type: "CANVAS", name: "Cover" },
  { guid: g(9), parentIndex: pi(0, "z"), type: "CANVAS", name: "Internal", internalOnly: true },
  {
    guid: g(2),
    parentIndex: pi(1, "a"),
    type: "FRAME",
    name: "Card",
    size: { x: 100, y: 60 },
    transform: at(0, 0),
    fillPaints: [solid(1, 1, 1)],
  },
  {
    guid: g(4),
    parentIndex: pi(2, "b"),
    type: "TEXT",
    name: "Title",
    size: { x: 40, y: 10 },
    transform: at(5, 40),
    textData: { characters: "Hello card" },
    fillPaints: [solid(0, 0, 0)],
    derivedTextData: {
      glyphs: [
        { commandsBlob: 0, position: { x: 5, y: 10 }, fontSize: 10, firstCharacter: 0, advance: 1 },
      ],
    },
  },
  {
    guid: g(3),
    parentIndex: pi(2, "a"),
    type: "RECTANGLE",
    name: "Swatch",
    size: { x: 20, y: 20 },
    transform: at(10, 10),
    fillPaints: [solid(1, 0, 0)],
  },
  {
    guid: g(5),
    parentIndex: pi(1, "c"),
    type: "FRAME",
    name: "Card Variant",
    size: { x: 8, y: 8 },
    transform: at(0, 0),
  },
  {
    guid: g(6),
    parentIndex: pi(0, "y"),
    type: "FRAME",
    name: "Brand Yellow",
    styleType: "FILL",
    fillPaints: [solid(1, 0.7, 0.1)],
  },
];
const canvas = figKiwi(nodes, [rectBlob(0, 0, 1, 1)]);

describe("fig-kiwi decode + scene", () => {
  it("decodes the version, nodes and blobs", () => {
    const { version, message } = decodeMessage(canvas);
    expect(version).toBe(48);
    expect(message.nodeChanges).toHaveLength(nodes.length);
    expect(message.blobs).toHaveLength(1);
  });

  it("rejects non-fig input", () => {
    expect(() => decodeMessage(new Uint8Array(16))).toThrow(/fig-kiwi/);
  });

  it("builds an ordered tree and hides internal-only pages", () => {
    const scene = buildScene(canvas);
    expect(pagesOf(scene).map((p) => p.name)).toEqual(["Cover"]);
    const card = scene.byId.get("0:2");
    // sibling order is the fractional-index string, not the node-change order
    expect(view(scene, card!, 0).children.map((c: { name: string }) => c.name)).toEqual([
      "Swatch",
      "Title",
    ]);
  });

  it("view drops render caches but keeps the properties", () => {
    const scene = buildScene(canvas);
    const v = view(scene, scene.byId.get("0:4")!, 0);
    expect(v.derivedTextData).toBeUndefined();
    expect(v.guid).toBeUndefined();
    expect(v.textData.characters).toBe("Hello card");
  });
});

describe("zip reading", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const fig = zip({
    "canvas.fig": canvas,
    "meta.json": new TextEncoder().encode('{"file_name":"x"}'),
    [`images/${"a".repeat(40)}`]: png,
  });

  it("extracts canvas.fig and meta, and reads one entry without the rest", async () => {
    const blob = new Blob([fig as BlobPart]);
    const { canvas: c, meta } = await extractCanvas(blob);
    expect(c.length).toBe(canvas.length);
    expect(meta).toEqual({ file_name: "x" });
    expect(await readZipEntry(blob, `images/${"a".repeat(40)}`)).toEqual(png);
    expect(await readZipEntry(blob, "images/missing")).toBeUndefined();
    expect(await listZipEntries(blob, "images/")).toEqual([`images/${"a".repeat(40)}`]);
  });

  it("accepts a bare fig-kiwi file and rejects other bytes", async () => {
    expect((await extractCanvas(new Blob([canvas as BlobPart]))).canvas.length).toBe(canvas.length);
    await expect(extractCanvas(new Blob([new Uint8Array(64)]))).rejects.toThrow(/not a Figma/);
  });
});

describe("local provider", () => {
  let tmp = makeTmpDir();
  beforeEach(() => {
    tmp = makeTmpDir();
  });
  afterEach(() => {
    tmp.cleanup();
    vi.restoreAllMocks();
  });

  const open = async () => {
    const dir = join(tmp.path, "design");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "source.fig");
    writeFileSync(path, zip({ "canvas.fig": canvas }));
    return openDesign({ local: path });
  };

  it("lists pages with frame sizes", async () => {
    const p = await open();
    const pages = await p.pages();
    expect(p.kind).toBe("local");
    expect(pages.map((x) => x.name)).toEqual(["Cover"]);
    expect(pages[0]?.frames.find((f) => f.name === "Card")).toMatchObject({
      id: "0:2",
      width: 100,
      height: 60,
    });
  });

  it("node / search / texts / tokens", async () => {
    const p = await open();
    expect((await p.node("0:4", 0))?.name).toBe("Title");
    expect(await p.node("9:9")).toBeNull();
    expect((await p.search({ query: "hello" })).map((h) => h.id)).toEqual(["0:4"]);
    expect((await p.search({ query: "card", type: "FRAME" })).map((h) => h.name)).toEqual([
      "Card",
      "Card Variant",
    ]);
    expect(await p.search({ query: "card", under: "0:5" })).toEqual([
      expect.objectContaining({ name: "Card Variant" }),
    ]);
    expect(await p.texts("0:2")).toEqual([{ id: "0:4", name: "Title", text: "Hello card" }]);
    const t = await p.tokens();
    expect(t.styles).toEqual([
      expect.objectContaining({ name: "Brand Yellow", styleType: "FILL", value: "#ffb21a" }),
    ]);
  });

  it("renders a frame to PNG with the right colours and size", async () => {
    const p = await open();
    const r = await p.render("0:2", { scale: 2 });
    expect([r.width, r.height, r.scale]).toEqual([200, 120, 2]);
    expect(pixel(r.png, 40, 40)).toEqual([255, 0, 0, 255]); // swatch (10..30 css px)
    expect(pixel(r.png, 190, 110)).toEqual([255, 255, 255, 255]); // card fill
    // the glyph blob is a 10px square at (10,40) in frame space (text node @5,40 + glyph @5)
    expect(pixel(r.png, 30, 90)).toEqual([0, 0, 0, 255]);
  });

  it("inspect shows what Figma draws", async () => {
    const p = await open();
    const text = (await p.inspect?.("0:2")) ?? "";
    expect(text).toContain('FRAME "Card" 100x60');
    expect(text).toContain("bg=#ffffff");
    expect(text).toContain('RECTANGLE "Swatch" 20x20 @10,10 | bg=#ff0000');
  });

  it("an unknown node is an error, never an empty render", async () => {
    const p = await open();
    await expect(p.render("9:9")).rejects.toThrow(/not found/);
  });

  it("openCached decodes a file once and again only when it changes", async () => {
    const dir = join(tmp.path, "design");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "source.fig");
    writeFileSync(path, zip({ "canvas.fig": canvas }));
    const a = openCached(path);
    expect(openCached(path)).toBe(a); // plan audit: one decode for every component of the run
    expect((await a).kind).toBe("local");
    writeFileSync(path, zip({ "canvas.fig": canvas, "meta.json": new TextEncoder().encode("{}") }));
    expect(openCached(path)).not.toBe(a);
  });

  it("topFrameOf: the screen a nested node is drawn on, the node itself when top-level", () => {
    const sc = buildScene(canvas);
    expect(topFrameOf(sc, "0:3")?.name).toBe("Card"); // RECTANGLE inside FRAME "Card"
    expect(topFrameOf(sc, "0:2")?.name).toBe("Card");
    expect(topFrameOf(sc, "9:9")).toBeUndefined();
  });

  it("pages() and the import index look through Sections (nested too) for frames", async () => {
    const dir = join(tmp.path, "design");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "source.fig");
    writeFileSync(
      path,
      zip({
        "canvas.fig": figKiwi([
          { guid: g(0), type: "DOCUMENT" },
          { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "Flows" },
          { guid: g(2), parentIndex: pi(1, "a"), type: "SECTION", name: "Checkout", size: { x: 4000, y: 3000 }, transform: at(0, 0) },
          { guid: g(3), parentIndex: pi(2, "a"), type: "FRAME", name: "desktop/cart", size: { x: 1440, y: 900 }, transform: at(0, 0) },
          { guid: g(4), parentIndex: pi(2, "b"), type: "SECTION", name: "Mobile", size: { x: 900, y: 900 }, transform: at(0, 0) },
          { guid: g(5), parentIndex: pi(4, "a"), type: "FRAME", name: "mobile/cart", size: { x: 390, y: 844 }, transform: at(0, 0) },
          { guid: g(6), parentIndex: pi(5, "a"), type: "INSTANCE", name: "Button", size: { x: 10, y: 10 }, transform: at(0, 0) },
          { guid: g(7), parentIndex: pi(1, "b"), type: "FRAME", name: "home", size: { x: 1440, y: 900 }, transform: at(0, 0) },
        ]),
      }),
    );
    const pages = await (await openDesign({ local: path })).pages();
    expect(pages[0]?.frames.map((f) => f.name)).toEqual(["desktop/cart", "mobile/cart", "home"]);
    const { designImportCommand } = await import("../../src/commands/design.ts");
    const parity = join(tmp.path, ".parity");
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await designImportCommand(path, { dir: parity })).toBe(0);
    const idx = JSON.parse(readFileSync(join(parity, "design", "index.json"), "utf8"));
    expect(idx.pages[0].frames.map((f: { name: string }) => f.name)).toEqual(["desktop/cart", "mobile/cart", "home"]);
    expect(idx.instances["0:5"]).toEqual(["Button"]);
  });

  it("topFrameOf: a screen inside a Section, and an instance-internal id resolved through its instance", async () => {
    const { scene } = await import("./fixture.ts");
    const sc = scene([
      { guid: g(0), type: "DOCUMENT" },
      { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS" },
      { guid: g(2), parentIndex: pi(1, "a"), type: "SECTION", name: "Checkout flow", size: { x: 4000, y: 3000 } },
      { guid: g(3), parentIndex: pi(2, "a"), type: "FRAME", name: "desktop/cart", size: { x: 1440, y: 2000 } },
      { guid: g(4), parentIndex: pi(3, "a"), type: "INSTANCE", name: "Card", size: { x: 300, y: 420 } },
    ]);
    expect(topFrameOf(sc, "0:4")?.name).toBe("desktop/cart");
    expect(topFrameOf(sc, "I0:4;12:7")?.name).toBe("desktop/cart");
  });

  it("openLocal fails loudly on a non-.fig file", async () => {
    const path = join(tmp.path, "bad.fig");
    writeFileSync(path, new Uint8Array(64));
    await expect(openLocal(path)).rejects.toThrow(/not a Figma/);
  });
});
