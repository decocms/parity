import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ALL_VIEWPORTS,
  DEFAULT_VIEWPORTS,
  EXIT_DIFFERS,
  EXIT_IDENTICAL,
  EXIT_INCONCLUSIVE,
  type HeatmapReport,
  type HeatmapSide,
  type HeatmapViewportResult,
  type HorizontalOverflow,
  MIN_COMPARABLE_PIXELS,
  type ViewportSpec,
  aggregateVerdict,
  artifactPaths,
  exitCodeFor,
  imageHostDelta,
  judgeHorizontalOverflow,
  judgePair,
  parseViewports,
  heatmapAnswer,
  reportLines,
  sameAsBase,
  samePicture,
} from "../../src/commands/heatmap.ts";
import { MATCHES_PROD } from "../../src/diff/pr-delta.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/**
 * The gate's rules, pinned without a browser.
 *
 * `judgePair` exists as a seam precisely so these can be asserted: every one of
 * them is a way the command could quietly answer "identical" about a comparison
 * it never made, which is the only failure here that nobody notices.
 */

function makePng(path: string, w: number, h: number, fill: [number, number, number]): void {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (w * y + x) << 2;
      png.data[idx] = fill[0];
      png.data[idx + 1] = fill[1];
      png.data[idx + 2] = fill[2];
      png.data[idx + 3] = 255;
    }
  }
  writeFileSync(path, PNG.sync.write(png));
}

/** Same as `makePng`, then flips exactly one pixel to a different colour. */
function makePngWithOnePixelOff(
  path: string,
  w: number,
  h: number,
  fill: [number, number, number],
): void {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (w * y + x) << 2;
      png.data[idx] = fill[0];
      png.data[idx + 1] = fill[1];
      png.data[idx + 2] = fill[2];
      png.data[idx + 3] = 255;
    }
  }
  png.data[0] = 255 - fill[0];
  png.data[1] = 255 - fill[1];
  png.data[2] = 255 - fill[2];
  writeFileSync(path, PNG.sync.write(png));
}

/** Solid fill with a rectangular patch of the inverse colour. */
function makePngWithPatch(
  path: string,
  w: number,
  h: number,
  fill: [number, number, number],
  patch: { x: number; y: number; w: number; h: number },
): void {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (w * y + x) << 2;
      const inside = x >= patch.x && x < patch.x + patch.w && y >= patch.y && y < patch.y + patch.h;
      png.data[idx] = inside ? 255 - fill[0] : fill[0];
      png.data[idx + 1] = inside ? 255 - fill[1] : fill[1];
      png.data[idx + 2] = inside ? 255 - fill[2] : fill[2];
      png.data[idx + 3] = 255;
    }
  }
  writeFileSync(path, PNG.sync.write(png));
}

const SPEC: ViewportSpec = { label: "desktop", viewport: "desktop", size: null };

function side(over: Partial<HeatmapSide> = {}): HeatmapSide {
  return {
    selector: null,
    matches: null,
    rect: null,
    screenshot: null,
    imageHosts: [],
    devicePixelRatio: 1,
    fontsStatus: "loaded",
    // Measured and fitting. Absent means "the read failed", which judgePair
    // treats as inconclusive — not the neutral default a fixture wants.
    horizontalOverflow: null,
    ...over,
  };
}

function result(over: Partial<HeatmapViewportResult>): HeatmapViewportResult {
  return {
    label: "desktop",
    width: null,
    height: null,
    verdict: "identical",
    prod: side(),
    cand: side(),
    size: { prod: null, cand: null, matched: true },
    diffPixels: 0,
    pctDiff: 0,
    noiseFloorPixels: 0,
    maskedCoverage: 0,
    boundingBox: null,
    hotspots: [],
    findings: [],
    heatmapPath: null,
    ...over,
  };
}

describe("parseViewports", () => {
  it("resolves named presets", () => {
    const specs = parseViewports("mobile,tablet,desktop");
    expect(Array.isArray(specs)).toBe(true);
    expect(specs as ViewportSpec[]).toEqual([
      { label: "mobile", viewport: "mobile", size: null },
      { label: "tablet", viewport: "tablet", size: null },
      { label: "desktop", viewport: "desktop", size: null },
    ]);
  });

  it("resolves WxH literals and picks the UA from the width", () => {
    const specs = parseViewports("360x800,1920x1080") as ViewportSpec[];
    expect(specs).toEqual([
      { label: "360x800", viewport: "mobile", size: { width: 360, height: 800 } },
      { label: "1920x1080", viewport: "desktop", size: { width: 1920, height: 1080 } },
    ]);
  });

  it("errors on a malformed entry instead of skipping it", () => {
    // A dropped entry shrinks the sweep silently, so the run would report a
    // pass over screen sizes nobody looked at.
    expect(parseViewports("mobile,1920X1O80,desktop")).toMatch(/invalid viewport: '1920X1O80'/);
  });

  it("errors on an empty list", () => {
    expect(parseViewports("  ,  ")).toMatch(/is empty/);
  });

  it("`all` expands to the full sweep, mobile through to a very large screen", () => {
    const specs = parseViewports("all") as ViewportSpec[];
    expect(specs.length).toBe(6);
    const widths = specs.map((s) => s.size?.width).filter((w): w is number => w != null);
    expect(Math.max(...widths)).toBeGreaterThanOrEqual(2560);
    expect(specs.some((s) => s.viewport === "mobile")).toBe(true);
  });

  it("the default is small, and still covers both ends", () => {
    // This command runs in a loop — per component, then per PR, then per fix
    // cycle. Six viewports there is hours per round, and the consequence of
    // that is people stop dispatching the gate.
    const specs = parseViewports(DEFAULT_VIEWPORTS) as ViewportSpec[];
    expect(specs.length).toBeGreaterThan(1);
    expect(specs.length).toBeLessThan(4);
    expect(specs.some((s) => s.viewport === "mobile")).toBe(true);
    expect(specs.some((s) => s.viewport === "desktop")).toBe(true);
  });

  it("the default is a strict subset of the full sweep", () => {
    // Or `all` is not a superset of what a bare run checked, and widening the
    // sweep could paradoxically drop a size.
    const all = new Set((parseViewports(ALL_VIEWPORTS) as ViewportSpec[]).map((s) => s.label));
    for (const s of parseViewports(DEFAULT_VIEWPORTS) as ViewportSpec[]) {
      expect(all.has(s.label), s.label).toBe(true);
    }
  });
});

