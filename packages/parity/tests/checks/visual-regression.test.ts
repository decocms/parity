import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  findingSeverity,
  heightDiffSeverity,
  isImperceptible,
  visualRegressionKeyframes,
} from "../../src/checks/visual-regression.ts";
import type { CaptureResult, HeatmapSide } from "../../src/commands/heatmap.ts";
import type { BoxNode, BoxTreeResult } from "../../src/engine/box-tree.ts";
import { notComparedSplit } from "../../src/report/visual-split.ts";
import type { PageCapture, VisualDiffPage } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/**
 * The run's visual module on the heatmap engine. Every fixture here is a pair
 * of PNGs plus the probe `run.ts` would have read off the live page — no model,
 * no network, which is the point: the same inputs must give the same findings.
 */

const W = 400;
const H = 1000;
const BG: [number, number, number] = [240, 240, 240];

type Patch = { x: number; y: number; w: number; h: number; rgb: [number, number, number] };

function makePng(path: string, patches: Patch[] = [], width = W, height = H): string {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (width * y + x) << 2;
      const p = patches.find((q) => x >= q.x && x < q.x + q.w && y >= q.y && y < q.y + q.h);
      const [r, g, b] = p?.rgb ?? BG;
      png.data[idx] = r;
      png.data[idx + 1] = g;
      png.data[idx + 2] = b;
      png.data[idx + 3] = 255;
    }
  }
  writeFileSync(path, PNG.sync.write(png));
  return path;
}

function node(key: string, rect: BoxNode["rect"], label: string | null = null): BoxNode {
  return { key, tag: key.split(">").pop() ?? key, depth: 0, label, rect, styles: {}, text: null };
}

function tree(nodes: BoxNode[]): BoxTreeResult {
  return { found: true, nodes, truncated: false };
}

function probe(
  screenshot: string,
  over: { repeat?: string | null; boxTree?: BoxTreeResult; side?: Partial<HeatmapSide> } = {},
): CaptureResult {
  return {
    side: {
      selector: null,
      matches: null,
      rect: null,
      screenshot,
      imageHosts: [],
      devicePixelRatio: 1,
      fontsStatus: "loaded",
      horizontalOverflow: null,
      ...over.side,
    },
    repeatScreenshot: over.repeat ?? null,
    boxTree: over.boxTree,
  };
}

function pages(
  prodShot: string,
  candShot: string,
  html?: { prod?: string; cand?: string },
  scroll?: { prod?: PageCapture["scrollGrowth"]; cand?: PageCapture["scrollGrowth"] },
) {
  const prod: PageCapture = makePageCapture({
    scrollGrowth: scroll?.prod,
    url: "https://x.com/",
    side: "prod",
    screenshotPath: prodShot,
    html: html?.prod ?? "",
  });
  const cand: PageCapture = makePageCapture({
    scrollGrowth: scroll?.cand,
    url: "https://x.com/",
    side: "cand",
    screenshotPath: candShot,
    html: html?.cand ?? "",
  });
  return { prodPages: [prod], candPages: [cand] };
}

