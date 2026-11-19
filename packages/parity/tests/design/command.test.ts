import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  candidatePreset,
  designAssetsCommand,
  designDiffCommand,
  designImportCommand,
  designPagesCommand,
  designRenderCommand,
  designSearchCommand,
  judgeAndWrite,
} from "../../src/commands/design.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { at, figKiwi, g, pi, rectBlob, solid, solidPng, zip } from "./fixture.ts";

const nodes = [
  { guid: g(0), type: "DOCUMENT" },
  { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "Home" },
  {
    guid: g(2),
    parentIndex: pi(1, "a"),
    type: "FRAME",
    name: "Hero",
    size: { x: 40, y: 20 },
    transform: at(0, 0),
    fillPaints: [solid(1, 1, 1)],
  },
  {
    guid: g(3),
    parentIndex: pi(2, "a"),
    type: "VECTOR",
    name: "Arrow",
    size: { x: 10, y: 10 },
    transform: at(5, 5),
    fillPaints: [solid(0, 0, 0)],
    fillGeometry: [{ commandsBlob: 0, windingRule: "NONZERO" }],
  },
];
const fig = zip({ "canvas.fig": figKiwi(nodes, [rectBlob(0, 0, 10, 10)]) });

let tmp = makeTmpDir();
let log: ReturnType<typeof vi.spyOn>;
let err: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  tmp = makeTmpDir();
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  err = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  tmp.cleanup();
  vi.restoreAllMocks();
});

const importFig = async () => {
  const src = join(tmp.path, "in.fig");
  writeFileSync(src, fig);
  const dir = join(tmp.path, ".parity");
  expect(await designImportCommand(src, { dir })).toBe(0);
  return dir;
};

describe("parity design import", () => {
  it("copies the file and writes an index with real counts", async () => {
    const dir = await importFig();
    expect(existsSync(join(dir, "design", "source.fig"))).toBe(true);
    const index = JSON.parse(readFileSync(join(dir, "design", "index.json"), "utf8"));
    expect(index.pages).toHaveLength(1);
    expect(index.pages[0].frames).toEqual([
      expect.objectContaining({ id: "0:2", width: 40, height: 20 }),
    ]);
    expect(String(log.mock.calls[0]?.[0])).toContain("1 pages, 1 frames, 0 components");
  });

  it("a file with no frames is an error, not an empty success", async () => {
    const empty = join(tmp.path, "empty.fig");
    writeFileSync(
      empty,
      zip({
        "canvas.fig": figKiwi([
          { guid: g(0), type: "DOCUMENT" },
          { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "P" },
        ]),
      }),
    );
    expect(await designImportCommand(empty, { dir: join(tmp.path, ".parity") })).toBe(1);
    expect(existsSync(join(tmp.path, ".parity", "design", "source.fig"))).toBe(false);
  });

  it("rejects a file that is not a .fig", async () => {
    const bad = join(tmp.path, "bad.fig");
    writeFileSync(bad, new Uint8Array(64));
    expect(await designImportCommand(bad, { dir: tmp.path })).toBe(1);
    expect(String(err.mock.calls[0]?.[0])).toMatch(/not a Figma/);
  });
});