describe("aggregateVerdict", () => {
  it("one differing viewport out of six fails the whole sweep", () => {
    const results = [
      ...Array.from({ length: 5 }, (_, i) => result({ label: `v${i}`, verdict: "identical" })),
      result({ label: "1024x768", verdict: "differs", diffPixels: 400 }),
    ];
    const agg = aggregateVerdict(results);
    expect(agg.verdict).toBe("differs");
    expect(agg.reason).toContain("1024x768");
  });

  it("differs beats inconclusive — a real finding outranks an unread one", () => {
    const agg = aggregateVerdict([
      result({ label: "a", verdict: "inconclusive", reason: "fontes carregando" }),
      result({ label: "b", verdict: "differs", diffPixels: 2 }),
    ]);
    expect(agg.verdict).toBe("differs");
  });

  it("one inconclusive viewport is never a pass", () => {
    const results = [
      ...Array.from({ length: 5 }, (_, i) => result({ label: `v${i}`, verdict: "identical" })),
      result({ label: "mobile", verdict: "inconclusive", reason: "seletor casou 0 elementos" }),
    ];
    const agg = aggregateVerdict(results);
    expect(agg.verdict).toBe("inconclusive");
    expect(agg.reason).toContain("mobile");
  });

  it("an empty sweep is inconclusive, not identical", () => {
    // The floor. A sweep that compared nothing has established nothing, and
    // "identical" here would be a green gate produced by doing no work.
    expect(aggregateVerdict([]).verdict).toBe("inconclusive");
  });

  it("all clean is identical", () => {
    expect(aggregateVerdict([result({}), result({ label: "mobile" })]).verdict).toBe("identical");
  });

  it("names the viewports judged against the base only, and none that match prod", () => {
    const agg = aggregateVerdict([
      result({ label: "desktop", reason: MATCHES_PROD }),
      result({ label: "mobile", reason: "no new finding vs base" }),
    ]);
    expect(agg.verdict).toBe("identical");
    expect(agg.reason).toBe(
      "1/2 viewports judged against the base only, not a match with prod: mobile",
    );
    expect(aggregateVerdict([result({ reason: MATCHES_PROD })]).reason).toBeUndefined();
  });
});

describe("exitCodeFor", () => {
  it("maps each verdict to a distinct code", () => {
    expect(exitCodeFor("identical")).toBe(EXIT_IDENTICAL);
    expect(exitCodeFor("differs")).toBe(EXIT_DIFFERS);
    expect(exitCodeFor("inconclusive")).toBe(EXIT_INCONCLUSIVE);
    expect(new Set([EXIT_IDENTICAL, EXIT_DIFFERS, EXIT_INCONCLUSIVE]).size).toBe(3);
  });
});