describe("visualRegressionKeyframes (heatmap engine)", () => {
  let dir: { path: string; cleanup: () => void };
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => dir.cleanup());

  it("identical pages → pass, no issues — and the pass rests on a page actually compared", async () => {
    const p = makePng(join(dir.path, "p.png"));
    const pr = makePng(join(dir.path, "p-repeat.png"));
    const c = makePng(join(dir.path, "c.png"));
    const r = await visualRegressionKeyframes(
      makeContext({
        outDir: dir.path,
        ...pages(p, c),
        visualProbes: new Map([
          [p, probe(p, { repeat: pr })],
          [c, probe(c)],
        ]),
      }),
    );
    const vd = r.data?.visualDiff as {
      pagesChecked: number;
      parityOk: boolean;
      results: unknown[];
    };
    // Floor first: a pass over zero pages is the empty read this guards against.
    expect(vd.pagesChecked).toBe(1);
    expect(r.status).toBe("pass");
    expect(r.issues).toEqual([]);
    expect(vd.parityOk).toBe(true);
  });

  it("a shifted button → one offset finding that names the element and the px", async () => {
    const button = { x: 100, w: 200, h: 40, rgb: [20, 20, 200] as [number, number, number] };
    const p = makePng(join(dir.path, "p.png"), [{ ...button, y: 572 }]);
    const pr = makePng(join(dir.path, "p-repeat.png"), [{ ...button, y: 572 }]);
    const c = makePng(join(dir.path, "c.png"), [{ ...button, y: 590 }]);
    const label = 'button "Grab Yours Now!"';
    const r = await visualRegressionKeyframes(
      makeContext({
        outDir: dir.path,
        ...pages(p, c),
        visualProbes: new Map([
          [
            p,
            probe(p, {
              repeat: pr,
              boxTree: tree([
                node("main>button", { x: 100, y: 572, width: 200, height: 40 }, label),
              ]),
            }),
          ],
          [
            c,
            probe(c, {
              boxTree: tree([
                node("main>button", { x: 100, y: 590, width: 200, height: 40 }, label),
              ]),
            }),
          ],
        ]),
      }),
    );
    // Two regions in the diff (where prod has it, where cand put it), one claim.
    expect(r.issues).toHaveLength(1);
    const offsets = r.issues.filter((i) => i.summary.startsWith("[offset]"));
    expect(offsets).toHaveLength(1);
    expect(offsets[0]?.summary).toContain(label);
    expect(offsets[0]?.summary).toContain("18px further down");
    expect(offsets[0]?.summary).toContain("rect.offsetY: 572px → 590px");
    const vd = r.data?.visualDiff as { results: { verdict: string; findings: unknown[] }[] };
    expect(vd.results[0]?.verdict).toBe("diffs");
    expect(r.status).not.toBe("pass");
  });

  it("nothing captured → inconclusive, never a pass", async () => {
    const p = makePng(join(dir.path, "p.png"));
    const c = makePng(join(dir.path, "c.png"));
    // The pass ran (the map exists) but probed nothing.
    const r = await visualRegressionKeyframes(
      makeContext({ outDir: dir.path, ...pages(p, c), visualProbes: new Map() }),
    );
    const vd = r.data?.visualDiff as { pagesChecked: number; parityOk: boolean };
    expect(vd.pagesChecked).toBe(0);
    expect(vd.parityOk).toBe(false);
    expect(r.status).not.toBe("pass");
    expect(r.issues.map((i) => i.id)).toEqual(["visual:nothing-compared"]);
    expect(r.issues[0]?.inconclusive).toBe(true);
  });

  it("the visual pass not running at all is `skipped`, not `pass`", async () => {
    const r = await visualRegressionKeyframes(makeContext({ outDir: dir.path }));
    expect(r.status).toBe("skipped");
  });

  it("one side unprobed → that page is inconclusive (failed), not identical", async () => {
    const p = makePng(join(dir.path, "p.png"));
    const pr = makePng(join(dir.path, "p-repeat.png"));
    const c = makePng(join(dir.path, "c.png"));
    const r = await visualRegressionKeyframes(
      makeContext({
        outDir: dir.path,
        ...pages(p, c),
        visualProbes: new Map([[p, probe(p, { repeat: pr })]]),
      }),
    );
    const vd = r.data?.visualDiff as { results: { verdict: string; reason?: string }[] };
    expect(vd.results).toHaveLength(1);
    expect(vd.results[0]?.verdict).toBe("failed");
    expect(vd.results[0]?.reason).toMatch(/cand was not captured/);
    expect(r.issues.every((i) => i.inconclusive)).toBe(true);
  });

  it("false positive: a carousel prod cannot hold still is masked, not filed against cand", async () => {
    // Render-strategy noise: the slide advanced between prod's two frames, and
    // cand happens to show yet another frame. Prod nominated those pixels by
    // failing to reproduce them, so they are out of the comparison.
    const slide = (rgb: [number, number, number]): Patch => ({ x: 0, y: 0, w: 400, h: 100, rgb });
    const p = makePng(join(dir.path, "p.png"), [slide([200, 0, 0])]);
    const pr = makePng(join(dir.path, "p-repeat.png"), [slide([0, 200, 0])]);
    const c = makePng(join(dir.path, "c.png"), [slide([0, 0, 200])]);
    const r = await visualRegressionKeyframes(
      makeContext({
        outDir: dir.path,
        ...pages(p, c),
        visualProbes: new Map([
          [p, probe(p, { repeat: pr })],
          [c, probe(c)],
        ]),
      }),
    );
    const vd = r.data?.visualDiff as { pagesChecked: number; results: { verdict: string }[] };
    expect(vd.pagesChecked).toBe(1);
    expect(vd.results[0]?.verdict).toBe("pass");
    expect(r.issues).toEqual([]);
  });

  it("false positive: a carousel track resting a few px apart is one low issue, not N high defects", async () => {
    // Live run, site vs an identical copy of itself: every slide of one shelf
    // came back rect.offsetX -7.5px. Prod held still between its own frames, so
    // the mask cannot help — the rule is the uniform shift across list items.
    const slides = [0, 1, 2].map((i) => ({ x: 20 + i * 120, y: 300, w: 80, h: 400 }));
    const rgb: [number, number, number] = [30, 30, 30];
    const p = makePng(
      join(dir.path, "p.png"),
      slides.map((sl) => ({ ...sl, rgb })),
    );
    const pr = makePng(
      join(dir.path, "p-repeat.png"),
      slides.map((sl) => ({ ...sl, rgb })),
    );
    const c = makePng(
      join(dir.path, "c.png"),
      slides.map((sl) => ({ ...sl, x: sl.x - 8, rgb })),
    );
    const nodes = (dx: number) =>
      tree(
        slides.map((sl, i) =>
          node(`body>section[0]>ul[0]>li[${i}]`, {
            x: sl.x + dx,
            y: sl.y,
            width: sl.w,
            height: sl.h,
          }),
        ),
      );
    const r = await visualRegressionKeyframes(
      makeContext({
        outDir: dir.path,
        ...pages(p, c),
        visualProbes: new Map([
          [p, probe(p, { repeat: pr, boxTree: nodes(0) })],
          [c, probe(c, { boxTree: nodes(-8) })],
        ]),
      }),
    );
    // One track, one issue — however many slides show the shift.
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]?.severity).toBe("low");
    expect(r.issues[0]?.summary).toContain("[offset]");
    expect(r.issues[0]?.summary).toMatch(/\+\d more item\(s\) of the same list/);
    expect(r.issues[0]?.summary).toContain("carousel/slider track");
  });

  it("a single list item moved alone keeps its severity — the carousel rule needs a uniform shift", async () => {
    const item = { x: 20, y: 300, w: 80, h: 400, rgb: [30, 30, 30] as [number, number, number] };
    const p = makePng(join(dir.path, "p.png"), [item]);
    const pr = makePng(join(dir.path, "p-repeat.png"), [item]);
    const c = makePng(join(dir.path, "c.png"), [{ ...item, x: 12 }]);
    const at = (x: number) =>
      tree([node("body>section[0]>ul[0]>li[0]", { x, y: 300, width: 80, height: 400 })]);
    const r = await visualRegressionKeyframes(
      makeContext({
        outDir: dir.path,
        ...pages(p, c),
        visualProbes: new Map([
          [p, probe(p, { repeat: pr, boxTree: at(20) })],
          [c, probe(c, { boxTree: at(12) })],
        ]),
      }),
    );
    const offsets = r.issues.filter((i) => i.summary.startsWith("[offset]"));
    expect(offsets).toHaveLength(1);
    expect(offsets[0]?.severity).toBe("medium");
    expect(offsets[0]?.summary).not.toContain("carousel");
  });

  /** Run one page pair through the check: prod's repeat equals prod (no motion). */
  async function judge(
    prodPatches: Patch[],
    candPatches: Patch[],
    over: {
      prodTree?: BoxTreeResult;
      candTree?: BoxTreeResult;
      side?: { prod?: Partial<HeatmapSide>; cand?: Partial<HeatmapSide> };
    } = {},
  ) {
    const p = makePng(join(dir.path, "p.png"), prodPatches);
    const pr = makePng(join(dir.path, "p-repeat.png"), prodPatches);
    const c = makePng(join(dir.path, "c.png"), candPatches);
    const r = await visualRegressionKeyframes(
      makeContext({
        outDir: dir.path,
        ...pages(p, c),
        visualProbes: new Map([
          [p, probe(p, { repeat: pr, boxTree: over.prodTree, side: over.side?.prod })],
          [c, probe(c, { boxTree: over.candTree, side: over.side?.cand })],
        ]),
      }),
    );
    const vd = r.data?.visualDiff as {
      pagesChecked: number;
      results: { verdict: string; reason?: string; diffPixels?: number }[];
    };
    expect(vd.pagesChecked).toBe(1);
    return { r, page: vd.results[0] };
  }

  it("false positive: a footer link 0.02px apart is rasterisation, not a finding — the page passes", async () => {
    // Live: `footer>…>a[0] sits 0.02px further left (920.02px → 920px)`, three
    // per page on a site compared against itself. The edge column re-anti-aliases.
    const link = { x: 100, y: 500, w: 60, h: 22 };
    const at = (x: number) =>
      tree([node("body>footer[0]>a[0]", { x, y: link.y, width: link.w, height: link.h })]);
    const { r, page } = await judge(
      [{ ...link, rgb: [0, 0, 0] }],
      // First patch wins in `makePng`, so the re-rasterised edge goes first. A
      // shade brighter than both neighbours: pixelmatch already ignores a pixel
      // it can read as plain anti-aliasing, and this has to be one it does not.
      [
        { x: 100, y: 500, w: 2, h: 22, rgb: [255, 255, 255] },
        { ...link, rgb: [0, 0, 0] },
      ],
      { prodTree: at(100.02), candTree: at(100) },
    );
    expect(page?.diffPixels).toBeGreaterThan(0); // something was compared and differed
    expect(page?.verdict).toBe("pass");
    expect(page?.reason).toMatch(/imperceptible/);
    expect(r.issues).toEqual([]);
  });

  it("noise in the five named regions does not pass a page whose sixth region is real", async () => {
    // The engine names the five largest regions. Passing on those alone would
    // be a pass resting on the regions we happened to look at.
    const boxes = [0, 1, 2, 3, 4].map((i) => ({ x: 20 + i * 70, y: 100, w: 30, h: 30 }));
    // 7×7: real, but smaller than each 2×30 edge — so it ranks sixth.
    const real = { x: 20, y: 600, w: 7, h: 7 };
    const tr = (dx: number, bg: string): BoxTreeResult =>
      tree([
        ...boxes.map((b, i) =>
          node(`body>div[${i}]`, { x: b.x + dx, y: b.y, width: b.w, height: b.h }),
        ),
        {
          ...node("body>span[0]", { x: real.x, y: real.y, width: real.w, height: real.h }),
          styles: { color: bg },
        },
      ]);
    const { r, page } = await judge(
      [
        ...boxes.map((b) => ({ ...b, rgb: [0, 0, 0] as [number, number, number] })),
        { ...real, rgb: [0, 0, 255] },
      ],
      [
        ...boxes.map((b) => ({ ...b, w: 2, rgb: [255, 255, 255] as [number, number, number] })),
        ...boxes.map((b) => ({ ...b, rgb: [0, 0, 0] as [number, number, number] })),
        { ...real, rgb: [255, 0, 0] },
      ],
      { prodTree: tr(0.02, "rgb(0, 0, 255)"), candTree: tr(0, "rgb(255, 0, 0)") },
    );
    expect(r.issues).toEqual([]); // the five named regions are all sub-pixel noise…
    expect(page?.verdict).toBe("diffs"); // …and the page still does not pass
  });

  it("a 12px button shift is still a finding — the sub-pixel floor is not a tolerance", async () => {
    const button = { x: 100, w: 200, h: 40, rgb: [20, 20, 200] as [number, number, number] };
    const at = (x: number) =>
      tree([node("main>button", { x, y: 300, width: 200, height: 40 }, "button")]);
    const { r, page } = await judge([{ ...button, y: 300 }], [{ ...button, x: 112, y: 300 }], {
      prodTree: at(100),
      candTree: at(112),
    });
    expect(page?.verdict).toBe("diffs");
    const offsets = r.issues.filter((i) => i.summary.startsWith("[offset]"));
    expect(offsets).toHaveLength(1);
    expect(offsets[0]?.summary).toContain("12px further right");
  });

  it("false positive: a 2×1 speck on an image from another host is not filed", async () => {
    const hosts = { prod: { imageHosts: ["a.cdn"] }, cand: { imageHosts: ["b.cdn"] } };
    const img = tree([node("body>ul[0]>li[0]>img", { x: 200, y: 400, width: 100, height: 100 })]);
    const { r, page } = await judge(
      [{ x: 200, y: 400, w: 100, h: 100, rgb: [90, 90, 90] }],
      [
        { x: 209, y: 433, w: 2, h: 1, rgb: [95, 95, 95] },
        { x: 200, y: 400, w: 100, h: 100, rgb: [90, 90, 90] },
      ],
      { prodTree: img, candTree: img, side: hosts },
    );
    expect(page?.verdict).toBe("pass");
    expect(r.issues).toEqual([]);
  });

  it("a large image missing in cand is still reported, even beside a dropped speck", async () => {
    const hosts = { prod: { imageHosts: ["a.cdn"] }, cand: { imageHosts: ["b.cdn"] } };
    const img = tree([
      node("body>ul[0]>li[0]>img", { x: 200, y: 400, width: 100, height: 100 }),
      node("body>ul[0]>li[1]>img", { x: 50, y: 600, width: 200, height: 150 }),
    ]);
    const { r, page } = await judge(
      [
        { x: 200, y: 400, w: 100, h: 100, rgb: [90, 90, 90] },
        { x: 50, y: 600, w: 200, h: 150, rgb: [10, 120, 30] },
      ],
      [
        { x: 209, y: 433, w: 2, h: 1, rgb: [95, 95, 95] },
        { x: 200, y: 400, w: 100, h: 100, rgb: [90, 90, 90] },
      ],
      { prodTree: img, candTree: img, side: hosts },
    );
    expect(page?.verdict).toBe("diffs");
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]?.summary).toContain("li[1]");
  });

  it("false positive: body white → transparent is not blamed for a region it cannot paint", async () => {
    // Live: `[color] body … background-color: rgb(255, 255, 255) → rgba(0, 0, 0, 0)`,
    // high, over a carousel whose slides were the real difference. Both sides
    // render white; with nothing else under the region it is unattributed.
    const body = (bg: string): BoxTreeResult =>
      tree([
        {
          ...node("body", { x: 0, y: 0, width: W, height: H }),
          styles: { "background-color": bg },
        },
      ]);
    const { r } = await judge(
      [{ x: 0, y: 400, w: 400, h: 200, rgb: [200, 200, 200] }],
      [{ x: 0, y: 400, w: 400, h: 200, rgb: [180, 180, 180] }],
      { prodTree: body("rgb(255, 255, 255)"), candTree: body("rgba(0, 0, 0, 0)") },
    );
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]?.summary).toMatch(/^\[unattributed\]/);
    expect(r.issues[0]?.summary).not.toContain("background-color");
    expect(r.issues[0]?.severity).toBe("high"); // 80,000 px: the region is still real
  });

  it("a small offset is still found on a page with hundreds of heavier deltas elsewhere", async () => {
    // Live: the box-tree diff's default cap kept the 200 heaviest deltas, a 4px
    // carousel offset weighs 4, every value change on the page weighs 8 — so
    // the offset was cut and the region blamed on whatever survived.
    const elsewhere = Array.from({ length: 300 }, (_, i) => ({
      ...node(`body>aside[0]>p[${i}]`, { x: 0, y: 900, width: 10, height: 10 }),
      styles: { "list-style-type": "disc" },
    }));
    const t = (x: number, style: string): BoxTreeResult =>
      tree([
        node("body", { x: 0, y: 0, width: W, height: H }),
        node("body>ul[0]>li[0]", { x, y: 300, width: 80, height: 200 }),
        ...elsewhere.map((n) => ({ ...n, styles: { "list-style-type": style } })),
      ]);
    const item = { x: 20, y: 300, w: 80, h: 200, rgb: [30, 30, 30] as [number, number, number] };
    const { r } = await judge([item], [{ ...item, x: 24 }], {
      prodTree: t(20, "disc"),
      candTree: t(24, "circle"),
    });
    expect(r.issues.length).toBeGreaterThan(0);
    expect(r.issues.every((i) => i.summary.startsWith("[offset]"))).toBe(true);
    expect(r.issues[0]?.summary).toContain("li[0]");
  });

  it("a real colour change on a visible element is still a colour finding", async () => {
    const btn = (bg: string): BoxTreeResult =>
      tree([
        node("body", { x: 0, y: 0, width: W, height: H }),
        {
          ...node("body>button[0]", { x: 100, y: 300, width: 200, height: 40 }),
          styles: { "background-color": bg },
        },
      ]);
    const { r } = await judge(
      [{ x: 100, y: 300, w: 200, h: 40, rgb: [0, 0, 255] }],
      [{ x: 100, y: 300, w: 200, h: 40, rgb: [255, 0, 0] }],
      { prodTree: btn("rgb(0, 0, 255)"), candTree: btn("rgb(255, 0, 0)") },
    );
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]?.summary).toMatch(/^\[color\]/);
    expect(r.issues[0]?.summary).toContain("button[0]");
    expect(r.issues[0]?.severity).toBe("medium");
  });

  it("false positive: a webfont still loading is inconclusive, not a typography defect", async () => {
    const p = makePng(join(dir.path, "p.png"));
    const pr = makePng(join(dir.path, "p-repeat.png"));
    const c = makePng(join(dir.path, "c.png"), [{ x: 0, y: 0, w: 50, h: 10, rgb: [0, 0, 0] }]);
    const r = await visualRegressionKeyframes(
      makeContext({
        outDir: dir.path,
        ...pages(p, c),
        visualProbes: new Map([
          [p, probe(p, { repeat: pr })],
          [c, probe(c, { side: { fontsStatus: "loading" } })],
        ]),
      }),
    );
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]?.inconclusive).toBe(true);
    expect(r.issues[0]?.severity).toBe("low");
  });

  it("still flags sections missing from cand's DOM as high", async () => {
    const p = makePng(join(dir.path, "p.png"));
    const pr = makePng(join(dir.path, "p-repeat.png"));
    const c = makePng(join(dir.path, "c.png"));
    const r = await visualRegressionKeyframes(
      makeContext({
        outDir: dir.path,
        ...pages(p, c, {
          prod: `<html><body><div data-section="HeroBanner"></div><div data-section="Shelf"></div></body></html>`,
          cand: `<html><body><div data-section="HeroBanner"></div></body></html>`,
        }),
        visualProbes: new Map([
          [p, probe(p, { repeat: pr })],
          [c, probe(c)],
        ]),
      }),
    );
    const sectionIssue = r.issues.find((i) => i.id.startsWith("visual:sections:"));
    expect(sectionIssue?.severity).toBe("high");
    expect(sectionIssue?.summary).toMatch(/Shelf/);
  });
});

