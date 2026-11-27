import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { designChangesCommand, designImportCommand } from "../../src/commands/design.ts";
import { designChanges } from "../../src/design/changes.ts";
import type { LocalDesign } from "../../src/design/local.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { at, figKiwi, g, pi, scene, solid, zip } from "./fixture.ts";

const img = (name: string, byte: number) => ({
  type: "IMAGE",
  visible: true,
  imageScaleMode: "FILL",
  image: { name, hash: new Uint8Array(20).fill(byte) },
});

// DOCUMENT > CANVAS > FRAME "Landing" > [TEXT title, RECT photo, RECT badge]
const base = (o: { title?: string; photo?: number; photoAt?: [number, number]; badge?: boolean; jitter?: number } = {}) => [
  { guid: g(0), type: "DOCUMENT" },
  { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "Screens" },
  { guid: g(2), parentIndex: pi(1, "a"), type: "FRAME", name: "Landing", size: { x: 1280, y: 900 }, transform: at(0, 0) },
  {
    guid: g(3),
    parentIndex: pi(2, "a"),
    type: "TEXT",
    name: "Title",
    size: { x: 300, y: 40 },
    transform: at(40, 40 + (o.jitter ?? 0)),
    textData: { characters: o.title ?? "Guide" },
    fontName: { family: "Inter", style: "Bold" },
    fontSize: 32,
    fillPaints: [solid(0, 0, 0)],
  },
  {
    guid: g(4),
    parentIndex: pi(2, "b"),
    type: "ROUNDED_RECTANGLE",
    name: "Photo",
    size: { x: 200, y: 300 },
    transform: at(...(o.photoAt ?? [40, 120])),
    // Same layer name, same paint name: only the bytes behind it differ.
    fillPaints: [img("photo", o.photo ?? 1)],
  },
  ...(o.badge === false
    ? []
    : [{ guid: g(5), parentIndex: pi(2, "c"), type: "ROUNDED_RECTANGLE", name: "Badge", size: { x: 20, y: 8 }, transform: at(40, 440), fillPaints: [solid(0, 0, 0)] }]),
];
const design = (nodes: any[]) => ({ scene: scene(nodes) }) as unknown as LocalDesign;

describe("designChanges", () => {
  it("names the node and the field for each kind of change", () => {
    const c = designChanges(design(base()), design(base({ title: "Guide to Rio", photo: 2, photoAt: [300, 120], badge: false })));
    expect(c.compared).toBe(1);
    const [f] = c.frames;
    expect(f).toMatchObject({ id: "0:2", status: "changed" });
    expect(f!.changes).toHaveLength(3); // floor: one per node touched, no more
    const by = Object.fromEntries(f!.changes.map((x) => [x.name, x]));
    expect(by.Title).toMatchObject({ change: "changed", fields: ["text"] });
    // The photo was swapped AND moved; its layer name and paint name did not change.
    expect(by.Photo).toMatchObject({ change: "changed", fields: ["position", "image"], box: [300, 120, 200, 300] });
    expect(by.Badge).toMatchObject({ change: "removed" });
  });

  it("FALSE POSITIVE: a re-save that only jitters a float is unchanged, and says how much it read", () => {
    const c = designChanges(design(base()), design(base({ jitter: 0.004 })));
    expect(c.frames).toEqual([{ id: "0:2", name: "Landing", status: "unchanged", nodes: 3, changes: [] }]);
    expect(c.changed).toBe(0);
    expect(c.compared).toBe(1); // "no changes" is a claim about one frame actually read
  });

  it("two files with no frame in common compare nothing, which is not 'no changes'", () => {
    const other = base().map((n) => (n.type === "FRAME" ? { ...n, guid: g(77) } : n));
    const c = designChanges(design(base()), design(other));
    expect(c.compared).toBe(0);
    expect(c.frames.map((f) => f.status).sort()).toEqual(["added", "removed"]);
  });

  it("a frame scope leaves the other frames out", () => {
    const c = designChanges(design(base()), design(base({ title: "x" })), new Set(["9:9"]));
    expect(c).toEqual({ compared: 0, changed: 0, frames: [] });
  });
});

describe("import keeps the version it replaces", () => {
  let tmp = makeTmpDir();
  beforeEach(() => {
    tmp = makeTmpDir();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    tmp.cleanup();
    vi.restoreAllMocks();
  });
  // The kiwi fixture schema has no image paint: a text change is what these two files differ by.
  const kiwi = (title: string) =>
    zip({
      "canvas.fig": figKiwi([
        { guid: g(0), type: "DOCUMENT" },
        { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "Screens" },
        { guid: g(2), parentIndex: pi(1, "a"), type: "FRAME", name: "Landing", size: { x: 1280, y: 900 }, transform: at(0, 0), fillPaints: [solid(1, 1, 1)] },
        { guid: g(3), parentIndex: pi(2, "a"), type: "TEXT", name: "Title", size: { x: 300, y: 40 }, transform: at(40, 40), textData: { characters: title }, fontName: { family: "Inter", style: "Bold", postscript: "" }, fontSize: 32, fillPaints: [solid(0, 0, 0)] },
      ]),
    });
  const write = (name: string, title: string) => {
    const p = join(tmp.path, name);
    writeFileSync(p, kiwi(title));
    return p;
  };

  it("with no earlier version, `changes` compares nothing (exit 2), never 'no changes'", async () => {
    const dir = join(tmp.path, ".parity");
    expect(await designImportCommand(write("v1.fig", "Guide"), { dir })).toBe(0);
    expect(existsSync(join(dir, "design", "source.prev.fig"))).toBe(false);
    expect(await designChangesCommand({ dir })).toBe(2);
  });

  it("a newer file rotates the old one to source.prev.fig and `changes` lists what moved (exit 1)", async () => {
    const dir = join(tmp.path, ".parity");
    await designImportCommand(write("v1.fig", "Guide"), { dir });
    expect(await designImportCommand(write("v2.fig", "Guide to Rio"), { dir })).toBe(0);
    expect(existsSync(join(dir, "design", "source.prev.fig"))).toBe(true);
    const saved = JSON.parse(readFileSync(join(dir, "design", "changes.json"), "utf8"));
    expect(saved).toMatchObject({ compared: 1, changed: 1 });
    let got: any;
    expect(await designChangesCommand({ dir, json: true }, { write: (c) => (got = c) })).toBe(1);
    expect(got.frames[0].changes).toEqual([expect.objectContaining({ id: "0:3", change: "changed", fields: ["text"] })]);
  });

  it("FALSE POSITIVE: importing the same bytes again rotates nothing, so the real update is still comparable", async () => {
    const dir = join(tmp.path, ".parity");
    await designImportCommand(write("v1.fig", "Guide"), { dir });
    await designImportCommand(write("v2.fig", "Guide to Rio"), { dir });
    // Same content from another path: a rotation here would leave prev == current.
    expect(await designImportCommand(write("v2-copy.fig", "Guide to Rio"), { dir })).toBe(0);
    expect(await designChangesCommand({ dir })).toBe(1);
  });

  it("an unchanged frame is exit 0 only because a frame was read on both sides", async () => {
    const dir = join(tmp.path, ".parity");
    await designImportCommand(write("v1.fig", "Guide"), { dir });
    expect(await designChangesCommand({ dir, prev: write("same.fig", "Guide") })).toBe(0);
  });
});