describe("judgePair", () => {
  let dir: { path: string; cleanup: () => void };
  let paths: ReturnType<typeof artifactPaths>;
  beforeEach(() => {
    dir = makeTmpDir();
    paths = artifactPaths(dir.path, "t", "desktop");
  });
  afterEach(() => dir.cleanup());

  it("byte-identical screenshots are identical", () => {
    makePng(paths.prod, 40, 40, [120, 120, 120]);
    makePng(paths.prodRepeat, 40, 40, [120, 120, 120]);
    makePng(paths.cand, 40, 40, [120, 120, 120]);
    const r = judgePair({
      spec: SPEC,
      paths,
      prod: side({ screenshot: paths.prod }),
      cand: side({ screenshot: paths.cand }),
      prodRepeatScreenshot: paths.prodRepeat,
    });
    expect(r.verdict).toBe("identical");
    expect(r.diffPixels).toBe(0);
  });

  it("ONE differing pixel fails — zero tolerance is real, not just configured", () => {
    makePng(paths.prod, 40, 40, [120, 120, 120]);
    makePng(paths.prodRepeat, 40, 40, [120, 120, 120]);
    makePngWithOnePixelOff(paths.cand, 40, 40, [120, 120, 120]);
    const r = judgePair({
      spec: SPEC,
      paths,
      prod: side({ screenshot: paths.prod }),
      cand: side({ screenshot: paths.cand }),
      prodRepeatScreenshot: paths.prodRepeat,
    });
    expect(r.verdict).toBe("differs");
    expect(r.diffPixels).toBe(1);
    // The default 50px hotspot floor would have hidden this one; the gate and
    // the hotspot list have to agree or the comment contradicts the verdict.
    expect(r.hotspots.length).toBe(1);
  });

  describe("what floated over production's page in the recording", () => {
    // A 400px-tall component with a notice drawn over its foot, as a recorded cookie notice is.
    const judge = (height: number, patch: { x: number; y: number; w: number; h: number }, cand = false) => {
      for (const p of [paths.prod, paths.prodRepeat]) makePngWithPatch(p, 100, 400, [200, 200, 200], patch);
      if (cand) makePngWithOnePixelOff(paths.cand, 100, 400, [200, 200, 200]);
      else makePng(paths.cand, 100, 400, [200, 200, 200]);
      return judgePair({
        spec: SPEC,
        paths,
        prod: side({ screenshot: paths.prod }),
        cand: side({ screenshot: paths.cand }),
        prodRepeatScreenshot: paths.prodRepeat,
        covered: [{ x: 0, y: 400 - height, width: 100, height, name: 'section "We use cookies"' }],
      });
    };
    it("FALSE POSITIVE: a cookie notice over the component is not the component's difference", () => {
      const r = judge(40, { x: 0, y: 360, w: 100, h: 40 });
      expect([r.verdict, r.diffPixels]).toEqual(["identical", 0]);
      expect(r.reason).toMatch(/13\.0% of it is under .*We use cookies.* not compared/);
    });
    it("a difference beside it still fails", () => {
      const r = judge(40, { x: 0, y: 360, w: 100, h: 40 }, true);
      expect([r.verdict, r.diffPixels]).toEqual(["differs", 1]);
      expect(r.reason).toContain("We use cookies");
    });
    it("a clean rest is not a pass when much of the component was hidden", () => {
      const r = judge(200, { x: 0, y: 200, w: 100, h: 200 });
      expect(r.verdict).toBe("inconclusive");
      expect(r.reason).toMatch(/the rest is identical, but 53\.0%/);
    });
  });

  it("different dimensions are inconclusive, NOT a pass by cropping", () => {
    // The whole reason this file exists: a cand 20px shorter scores zero on the
    // intersection, and zero used to read as parity.
    makePng(paths.prod, 40, 60, [10, 10, 10]);
    makePng(paths.prodRepeat, 40, 60, [10, 10, 10]);
    makePng(paths.cand, 40, 40, [10, 10, 10]);
    const r = judgePair({
      spec: SPEC,
      paths,
      prod: side({ screenshot: paths.prod }),
      cand: side({ screenshot: paths.cand }),
      prodRepeatScreenshot: paths.prodRepeat,
    });
    expect(r.verdict).toBe("inconclusive");
    expect(r.verdict).not.toBe("identical");
    expect(r.reason).toMatch(/different dimensions/);
    expect(r.size.matched).toBe(false);
  });

  it("a missing cand screenshot is inconclusive, never identical", () => {
    makePng(paths.prod, 40, 40, [10, 10, 10]);
    const r = judgePair({
      spec: SPEC,
      paths,
      prod: side({ screenshot: paths.prod }),
      cand: side({ screenshot: null, error: "seletor não casou nenhum elemento" }),
      prodRepeatScreenshot: null,
    });
    expect(r.verdict).toBe("inconclusive");
    expect(r.reason).toContain("cand");
  });

  it("a selector matching two elements is inconclusive", () => {
    // `.first()` would silently pick a different element on each side, and a
    // comparison of the wrong pair looks exactly like one of the right pair.
    makePng(paths.prod, 40, 40, [10, 10, 10]);
    makePng(paths.cand, 40, 40, [10, 10, 10]);
    const r = judgePair({
      spec: SPEC,
      paths,
      prod: side({ screenshot: paths.prod, selector: ".card", matches: 2 }),
      cand: side({ screenshot: paths.cand, selector: ".card", matches: 1 }),
      prodRepeatScreenshot: null,
    });
    expect(r.verdict).toBe("inconclusive");
    expect(r.reason).toMatch(/matched 2 elements/);
  });

  it("a mismatched deviceScaleFactor is inconclusive", () => {
    makePng(paths.prod, 40, 40, [10, 10, 10]);
    makePng(paths.cand, 40, 40, [10, 10, 10]);
    const r = judgePair({
      spec: SPEC,
      paths,
      prod: side({ screenshot: paths.prod, devicePixelRatio: 2 }),
      cand: side({ screenshot: paths.cand, devicePixelRatio: 1 }),
      prodRepeatScreenshot: null,
    });
    expect(r.verdict).toBe("inconclusive");
    expect(r.reason).toMatch(/deviceScaleFactor/);
  });

  it("fonts still loading is inconclusive", () => {
    makePng(paths.prod, 40, 40, [10, 10, 10]);
    makePng(paths.cand, 40, 40, [10, 10, 10]);
    const r = judgePair({
      spec: SPEC,
      paths,
      prod: side({ screenshot: paths.prod }),
      cand: side({ screenshot: paths.cand, fontsStatus: "loading" }),
      prodRepeatScreenshot: null,
    });
    expect(r.verdict).toBe("inconclusive");
    expect(r.reason).toMatch(/fonts were still loading/);
  });

  it("masks the pixels prod could not reproduce, and still fails the rest", () => {
    // The wall version of this rule made a live storefront home page
    // permanently unmeasurable over one animated tipbar, and a gate that can
    // never pass gets switched off. The mask is derived from prod's own failure
    // to reproduce itself — nobody chose those pixels — so it excludes them
    // without becoming the tolerance knob this command refuses to have.
    makePng(paths.prod, 40, 40, [10, 10, 10]);
    makePngWithOnePixelOff(paths.prodRepeat, 40, 40, [10, 10, 10]);
    makePng(paths.cand, 40, 40, [200, 200, 200]);
    const r = judgePair({
      spec: SPEC,
      paths,
      prod: side({ screenshot: paths.prod }),
      cand: side({ screenshot: paths.cand }),
      prodRepeatScreenshot: paths.prodRepeat,
    });
    expect(r.verdict).toBe("differs");
    expect(r.maskedCoverage).toBeGreaterThan(0);
    // the masked region is a fraction of the frame, not the whole verdict
    expect(r.diffPixels).toBeGreaterThan(1000);
  });

  it("masking cannot rescue a candidate — only the noisy pixels are excluded", () => {
    // One noisy pixel in prod must not excuse a defect anywhere else.
    makePng(paths.prod, 40, 40, [10, 10, 10]);
    makePngWithOnePixelOff(paths.prodRepeat, 40, 40, [10, 10, 10]);
    makePngWithPatch(paths.cand, 40, 40, [10, 10, 10], { x: 20, y: 20, w: 4, h: 4 });
    const r = judgePair({
      spec: SPEC,
      paths,
      prod: side({ screenshot: paths.prod }),
      cand: side({ screenshot: paths.cand }),
      prodRepeatScreenshot: paths.prodRepeat,
    });
    expect(r.verdict).toBe("differs");
    expect(r.diffPixels).toBe(16);
  });

  it("reports different dimensions as such, not as a failed self-check", () => {
    // The mask is built from prod's two captures, so applying it to a
    // differently-sized candidate throws — and that throw used to surface as
    // "prod's self-check failed", blaming the reference for the candidate's
    // defect. Different dimensions is its own verdict and the most important
    // one this command gives.
    makePng(paths.prod, 40, 104, [10, 10, 10]);
    makePng(paths.prodRepeat, 40, 104, [10, 10, 10]);
    makePng(paths.cand, 40, 64, [10, 10, 10]);
    const r = judgePair({
      spec: SPEC,
      paths,
      prod: side({ screenshot: paths.prod }),
      cand: side({ screenshot: paths.cand }),
      prodRepeatScreenshot: paths.prodRepeat,
    });
    expect(r.verdict).toBe("inconclusive");
    expect(r.reason).toMatch(/different dimensions/);
    expect(r.reason).not.toMatch(/self-check/);
    expect(r.size).toEqual({ prod: [40, 104], cand: [40, 64], matched: false });
  });

  it("still reports different dimensions when prod is noisy too", () => {
    // Both conditions at once: the size verdict must not be swallowed by the
    // mask path it sits inside.
    makePng(paths.prod, 40, 104, [10, 10, 10]);
    makePngWithPatch(paths.prodRepeat, 40, 104, [10, 10, 10], { x: 0, y: 0, w: 6, h: 6 });
    makePng(paths.cand, 40, 64, [10, 10, 10]);
    const r = judgePair({
      spec: SPEC,
      paths,
      prod: side({ screenshot: paths.prod }),
      cand: side({ screenshot: paths.cand }),
      prodRepeatScreenshot: paths.prodRepeat,
    });
    expect(r.verdict).toBe("inconclusive");
    expect(r.reason).toMatch(/different dimensions/);
  });

  it("too much of the frame in motion is inconclusive, not a masked pass", () => {
    // Masking most of the page and calling the remainder identical is the
    // empty-read failure in a new costume.
    makePng(paths.prod, 40, 40, [10, 10, 10]);
    makePngWithPatch(paths.prodRepeat, 40, 40, [10, 10, 10], { x: 0, y: 0, w: 40, h: 20 });
    makePng(paths.cand, 40, 40, [10, 10, 10]);
    const r = judgePair({
      spec: SPEC,
      paths,
      prod: side({ screenshot: paths.prod }),
      cand: side({ screenshot: paths.cand }),
      prodRepeatScreenshot: paths.prodRepeat,
    });
    expect(r.verdict).toBe("inconclusive");
    expect(r.verdict).not.toBe("identical");
    expect(r.reason).toMatch(/could not reproduce/);
    expect(r.maskedCoverage).toBeGreaterThan(0.2);
  });

  it("a stable prod records a zero noise floor and lets the verdict stand", () => {
    makePng(paths.prod, 40, 40, [10, 10, 10]);
    makePng(paths.prodRepeat, 40, 40, [10, 10, 10]);
    makePng(paths.cand, 40, 40, [10, 10, 10]);
    const r = judgePair({
      spec: SPEC,
      paths,
      prod: side({ screenshot: paths.prod }),
      cand: side({ screenshot: paths.cand }),
      prodRepeatScreenshot: paths.prodRepeat,
    });
    expect(r.noiseFloorPixels).toBe(0);
    expect(r.verdict).toBe("identical");
  });

  it("an unreadable screenshot is inconclusive rather than a crash or a pass", () => {
    writeFileSync(join(dir.path, "broken.png"), "not a png");
    makePng(paths.cand, 40, 40, [10, 10, 10]);
    const r = judgePair({
      spec: SPEC,
      paths,
      prod: side({ screenshot: join(dir.path, "broken.png") }),
      cand: side({ screenshot: paths.cand }),
      prodRepeatScreenshot: join(dir.path, "broken.png"),
    });
    expect(r.verdict).toBe("inconclusive");
  });
});