describe("isImperceptible", () => {
  const f = (type: "offset" | "size" | "typography", prop: string, deltaPx: number, px = 40) => ({
    type,
    hotspot: { x: 0, y: 0, width: 10, height: 10, pixelCount: px },
    nodes: [],
    summary: "",
    truncated: false,
    because: { key: "a", label: null, prop, prod: "", cand: "", deltaPx, weight: 1 },
  });
  it.each([
    ["sub-pixel offset", f("offset", "rect.offsetX", -0.02), true],
    ["sub-pixel width (219.98 → 220px, live footer)", f("size", "rect.width", 0.02), true],
    ["speck under 9px", f("offset", "rect.offsetX", -12, 2), true],
    ["12px offset", f("offset", "rect.offsetX", 12), false],
    ["1px width", f("size", "rect.width", 1), false],
    ["0.5px font-size — re-flows text, real", f("typography", "font-size", 0.5), false],
  ] as const)("%s → %s", (_, finding, expected) => {
    expect(isImperceptible(finding)).toBe(expected);
  });
});

describe("findingSeverity", () => {
  const at = (pixelCount: number) => ({ x: 0, y: 0, width: 1, height: 1, pixelCount });
  it.each([
    ["horizontal-overflow", 0, "high"],
    ["image-source", 1_000_000, "low"],
    ["offset", 60_000, "high"],
    ["offset", 3_000, "medium"],
    ["color", 100, "low"],
  ] as const)("%s with %d px → %s", (type, px, sev) => {
    expect(findingSeverity({ type, hotspot: at(px) })).toBe(sev);
  });
});