describe("read commands", () => {
  it("pages / search print JSON from the imported design", async () => {
    const dir = await importFig();
    expect(await designPagesCommand({ dir, json: true })).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))[0].name).toBe("Home");
    expect(await designSearchCommand("arrow", { dir, json: true })).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([
      expect.objectContaining({ id: "0:3" }),
    ]);
  });

  it("a missing design says how to get one", async () => {
    expect(await designPagesCommand({ dir: join(tmp.path, "nope") })).toBe(1);
    expect(String(err.mock.calls[0]?.[0])).toMatch(/design import/);
  });

  it("--remote without a file id is an error", async () => {
    expect(await designPagesCommand({ remote: true })).toBe(1);
  });

  it("render writes the PNG", async () => {
    const dir = await importFig();
    const out = join(tmp.path, "hero.png");
    expect(await designRenderCommand("0:2", { dir, out })).toBe(0);
    expect(readFileSync(out).subarray(1, 4).toString()).toBe("PNG");
    expect(await designRenderCommand("0:2", { dir, out, scale: "0" })).toBe(1);
  });

  it("assets exports icons and exits 2 when nothing was exported", async () => {
    const dir = await importFig();
    const out = join(tmp.path, "assets");
    expect(await designAssetsCommand({ dir, out, only: "icons" })).toBe(0);
    expect(existsSync(join(out, "icons", "arrow.svg"))).toBe(true);
    expect(await designAssetsCommand({ dir, out: join(tmp.path, "none"), only: "images" })).toBe(2);
  });

  it("assets dedupes names within a run and overwrites on a rerun", async () => {
    // Two screens, each with a different glyph named "Arrow": one run needs two names; a rerun
    // writes the same two files again, not arrow-3/arrow-4 beside the previous run's.
    const vec = (id: number, parent: number, blobIndex: number) => ({
      guid: g(id),
      parentIndex: pi(parent, "a"),
      type: "VECTOR",
      name: "Arrow",
      size: { x: 10, y: 10 },
      transform: at(0, 0),
      fillPaints: [solid(0, 0, 0)],
      fillGeometry: [{ commandsBlob: blobIndex, windingRule: "NONZERO" }],
    });
    const frame = (id: number, pos: string) => ({
      guid: g(id),
      parentIndex: pi(1, pos),
      type: "FRAME",
      name: `Screen ${id}`,
      size: { x: 40, y: 20 },
      transform: at(0, 0),
    });
    const src = join(tmp.path, "two.fig");
    writeFileSync(
      src,
      zip({
        "canvas.fig": figKiwi(
          [
            { guid: g(0), type: "DOCUMENT" },
            { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "Home" },
            frame(2, "a"),
            vec(3, 2, 0),
            frame(4, "b"),
            vec(5, 4, 1),
          ],
          [rectBlob(0, 0, 10, 10), rectBlob(0, 0, 5, 10)],
        ),
      }),
    );
    const dir = join(tmp.path, ".parity");
    expect(await designImportCommand(src, { dir })).toBe(0);
    const out = join(tmp.path, "assets");
    const icons = join(out, "icons");
    // The folder may be the site's own (`--out public`): a hand-made icon is not parity's to delete.
    mkdirSync(icons, { recursive: true });
    writeFileSync(join(icons, "hand-made.svg"), "<svg/>");
    expect(await designAssetsCommand({ dir, out, only: "icons" })).toBe(0);
    expect(readdirSync(icons).sort()).toEqual(["arrow-2.svg", "arrow.svg", "hand-made.svg", "manifest.json"]);
    expect(await designAssetsCommand({ dir, out, only: "icons" })).toBe(0);
    expect(readdirSync(icons).sort()).toEqual(["arrow-2.svg", "arrow.svg", "hand-made.svg", "manifest.json"]);
    expect(JSON.parse(readFileSync(join(icons, "manifest.json"), "utf8"))).toEqual({ "*": ["arrow", "arrow-2"] });
  });

  it("assets deletes only what the previous run of the same scope wrote", async () => {
    const dir = await importFig();
    const out = join(tmp.path, "assets");
    const icons = join(out, "icons");
    expect(await designAssetsCommand({ dir, out, only: "icons" })).toBe(0);
    // An icon the previous run wrote that the design no longer has: stale, removed on the rerun.
    writeFileSync(join(icons, "removed.svg"), "<svg/>");
    writeFileSync(join(icons, "manifest.json"), JSON.stringify({ "*": ["arrow", "removed"], "9:9": ["kept-by-other-node"] }));
    writeFileSync(join(icons, "kept-by-other-node.svg"), "<svg/>");
    expect(await designAssetsCommand({ dir, out, only: "icons" })).toBe(0);
    expect(existsSync(join(icons, "removed.svg"))).toBe(false);
    expect(existsSync(join(icons, "arrow.svg"))).toBe(true);
    // A --node run touches only its own scope: the other node's icons stay.
    expect(await designAssetsCommand({ dir, out, only: "icons", node: "0:2" })).toBe(0);
    expect(existsSync(join(icons, "kept-by-other-node.svg"))).toBe(true);
    expect(JSON.parse(readFileSync(join(icons, "manifest.json"), "utf8"))).toEqual({
      "*": ["arrow"],
      "9:9": ["kept-by-other-node"],
      "0:2": ["arrow"],
    });
  });

  it("a --node run never deletes icons another node exported", async () => {
    const dir = await importFig();
    const out = join(tmp.path, "assets");
    const icons = join(out, "icons");
    mkdirSync(icons, { recursive: true });
    writeFileSync(join(icons, "other.svg"), "<svg/>");
    writeFileSync(join(icons, "manifest.json"), JSON.stringify({ "7:7": ["other"] }));
    expect(await designAssetsCommand({ dir, out, only: "icons", node: "0:2" })).toBe(0);
    expect(await designAssetsCommand({ dir, out, only: "icons", node: "0:2" })).toBe(0);
    expect(readdirSync(icons).sort()).toEqual(["arrow.svg", "manifest.json", "other.svg"]);
  });
});