describe("imageHostDelta", () => {
  it("says WHICH side each divergent host is on", () => {
    // The direction is the actionable half: a host only prod has is content the
    // candidate did not bring across; a host only cand has is usually a
    // placeholder still in place. A flat symmetric difference hides that, and
    // the reader has to go look both up.
    expect(imageHostDelta(["a.cdn", "shared.io"], ["shared.io", "placehold.co"])).toEqual({
      onlyProd: ["a.cdn"],
      onlyCand: ["placehold.co"],
    });
  });

  it("is empty on both sides when the providers match", () => {
    expect(imageHostDelta(["shared.io"], ["shared.io"])).toEqual({ onlyProd: [], onlyCand: [] });
  });
});

describe("the reason points at the cause, not at a symptom", () => {
  let dir: { path: string; cleanup: () => void };
  let paths: ReturnType<typeof artifactPaths>;
  beforeEach(() => {
    dir = makeTmpDir();
    paths = artifactPaths(dir.path, "t", "desktop");
  });
  afterEach(() => dir.cleanup());

  it("blames the selector, not the missing screenshot it caused", () => {
    // A selector matching nothing produces no screenshot, and reporting the
    // screenshot sends the reader hunting a capture bug that is not there.
    makePng(paths.prod, 40, 40, [10, 10, 10]);
    const r = judgePair({
      spec: SPEC,
      paths,
      prod: side({ screenshot: paths.prod, selector: "h1", matches: 1 }),
      cand: side({ screenshot: null, selector: ".nope", matches: 0 }),
      prodRepeatScreenshot: null,
    });
    expect(r.verdict).toBe("inconclusive");
    expect(r.reason).toMatch(/matched 0 elements/);
  });
});