describe("page height differs (same width)", () => {
  let dir: { path: string; cleanup: () => void };
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => dir.cleanup());

  /** prod is 1000 px tall; cand is `candW`×`candH`. Returns the check result. */
  async function run(
    candH: number,
    candW = W,
    boxTrees = false,
    scroll?: Parameters<typeof pages>[3],
  ) {
    const p = makePng(join(dir.path, "p.png"));
    const pr = makePng(join(dir.path, "p-repeat.png"));
    const c = makePng(join(dir.path, "c.png"), [], candW, candH);
    const sec = (h: number) =>
      tree([node("main>div[0]", { x: 0, y: 100, width: 400, height: h }, "sections/Shelf.tsx")]);
    const html = '<div data-section="sections/Shelf.tsx"></div>';
    return visualRegressionKeyframes(
      makeContext({
        outDir: dir.path,
        ...pages(p, c, { prod: html, cand: html }, scroll),
        visualProbes: new Map([
          [p, probe(p, { repeat: pr, boxTree: boxTrees ? sec(600) : undefined })],
          [c, probe(c, { boxTree: boxTrees ? sec(100) : undefined })],
        ]),
      }),
    );
  }
  const page = (r: Awaited<ReturnType<typeof run>>) =>
    (r.data?.visualDiff as { parityOk: boolean; results: Record<string, unknown>[] }).results[0];

  it("is a real finding scaled to the size, not an inconclusive one — pixel diff still skipped", async () => {
    const r = await run(450);
    const f = r.issues.find((i) => i.id.startsWith("visual:height:"));
    expect(f?.inconclusive).toBeUndefined();
    expect(f?.severity).toBe("high");
    expect(f?.summary).toBe("page height differs: prod 1000 px, cand 450 px (Δ -550 px, -55.0%)");
    expect(f?.suggestedFix).toMatch(/parity section --box-tree/);
    expect(r.issues.some((i) => i.id.startsWith("visual:inconclusive:"))).toBe(false);
    // Unchanged contract: not compared, reason kept, parityOk false.
    expect(page(r)).toMatchObject({ verdict: "failed", notComparedKind: "height-differs" });
    expect(String(page(r)?.reason)).toMatch(/different dimensions/);
    expect((r.data?.visualDiff as { parityOk: boolean }).parityOk).toBe(false);
    expect(r.status).toBe("fail");
  });

  it("counts: a height-differs page was measured and found different — compared, not passed, not inconclusive", async () => {
    const r = await run(450);
    expect([r.unit, r.compared, r.passed, r.inconclusive]).toEqual(["page-pair", 1, 0, 0]);
    // The promotion keys on the real issue's `page` (the pair key), not on a hand-built one.
    expect(r.issues.find((i) => i.id.startsWith("visual:height:"))?.page).toBe(
      (r.data?.visualDiff as { results: { pageKey: string }[] }).results[0]?.pageKey,
    );
  });

  it("counts: a width mismatch or an uncaptured side stays inconclusive, never compared", async () => {
    const w = await run(1000, 380);
    expect([w.compared, w.passed, w.inconclusive]).toEqual([0, 0, 1]);
    const p = makePng(join(dir.path, "p.png"));
    const pr = makePng(join(dir.path, "p-repeat.png"));
    const c = makePng(join(dir.path, "c.png"));
    const u = await visualRegressionKeyframes(
      makeContext({
        outDir: dir.path,
        ...pages(p, c),
        visualProbes: new Map([[p, probe(p, { repeat: pr })]]),
      }),
    );
    expect([u.compared, u.passed, u.inconclusive]).toEqual([0, 0, 1]);
  });

  it("counts agree with the not-compared split: a live finding on a not-captured page does not make it compared", async () => {
    const p = makePng(join(dir.path, "p.png"));
    const pr = makePng(join(dir.path, "p-repeat.png"));
    const c = makePng(join(dir.path, "c.png"));
    const html = '<div data-section="sections/Shelf.tsx"></div>';
    // cand never probed (not captured) AND its DOM lacks prod's section: a live `visual:sections`.
    const r = await visualRegressionKeyframes(
      makeContext({
        outDir: dir.path,
        ...pages(p, c, { prod: html, cand: "<div></div>" }),
        visualProbes: new Map([[p, probe(p, { repeat: pr })]]),
      }),
    );
    expect(r.issues.some((i) => i.id.startsWith("visual:sections:") && !i.inconclusive)).toBe(true);
    const vd = r.data?.visualDiff as { results: VisualDiffPage[]; pagesFailed: number };
    const split = notComparedSplit(vd);
    expect(split).toEqual({ heightDiffers: 0, notCaptured: 1, other: 0 });
    expect([r.compared, r.passed, r.inconclusive]).toEqual([0, 0, 1]);
    // And for the height case: inconclusive == notCaptured + other, compared >= heightDiffers.
    const h = await run(450);
    const hs = notComparedSplit(h.data?.visualDiff as { results: VisualDiffPage[] });
    expect(h.inconclusive).toBe(hs.notCaptured + hs.other);
    expect(h.compared).toBe(hs.heightDiffers);
  });

  it("a 2 px difference is low", async () => {
    const r = await run(998);
    expect(r.issues.find((i) => i.id.startsWith("visual:height:"))?.severity).toBe("low");
  });

  it("names the section whose height differs when both box trees are in hand", async () => {
    const r = await run(450, W, true);
    expect(r.issues.find((i) => i.id.startsWith("visual:height:"))?.details).toContain(
      "sections/Shelf.tsx 600 → 100 px",
    );
  });

  it("false positive: a width mismatch stays inconclusive, never a height finding", async () => {
    const r = await run(1000, 380);
    expect(r.issues.some((i) => i.id.startsWith("visual:height:"))).toBe(false);
    expect(r.issues.every((i) => i.inconclusive)).toBe(true);
    expect(page(r)).toMatchObject({ verdict: "failed", notComparedKind: "other" });
  });

  const grew = (stoppedBy: "end" | "cap" | "budget") => ({
    grew: true,
    initialHeight: 900,
    finalHeight: 9000,
    steps: 20,
    growthEvents: 3,
    stoppedBy,
  });

  it.each([
    ["both stopped at the cap", grew("cap"), grew("cap")],
    ["stopped differently", grew("cap"), grew("end")],
    ["only cand appends on scroll", undefined, grew("budget")],
  ])("a page that appends on scroll never gets a height finding (%s)", async (_n, prod, cand) => {
    const r = await run(450, W, true, { prod, cand });
    expect(r.issues.some((i) => i.id.startsWith("visual:height:"))).toBe(false);
    const inc = r.issues.find((i) => i.id.startsWith("visual:inconclusive:"));
    expect(inc?.inconclusive).toBe(true);
    expect(inc?.severity).toBe("low");
    expect(inc?.summary).toMatch(/appends content as it is scrolled/);
    expect(r.status).not.toBe("fail");
    expect(page(r)).toMatchObject({ verdict: "failed", notComparedKind: "other" });
    // Not judged: the empty verdict is not a pass and not a "compared".
    expect([r.compared, r.passed, r.inconclusive]).toEqual([0, 0, 1]);
    expect((r.data?.visualDiff as { parityOk: boolean }).parityOk).toBe(false);
  });

  it("false positive: a recorded scroll that did not grow keeps the height finding", async () => {
    const calm = { ...grew("end"), grew: false, growthEvents: 1 };
    const r = await run(450, W, false, { prod: calm, cand: calm });
    expect(r.issues.find((i) => i.id.startsWith("visual:height:"))?.severity).toBe("high");
  });

  it("an unbounded pair with EQUAL heights is still pixel-compared", async () => {
    const r = await run(H, W, false, { prod: grew("cap"), cand: grew("cap") });
    expect(r.issues).toEqual([]);
    expect(page(r)).toMatchObject({ verdict: "pass" });
  });

  it("false positive: equal sizes still go to the pixel comparison", async () => {
    const r = await run(H);
    expect(r.issues).toEqual([]);
    expect(page(r)).toMatchObject({ verdict: "pass" });
    expect(page(r)?.notComparedKind).toBeUndefined();
  });

  it("a side the visual pass never captured is `not-captured`, not a height finding", async () => {
    const p = makePng(join(dir.path, "p.png"));
    const pr = makePng(join(dir.path, "p-repeat.png"));
    const c = makePng(join(dir.path, "c.png"));
    const r = await visualRegressionKeyframes(
      makeContext({
        outDir: dir.path,
        ...pages(p, c),
        visualProbes: new Map([[p, probe(p, { repeat: pr })]]),
      }),
    );
    expect(page(r)).toMatchObject({ verdict: "failed", notComparedKind: "not-captured" });
  });

  it.each([
    [2171, 2169, "low"],
    [1000, 985, "low"],
    [1000, 960, "medium"],
    [1000, 940, "medium"],
    [6105, 2793, "high"],
    [100, 60, "high"],
    [600, 560, "medium"],
  ] as const)("heightDiffSeverity prod %d cand %d → %s", (a, b, sev) => {
    expect(heightDiffSeverity(a, b)).toBe(sev);
  });
});

