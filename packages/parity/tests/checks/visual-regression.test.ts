import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findingSeverity, visualRegressionKeyframes } from "../../src/checks/visual-regression.ts";
import type { CaptureResult, HeatmapSide } from "../../src/commands/heatmap.ts";
import type { BoxNode, BoxTreeResult } from "../../src/engine/box-tree.ts";
import type { PageCapture } from "../../src/types/schema.ts";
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

function makePng(path: string, patches: Patch[] = []): string {
  const png = new PNG({ width: W, height: H });
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = (W * y + x) << 2;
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

function pages(prodShot: string, candShot: string, html?: { prod?: string; cand?: string }) {
  const prod: PageCapture = makePageCapture({
    url: "https://x.com/",
    side: "prod",
    screenshotPath: prodShot,
    html: html?.prod ?? "",
  });
  const cand: PageCapture = makePageCapture({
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