describe("floors on what counts as a verdict", () => {
  let dir: { path: string; cleanup: () => void };
  let paths: ReturnType<typeof artifactPaths>;
  beforeEach(() => {
    dir = makeTmpDir();
    paths = artifactPaths(dir.path, "t", "desktop");
  });
  afterEach(() => dir.cleanup());

  it("a tiny crop is inconclusive, not a pass", () => {
    // A selector landing on a collapsed wrapper — an sr-only label, a
    // zero-height flex child — trivially matches on both sides and used to
    // return 0 and exit 0. A green verdict produced by comparing almost
    // nothing is the failure this command exists to refuse.
    makePng(paths.prod, 4, 4, [10, 10, 10]);
    makePng(paths.prodRepeat, 4, 4, [10, 10, 10]);
    makePng(paths.cand, 4, 4, [10, 10, 10]);
    const r = judgePair({
      spec: SPEC,
      paths,
      prod: side({ screenshot: paths.prod }),
      cand: side({ screenshot: paths.cand }),
      prodRepeatScreenshot: paths.prodRepeat,
    });
    expect(r.verdict).toBe("inconclusive");
    expect(r.verdict).not.toBe("identical");
    expect(r.reason).toMatch(/only 16 pixels were compared/);
  });

  it("the floor is a real threshold, not 0", () => {
    expect(MIN_COMPARABLE_PIXELS).toBeGreaterThan(1);
  });

  it("an ordinary section clears the floor", () => {
    makePng(paths.prod, 40, 40, [10, 10, 10]);
    makePng(paths.prodRepeat, 40, 40, [10, 10, 10]);
    makePng(paths.cand, 40, 40, [10, 10, 10]);
    const r = judgePair({
      spec: SPEC,
      paths,
      prod: side({ screenshot: paths.prod }),
      cand: side({ screenshot: paths.cand }),
      prodRepeatScreenshot: paths.prodRepeat,
    });
    expect(r.verdict).toBe("identical");
  });
});