describe("different catalogs on a listing (#482)", () => {
  let dir: { path: string; cleanup: () => void };
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => dir.cleanup());

  const plp = (slugs: string[]) =>
    `<html><body><main><div class="grid">${slugs
      .map(
        (s) =>
          `<div class="card"><a href="/${s}/p"><img src="/${s}.jpg"></a><a href="/${s}/p">${s} R$ 10</a></div>`,
      )
      .join("")}</div></main></body></html>`;
  const prodSlugs = ["a1", "a2", "a3", "a4", "a5", "a6"];

  /** A shifted button: the page genuinely differs in pixels, so `differs` is what the engine says. */
  async function runPlp(path: string, prodHtml: string, candHtml: string) {
    const button = { x: 100, w: 200, h: 40, rgb: [20, 20, 200] as [number, number, number] };
    const p = makePng(join(dir.path, "p.png"), [{ ...button, y: 572 }]);
    const pr = makePng(join(dir.path, "p-repeat.png"), [{ ...button, y: 572 }]);
    const c = makePng(join(dir.path, "c.png"), [{ ...button, y: 590 }]);
    const mk = (side: "prod" | "cand", shot: string, html: string) =>
      makePageCapture({ url: `https://x.com${path}`, side, screenshotPath: shot, html });
    return visualRegressionKeyframes(
      makeContext({
        outDir: dir.path,
        prodPages: [mk("prod", p, prodHtml)],
        candPages: [mk("cand", c, candHtml)],
        visualProbes: new Map([
          [p, probe(p, { repeat: pr })],
          [c, probe(c)],
        ]),
      }),
    );
  }

  it("a listing of different products is inconclusive, not filed as layout defects", async () => {
    const r = await runPlp("/c/shirts", plp(prodSlugs), plp(["b1", "b2", "b3", "b4", "b5", "b6"]));
    const vd = r.data?.visualDiff as { results: { verdict: string; reason?: string }[] };
    expect(vd.results).toHaveLength(1); // floor: the pair was judged
    expect(vd.results[0]?.verdict).toBe("failed"); // could not tell — never "pass"
    expect(vd.results[0]?.reason).toMatch(/parity inventory/);
    expect(r.issues.some((i) => i.id.startsWith("visual:heatmap:"))).toBe(false);
    const note = r.issues.find((i) => i.id.startsWith("visual:catalog-differs:"));
    expect(note).toMatchObject({ severity: "low", inconclusive: true });
    expect(r.issues.some((i) => !i.inconclusive)).toBe(false);
    expect(r.status).not.toBe("pass");
  });

  it("FALSE POSITIVE guard: the same catalog still gets its layout finding", async () => {
    const r = await runPlp("/c/shirts", plp(prodSlugs), plp(prodSlugs));
    expect(r.issues.some((i) => i.id.startsWith("visual:heatmap:") && !i.inconclusive)).toBe(true);
    expect(r.issues.some((i) => i.id.startsWith("visual:catalog-differs:"))).toBe(false);
  });

  it("a mostly shared catalog (a few sold-out products) is still compared", async () => {
    const r = await runPlp("/c/shirts", plp(prodSlugs), plp(["a1", "a2", "a3", "a4", "a5", "z9"]));
    expect(r.issues.some((i) => i.id.startsWith("visual:catalog-differs:"))).toBe(false);
  });

  it("the home is never masked by this rule, even with different shelves", async () => {
    const r = await runPlp("/", plp(prodSlugs), plp(["b1", "b2", "b3", "b4", "b5", "b6"]));
    expect(r.issues.some((i) => i.id.startsWith("visual:catalog-differs:"))).toBe(false);
    expect(r.issues.some((i) => i.id.startsWith("visual:heatmap:"))).toBe(true);
  });

  it("not a grid we can read (under 4 cards a side): no claim, the diff stands", async () => {
    const r = await runPlp("/c/shirts", plp(["a1", "a2"]), plp(["b1", "b2"]));
    expect(r.issues.some((i) => i.id.startsWith("visual:catalog-differs:"))).toBe(false);
  });
});