describe("parity design diff", () => {
  const frameSize = [80, 40]; // 40x20 css px at 2x

  const diff = async (capture: (p: string) => Promise<string | null>) => {
    const dir = await importFig();
    const outDir = join(tmp.path, "out");
    const code = await designDiffCommand(
      { dir, frame: "0:2", cand: "http://localhost:0", outDir, json: true },
      { capture: async (a) => capture(a.outPath) },
    );
    return { code, outDir };
  };
  const render = async (p: string) => {
    // the candidate is the design render itself: what a pixel-perfect port would produce
    const dir = join(tmp.path, ".parity");
    const { openLocal } = await import("../../src/design/local.ts");
    writeFileSync(
      p,
      (await (await openLocal(join(dir, "design", "source.fig"))).render("0:2")).png,
    );
  };

  it("exit 0 identical, with artifacts written", async () => {
    const { code, outDir } = await diff(async (p) => {
      await render(p);
      return null;
    });
    expect(code).toBe(0);
    for (const f of ["design.png", "cand.png", "approve.png", "result.json"])
      expect(existsSync(join(outDir, f))).toBe(true);
    const result = JSON.parse(readFileSync(join(outDir, "result.json"), "utf8"));
    expect(result).toMatchObject({
      verdict: "identical",
      real: 0,
      compared: frameSize[0]! * frameSize[1]!,
    });
  });

  it("exit 1 when the candidate is wrong", async () => {
    const { code } = await diff(async (p) => {
      writeFileSync(
        p,
        solidPng(80, 40, () => [255, 0, 0, 255]),
      );
      return null;
    });
    expect(code).toBe(1);
  });

  it("exit 2 when the capture failed or the size does not match: never a pass", async () => {
    expect((await diff(async () => "navigation timeout")).code).toBe(2);
    expect((await diff(async () => null)).code).toBe(2); // wrote no screenshot
    expect(
      (
        await diff(async (p) => {
          writeFileSync(
            p,
            solidPng(80, 90, () => [255, 255, 255, 255]),
          );
          return null;
        })
      ).code,
    ).toBe(2);
  });

  it("opens a screen's viewport, not the frame's full height, and crops the full page to the frame", async () => {
    const big = (w: number, h: number) =>
      zip({
        "canvas.fig": figKiwi([
          { guid: g(0), type: "DOCUMENT" },
          { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "P" },
          { guid: g(2), parentIndex: pi(1, "a"), type: "FRAME", name: "home", size: { x: w, y: h }, transform: at(0, 0), fillPaints: [solid(1, 1, 1)] },
        ]),
      });
    const seen: unknown[] = [];
    for (const [w, h] of [
      [1440, 3000],
      [390, 2000],
    ] as const) {
      const file = join(tmp.path, `f${w}.fig`);
      writeFileSync(file, big(w, h));
      await designDiffCommand(
        { file, frame: "0:2", cand: "http://cand.test/", scale: "1", outDir: join(tmp.path, `o${w}`), json: true },
        {
          capture: async (a) => {
            seen.push([a.width, a.height, a.clip, candidatePreset(a.width)]);
            return "stop here";
          },
        },
      );
    }
    expect(seen).toEqual([
      [1440, 900, { width: 1440, height: 3000 }, "desktop"],
      [390, 812, { width: 390, height: 2000 }, "mobile"],
    ]);
  });

  it("an incomplete design render (text with no glyphs) is inconclusive and captures nothing", async () => {
    const file = join(tmp.path, "noglyph.fig");
    writeFileSync(
      file,
      zip({
        "canvas.fig": figKiwi([
          { guid: g(0), type: "DOCUMENT" },
          { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "P" },
          { guid: g(2), parentIndex: pi(1, "a"), type: "FRAME", name: "Hero", size: { x: 40, y: 20 }, transform: at(0, 0) },
          { guid: g(3), parentIndex: pi(2, "a"), type: "TEXT", name: "Title", size: { x: 30, y: 10 }, transform: at(0, 0), textData: { characters: "Hello" } },
        ]),
      }),
    );
    let captured = 0;
    const code = await designDiffCommand(
      { file, frame: "0:2", cand: "http://cand.test/", outDir: join(tmp.path, "o") },
      {
        capture: async () => {
          captured++;
          return null;
        },
      },
    );
    expect(code).toBe(2);
    expect(captured).toBe(0);
    expect(err.mock.calls.flat().join(" ")).toContain('text "Title" has no glyph data');
  });

  it("rejects a malformed --viewport", async () => {
    const dir = await importFig();
    expect(await designDiffCommand({ dir, frame: "0:2", cand: "x", viewport: "wide" })).toBe(1);
  });
});

describe("judgeAndWrite", () => {
  it("maps the verdict to the exit code", () => {
    const white = solidPng(20, 20, () => [255, 255, 255, 255]);
    const red = solidPng(20, 20, () => [255, 0, 0, 255]);
    const big = solidPng(20, 40, () => [255, 255, 255, 255]);
    expect(judgeAndWrite(white, white, join(tmp.path, "a"), false)).toBe(0);
    expect(judgeAndWrite(white, red, join(tmp.path, "b"), false)).toBe(1);
    expect(judgeAndWrite(white, big, join(tmp.path, "c"), false)).toBe(2);
  });
});