describe("counts that would argue with their own verdict", () => {
  it("does not print '0 pixels in total' next to `differs`", () => {
    // A count and a verdict that contradict each other in one sentence let the
    // reader believe whichever half suits them.
    const agg = aggregateVerdict([
      result({ label: "desktop", verdict: "differs", diffPixels: null }),
    ]);
    expect(agg.verdict).toBe("differs");
    expect(agg.reason).not.toMatch(/0 pixels/);
  });

  it("does print the count when there is one", () => {
    const agg = aggregateVerdict([
      result({ label: "desktop", verdict: "differs", diffPixels: 1234 }),
    ]);
    expect(agg.reason).toContain("1234 pixels");
  });
});

describe("parseViewports rejects a repeated entry", () => {
  it("because both runs would write to the same artifact paths", () => {
    expect(parseViewports("mobile,desktop,mobile")).toMatch(/appears twice/);
  });

  it("and the shipped defaults contain no repeats", () => {
    for (const list of [DEFAULT_VIEWPORTS, ALL_VIEWPORTS]) {
      expect(Array.isArray(parseViewports(list)), list).toBe(true);
    }
  });
});

describe("horizontal overflow (#464)", () => {
  const over = (px: number, selector = "div.hero"): HorizontalOverflow => ({
    px,
    clientWidth: 1440,
    widest: { selector, overflowPx: px, rect: { x: 0, y: 10, width: 1440 + px, height: 20 } },
  });

  const finding = (
    prod: HorizontalOverflow | null | undefined,
    cand: HorizontalOverflow | null | undefined,
  ) => {
    const j = judgeHorizontalOverflow({ horizontalOverflow: prod }, { horizontalOverflow: cand });
    return j?.verdict === "differs" ? j.finding : null;
  };

  it("cand-only overflow is a finding naming the widest element", () => {
    const f = finding(null, over(160));
    expect(f?.type).toBe("horizontal-overflow");
    expect(f?.summary).toContain("`div.hero`");
    expect(f?.summary).toContain("160px");
    expect(f?.hotspot).toMatchObject({ x: 0, y: 10, width: 1600 });
  });

  it("cand overflowing more than prod is still cand's defect", () => {
    expect(finding(over(10), over(40))?.summary).toContain("prod overflows 10px");
  });

  // The false positives: none of these is something the candidate broke, so
  // the pixels decide.
  it.each([
    ["neither side overflows", null, null],
    ["equal overflow on both sides", over(160), over(160, "div.other")],
    ["prod-only overflow", over(160), null],
    ["cand fits, prod was never measured", undefined, null],
  ] as const)("%s → no judgement, the pixels decide", (_name, prod, cand) => {
    expect(
      judgeHorizontalOverflow({ horizontalOverflow: prod }, { horizontalOverflow: cand }),
    ).toBeNull();
  });

  // The failed reads: neither may fall through to a pixel verdict that can pass.
  it.each([
    ["cand was never measured", null, undefined, /cand horizontal overflow not measured/],
    [
      "cand never measured, prod overflows",
      over(160),
      undefined,
      /cand horizontal overflow not measured/,
    ],
    [
      "cand overflows, prod was never measured",
      undefined,
      over(160),
      /prod horizontal overflow not measured/,
    ],
  ] as const)("%s → inconclusive", (_name, prod, cand, reason) => {
    const j = judgeHorizontalOverflow({ horizontalOverflow: prod }, { horizontalOverflow: cand });
    expect(j?.verdict).toBe("inconclusive");
    expect(j?.verdict === "inconclusive" && j.reason).toMatch(reason);
  });

  describe("in judgePair", () => {
    let dir: { path: string; cleanup: () => void };
    let paths: ReturnType<typeof artifactPaths>;
    beforeEach(() => {
      dir = makeTmpDir();
      paths = artifactPaths(dir.path, "t", "desktop");
      makePng(paths.prod, 40, 40, [120, 120, 120]);
      makePng(paths.prodRepeat, 40, 40, [120, 120, 120]);
      makePng(paths.cand, 40, 40, [120, 120, 120]);
    });
    afterEach(() => dir.cleanup());

    it("cand-only overflow differs with the overflow as its finding, even on equal pixels", () => {
      const r = judgePair({
        spec: SPEC,
        paths,
        prod: side({ screenshot: paths.prod, horizontalOverflow: null }),
        cand: side({ screenshot: paths.cand, horizontalOverflow: over(160) }),
        prodRepeatScreenshot: paths.prodRepeat,
      });
      expect(r.verdict).toBe("differs");
      expect(r.findings.map((f) => f.type)).toEqual(["horizontal-overflow"]);
    });

    it("equal overflow on both sides leaves the verdict to the pixels", () => {
      const r = judgePair({
        spec: SPEC,
        paths,
        prod: side({ screenshot: paths.prod, horizontalOverflow: over(160) }),
        cand: side({ screenshot: paths.cand, horizontalOverflow: over(160) }),
        prodRepeatScreenshot: paths.prodRepeat,
      });
      expect(r.verdict).toBe("identical");
      expect(r.diffPixels).toBe(0);
    });

    // A failed read must not render as a pass: content sticking out past the
    // right edge is exactly what a full-page screenshot can leave out of frame.
    it("an unmeasured cand is inconclusive, never identical", () => {
      const r = judgePair({
        spec: SPEC,
        paths,
        prod: side({ screenshot: paths.prod, horizontalOverflow: null }),
        cand: side({ screenshot: paths.cand, horizontalOverflow: undefined }),
        prodRepeatScreenshot: paths.prodRepeat,
      });
      expect(r.verdict).toBe("inconclusive");
      expect(r.reason).toMatch(/cand horizontal overflow not measured/);
    });

    it("cand overflowing against an unmeasured prod is inconclusive", () => {
      const r = judgePair({
        spec: SPEC,
        paths,
        prod: side({ screenshot: paths.prod, horizontalOverflow: undefined }),
        cand: side({ screenshot: paths.cand, horizontalOverflow: over(160) }),
        prodRepeatScreenshot: paths.prodRepeat,
      });
      expect(r.verdict).toBe("inconclusive");
      expect(r.reason).toMatch(/prod horizontal overflow not measured/);
    });

    it("a cand that fits makes an unmeasured prod harmless — the pixels decide", () => {
      const r = judgePair({
        spec: SPEC,
        paths,
        prod: side({ screenshot: paths.prod, horizontalOverflow: undefined }),
        cand: side({ screenshot: paths.cand, horizontalOverflow: null }),
        prodRepeatScreenshot: paths.prodRepeat,
      });
      expect(r.verdict).toBe("identical");
    });
  });
});

