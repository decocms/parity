import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type CaptureResult,
  type HeatmapViewportResult,
  aggregateVerdict,
  frameOffset,
  setAsideProdVaries,
} from "../../src/commands/heatmap.ts";
import type { VaryingPage } from "../../src/diff/expected-divergence.ts";
import type { HotspotFinding } from "../../src/diff/hotspot-findings.ts";
import type { BoxNode } from "../../src/engine/box-tree.ts";
import type { GoldenPage } from "../../src/engine/golden-read.ts";
import { goldenSection } from "../../src/engine/golden-section.ts";
import type { PageCapture } from "../../src/types/schema.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// The porter's own check (`heatmap --golden --selector`) of a hero whose banner rotates in production (#908).
// The recorded page is 100×300 CSS px at dpr 2, so its frame is 200×600 and the regions are in those px.
const HTML =
  '<html><head><title>acme</title></head><body><header>Top</header><section class="hero">Hero</section></body></html>';
const node = (key: string, rect: [number, number, number, number], text: string): BoxNode => ({
  key,
  tag:
    key
      .split(">")
      .at(-1)
      ?.replace(/\[\d+\]$/, "") ?? "body",
  depth: key.split(">").length - 1,
  label: null,
  rect: { x: rect[0], y: rect[1], width: rect[2], height: rect[3] },
  styles: {},
  text,
});
const NODES = [
  node("body", [0, 0, 100, 300], "TopHero"),
  node("body>header[0]", [0, 0, 100, 50], "Top"),
  node("body>section[0]", [10, 60, 80, 100], "Hero"),
];
// Production's own variation, measured on the full frame: the banner image inside the hero (frame px).
const BANNER = { x: 20, y: 120, width: 160, height: 120, type: "image-source" };
const VARIES: VaryingPage = { state: "varies", regions: [BANNER] };

let t: ReturnType<typeof makeTmpDir>;
let probe: CaptureResult;
beforeEach(() => {
  t = makeTmpDir();
  const frame = join(t.path, "frame.png");
  writeFileSync(frame, PNG.sync.write(new PNG({ width: 200, height: 600 })));
  probe = {
    side: {
      ...{ selector: null, matches: null, rect: null, screenshot: frame, imageHosts: [] },
      ...{ devicePixelRatio: 2, fontsStatus: "loaded" },
    },
    repeatScreenshot: frame,
    boxTree: { found: true, nodes: NODES, truncated: false },
  };
});
afterEach(() => t.cleanup());

/** The hero cut from the recording, as `heatmapCommand` cuts it: its findings are in the crop's own px. */
function heroCut(): CaptureResult {
  const g = { cap: { html: HTML, url: "https://example.com/" } as PageCapture } as GoldenPage;
  const paths = { prod: join(t.path, "p.png"), prodRepeat: join(t.path, "r.png") };
  const cut = goldenSection(g, probe, "section.hero", paths);
  if ("why" in cut) throw new Error(cut.why);
  return { ...cut.capture, placement: cut.placement };
}

const finding = (
  type: string,
  hotspot: { x: number; y: number; width: number; height: number },
): HotspotFinding =>
  ({
    type,
    hotspot: { ...hotspot, pixelCount: hotspot.width * hotspot.height },
    nodes: [],
    summary: `${type} in the hero`,
    truncated: false,
  }) as HotspotFinding;

function differs(findings: HotspotFinding[]): HeatmapViewportResult {
  return {
    ...{ label: "desktop", width: null, height: null, verdict: "differs" as const },
    reason: `400 differing pixels in ${findings.length} region(s)`,
    prod: probe.side,
    cand: probe.side,
    size: { prod: [160, 200], cand: [160, 200], matched: true },
    ...{ diffPixels: 400, pctDiff: 1, noiseFloorPixels: 0, maskedCoverage: 0, boundingBox: null },
    hotspots: findings.map((f) => f.hotspot),
    findings,
    heatmapPath: null,
  };
}

describe("the component's coordinates in the recorded frame", () => {
  it("are its own box, CSS px × dpr, when prod was cut from the frame; the frame's origin otherwise", () => {
    // The hero sits at 10,60 CSS px: 20,120 in the frame's px at dpr 2.
    expect(frameOffset(heroCut())).toEqual({ x: 20, y: 120 });
    expect(frameOffset(probe)).toEqual({ x: 0, y: 0 });
  });
});

describe("heatmap --golden: a finding where production varies by itself (#908)", () => {
  it("false positive: another banner image wholly inside the region is set aside, said, and never reads identical", () => {
    // Crop px 0,0 160×120 is frame px 20,120 160×120: exactly the banner. Read unconverted it would lie outside it.
    const r = setAsideProdVaries(
      differs([finding("image-source", { x: 0, y: 0, width: 160, height: 120 })]),
      VARIES,
      frameOffset(heroCut()),
    );
    expect(r.prodVaries?.setAside).toHaveLength(1);
    expect(r.prodVaries?.setAside[0]?.region).toMatchObject({ x: 20, y: 120 });
    expect(r.findings).toEqual([]);
    expect(r.verdict).toBe("inconclusive");
    expect(r.reason).toMatch(/1 difference\(s\) lie wholly inside regions where production varies/);
    expect(aggregateVerdict([r]).verdict).not.toBe("identical");
  });

  it("real defect: a wrong size there, or a banner reaching past the region, stays the porter's work", () => {
    const at = frameOffset(heroCut());
    const size = setAsideProdVaries(
      differs([finding("size", { x: 0, y: 0, width: 160, height: 120 })]),
      VARIES,
      at,
    );
    expect(size.verdict).toBe("differs");
    expect(size.findings.map((f) => f.type)).toEqual(["size"]);
    expect(size.prodVaries?.setAside).toEqual([]);
    // Read in the crop's own px, 30,130 100×40 would sit inside the banner (20,120 160×120); moved to the frame it is
    // 50,250 and ends 46 px below it: the component reaches past the region, and that stays.
    const crosses = setAsideProdVaries(
      differs([finding("image-source", { x: 30, y: 130, width: 100, height: 40 })]),
      VARIES,
      at,
    );
    expect(crosses.verdict).toBe("differs");
    expect(crosses.findings).toHaveLength(1);
  });

  it("keeps what is left: one finding set aside, one not, still differs and says both", () => {
    const r = setAsideProdVaries(
      differs([
        finding("image-source", { x: 0, y: 0, width: 160, height: 120 }),
        finding("spacing", { x: 0, y: 150, width: 160, height: 20 }),
      ]),
      VARIES,
      frameOffset(heroCut()),
    );
    expect(r.verdict).toBe("differs");
    expect(r.findings.map((f) => f.type)).toEqual(["spacing"]);
    expect(r.reason).toMatch(/1 difference\(s\) lie wholly inside/);
  });

  it("sets nothing aside on an unsteady or unmeasured page, and says which", () => {
    const f = finding("image-source", { x: 0, y: 0, width: 160, height: 120 });
    for (const page of [
      { state: "unsteady", regions: [BANNER], reason: "its two loads had different heights" },
      undefined,
    ] as const) {
      const r = setAsideProdVaries(differs([f]), page as VaryingPage | undefined, {
        x: 20,
        y: 120,
      });
      expect(r.verdict).toBe("differs");
      expect(r.findings).toHaveLength(1);
      expect(r.prodVaries?.setAside).toEqual([]);
      expect(r.prodVaries?.state).toBe(page ? "unsteady" : "unchecked");
    }
  });
});