describe("samePicture: a page that was already another size than prod", () => {
  let t: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    t = makeTmpDir();
  });
  afterEach(() => t.cleanup());
  const side = (screenshot: string, over: Partial<HeatmapViewportResult> = {}) =>
    ({
      ...{ verdict: "inconclusive", cand: { screenshot } },
      size: { prod: [200, 100], cand: [200, 150], matched: false },
      ...over,
    }) as HeatmapViewportResult;

  it("is true only when base and cand are the same pixels, and both were really read", () => {
    const [base, same, off, taller] = ["base", "same", "off", "taller"].map((n) =>
      join(t.path, `${n}.png`),
    ) as [string, string, string, string];
    makePng(base, 200, 150, [9, 9, 9]);
    makePng(same, 200, 150, [9, 9, 9]);
    makePngWithOnePixelOff(off, 200, 150, [9, 9, 9]);
    makePng(taller, 200, 160, [9, 9, 9]);
    expect(samePicture(side(base), side(same))).toBe(true);
    expect(samePicture(side(base), side(off))).toBe(false);
    expect(samePicture(side(base), side(taller))).toBe(false);
    // Two error pages are the same picture too: a side stopped before its size was read never counts.
    const unread = { size: { prod: null, cand: null, matched: false } };
    expect(samePicture(side(base, unread), side(same, unread))).toBe(false);
    expect(samePicture(side(base), side(join(t.path, "none.png")))).toBe(false);
  });

  it("sees an edge moved by half a pixel, which pixelmatch takes for smoothing", () => {
    const edge = (name: string, middle: number) => {
      const png = new PNG({ width: 200, height: 150 });
      for (let i = 0; i < png.data.length; i += 4) {
        const x = (i / 4) % 200;
        png.data.fill(x < 100 ? 0 : x === 100 ? middle : 255, i, i + 3);
        png.data[i + 3] = 255;
      }
      const path = join(t.path, name);
      writeFileSync(path, PNG.sync.write(png));
      return path;
    };
    expect(samePicture(side(edge("a.png", 191)), side(edge("b.png", 64)))).toBe(false);
  });

  it("a page that is not twice the same picture is captured again, and only equal frames count", async () => {
    const at = (n: string) => join(t.path, `${n}.png`);
    makePng(at("a"), 200, 150, [9, 9, 9]);
    makePng(at("b"), 200, 150, [9, 9, 12]);
    makePng(at("c"), 200, 150, [9, 12, 9]);
    makePngWithOnePixelOff(at("masked"), 200, 150, [9, 9, 9]);
    const size = { prod: [200, 150], cand: [200, 150], matched: true };
    let asked = 0;
    const ask = (over: object, bases: string[], cand: string, masked: [string, string]) => () => {
      asked++;
      const r = {
        ...{ verdict: "identical", size, noiseFloorPixels: 7, maskedCoverage: 0.01 },
        ...over,
      };
      return Promise.resolve({
        r: r as HeatmapViewportResult,
        base: bases.map(at),
        cand: at(cand),
        masked: masked.map(at) as [string, string],
      });
    };
    const none: [string, string] = ["no", "no"];
    const [base, cand] = [side(at("a")), side(at("b"))];
    // Whatever the verdict between the new captures: the first cand is the base's second capture.
    expect(
      await sameAsBase(base, cand, ask({ verdict: "differs" }, ["c", "b"], "c", none)),
    ).toEqual({ same: true });
    expect(
      await sameAsBase(base, cand, ask({ verdict: "differs" }, ["c", "c"], "a", none)),
    ).toEqual({ same: true });
    // Never equal: what is left without the moving pixels decides, and says how much was left out.
    expect(await sameAsBase(base, cand, ask({}, ["a", "a"], "c", ["a", "a"]))).toEqual({
      same: true,
      noise: { noiseFloorPixels: 7, maskedCoverage: 0.01 },
    });
    const refused = [
      ask({}, ["a", "a"], "c", ["a", "masked"]),
      ask({}, ["a", "a"], "c", none),
      // Nothing moved, so no masked copy was written now: the equal ones in the folder are an earlier run's.
      ask({ noiseFloorPixels: 0 }, ["a", "a"], "c", ["a", "a"]),
      ask({ verdict: "differs" }, ["a", "a"], "c", ["a", "a"]),
      // Two error pages are equal too.
      ask(
        { verdict: "inconclusive", size: { prod: null, cand: null, matched: false } },
        ["c"],
        "c",
        ["c", "c"],
      ),
    ];
    for (const more of refused) expect(await sameAsBase(base, cand, more)).toEqual({ same: false });
    expect(asked).toBe(3 + refused.length);
    // Already the same picture, another height than the base, or never read: nothing to capture again.
    const all = ask({}, ["a"], "a", ["a", "a"]);
    expect((await sameAsBase(base, base, all)).same).toBe(true);
    const other = { size: { prod: [200, 100], cand: [200, 140], matched: false } } as never;
    expect((await sameAsBase(base, side(at("b"), other), all)).same).toBe(false);
    const unread = { size: { prod: null, cand: null, matched: false } };
    expect((await sameAsBase(side(at("a"), unread), side(at("b"), unread), all)).same).toBe(false);
    expect(asked).toBe(3 + refused.length);
  });
});

describe("the text report", () => {
  const finding = (i: number) => ({ type: "geometry", summary: `.item-${i} height 10px → 12px` });
  const viewport = (label: string) =>
    result({
      label,
      verdict: "differs",
      reason: "412 pixels differ",
      maskedCoverage: 0.02,
      heatmapPath: `/out/${label}.png`,
      findings: Array.from({ length: 7 }, (_, i) => finding(i)) as never,
      placement: { judged: ["x 10 → 20"], named: ["y 1 → 2"] } as never,
      prod: { ...result({}).prod, horizontalOverflow: { px: 9 } as never },
    });
  const report = {
    verdict: "differs",
    reason: "2 of 2 viewports",
    mode: "section",
    prodUrl: "https://www.example.com/",
    candUrl: "https://cand.example.com/",
    viewports: [viewport("mobile"), viewport("desktop")],
  } as HeatmapReport;

  it("has the verdict and every viewport's differences in its first 20 lines, and the verdict last", () => {
    const { lines, tail } = reportLines(report);
    const head = lines.slice(0, 20).join("\n");
    expect(lines[0]).toBe("different: heatmap section · exit 1 · 2 of 2 viewports");
    expect(tail.at(-1)).toBe(lines[0]);
    for (const label of ["mobile", "desktop"]) expect(head).toContain(label);
    expect(head.match(/\.item-4 height/g)).toHaveLength(2);
    expect(head.match(/\[placement\] x 10/g)).toHaveLength(2);
    // What only explains it still gets said, after.
    const all = [...lines, ...tail].join("\n");
    for (const said of [
      "2.0% of the frame excluded",
      "prod overflows sideways by 9px",
      "2 more finding(s)",
      "[placement, not judged] y 1",
      "/out/desktop.png",
      "prod: https://www.example.com/",
      "cand: https://cand.example.com/",
    ])
      expect(all).toContain(said);
  });

  it("an inconclusive one never opens as anything else", () => {
    const v = result({ verdict: "inconclusive", reason: "nothing to compare" });
    const { lines, tail } = reportLines({
      ...report,
      ...{ verdict: "inconclusive", reason: "x", viewports: [v] },
    });
    expect(lines[0]).toBe("could not judge: heatmap section · exit 2 · x");
    expect([...lines, ...tail].join("\n")).not.toMatch(/differ|same|identical/);
  });

  it("names what was left out of the comparison, also when it is the same", () => {
    const v = result({
      verdict: "identical",
      maskedCoverage: 0.1,
      absolute: { verdict: "differs", findings: [], preExisting: 3 },
    });
    const { lines, tail } = reportLines({
      ...report,
      ...{ verdict: "identical", reason: undefined, viewports: [v] },
    });
    expect(lines[0]).toMatch(/^same: heatmap section · exit 0 · 0 pixels/);
    expect(tail[0]).toMatch(
      /left out: 10\.0% of the frame.*; 3 difference\(s\).* base already has/,
    );
  });

  it("false positive: no viewport, a failed page or a stopped read is never `same`", () => {
    const same = result({ verdict: "identical" });
    const unread = result({ verdict: "inconclusive" });
    const broken = { ...same, cand: { ...same.cand, failed: "the page answered HTTP 500" } };
    const of = (verdict: HeatmapReport["verdict"], viewports: HeatmapViewportResult[]) =>
      heatmapAnswer({ verdict, viewports });
    expect(of("identical", [same])).toBe("same");
    expect(of("identical", [])).toBe("could not judge");
    expect(of("inconclusive", [same])).toBe("could not judge");
    expect(of("inconclusive", [same, unread])).toBe("could not judge");
    expect(of("identical", [same, broken])).toBe("error");
    expect(of("differs", [viewport("mobile"), broken])).toBe("different");
  });
});
