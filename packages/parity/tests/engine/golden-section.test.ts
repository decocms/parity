import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type CaptureResult,
  type HeatmapViewportResult,
  withPlacement,
} from "../../src/commands/heatmap.ts";
import type { BoxNode } from "../../src/engine/box-tree.ts";
import type { GoldenPage } from "../../src/engine/golden-read.ts";
import { type Placement, crop, goldenSection } from "../../src/engine/golden-section.ts";
import type { PageCapture } from "../../src/types/schema.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const HTML =
  '<html><head><title>acme</title><meta name="x"></head><body><header>Top</header><main>' +
  '<section class="hero"><h1>Hero text</h1></section><section class="promo">Promo</section>' +
  "</main></body></html>";

const node = (
  key: string,
  rect: [number, number, number, number],
  text: string | null,
): BoxNode => ({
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
// The recorded `body` tree, as `probeFullPage` reads it right after the frame.
const NODES = [
  node("body", [0, 0, 100, 300], "TopHero textPromo"),
  node("body>header[0]", [0, 0, 100, 50], "Top"),
  node("body>main[0]", [0, 50, 100, 250], "Hero textPromo"),
  node("body>main[0]>section[0]", [10, 60, 80, 40], "Hero text"),
  node("body>main[0]>section[0]>h1[0]", [12, 62, 50, 20], "Hero text"),
  node("body>main[0]>section[1]", [10, 110, 80, 40], "Promo"),
];

let t: ReturnType<typeof makeTmpDir>;
let probe: CaptureResult;
const golden = (html: string | undefined = HTML) =>
  ({
    cap: { html, url: "https://example.com/", finalUrl: "https://example.com/" } as PageCapture,
  }) as GoldenPage;
const paths = () => ({ prod: join(t.path, "p.png"), prodRepeat: join(t.path, "r.png") });

beforeEach(() => {
  t = makeTmpDir();
  // White page, the hero painted red: a crop in the wrong place would not be all red.
  const png = new PNG({ width: 100, height: 300 });
  for (let y = 0; y < 300; y++)
    for (let x = 0; x < 100; x++) {
      const i = (y * 100 + x) * 4;
      const red = x >= 10 && x < 90 && y >= 60 && y < 100;
      png.data.set(red ? [255, 0, 0, 255] : [255, 255, 255, 255], i);
    }
  const frame = join(t.path, "frame.png");
  writeFileSync(frame, PNG.sync.write(png));
  probe = {
    side: {
      ...{ selector: null, matches: null, rect: null, screenshot: frame, imageHosts: [] },
      ...{ devicePixelRatio: 1, fontsStatus: "loaded" },
    },
    repeatScreenshot: frame,
    boxTree: { found: true, nodes: NODES, truncated: false },
  };
});
afterEach(() => t.cleanup());

describe("prod's side of one component, cut from the recording", () => {
  it("takes the whole pixels that hold a fractional box, as Playwright does for the live side", () => {
    const at = (y: number, height: number) => {
      const [out, src] = [join(t.path, "c.png"), probe.side.screenshot as string];
      const why = crop(src, out, { x: 10, y, width: 80, height }, 1);
      return why ?? PNG.sync.read(readFileSync(out)).height;
    };
    expect(at(60, 40)).toBe(40);
    expect(at(60, 40.38)).toBe(41);
    expect(at(60.4, 40.2)).toBe(41);
    expect(at(60.7, 40.6)).toBe(42);
    // The last block of the page ends on a fraction past the frame: its edge, not a refusal.
    expect(at(260, 40.38)).toBe(40);
    expect(at(260, 42)).toMatch(/falls outside/);
    expect(at(60, 0.2)).toMatch(/empty/);
  });

  it("is the element's own box in the recorded frame, with its subtree rooted as a live read roots it", () => {
    const got = goldenSection(golden(), probe, "section.hero", paths());
    if ("why" in got) throw new Error(got.why);
    const crop = PNG.sync.read(readFileSync(paths().prod));
    expect([crop.width, crop.height]).toEqual([80, 40]);
    const pixels = crop.width * crop.height;
    let red = 0;
    for (let i = 0; i < pixels; i++) if (crop.data[i * 4 + 1] === 0) red++;
    expect(red).toBe(pixels);
    const nodes = got.capture.boxTree?.found ? got.capture.boxTree.nodes : [];
    expect(nodes.map((n) => [n.key, n.depth, n.rect.x, n.rect.y])).toEqual([
      ["section", 0, 0, 0],
      ["section>h1[0]", 1, 2, 2],
    ]);
    expect(got.placement).toEqual({
      ...{ x: 10, y: 60, width: 80, height: 40 },
      ...{ gapAbove: null, gapBelow: 10, pageWidth: 100 },
    });
    expect(goldenSection(golden(), probe, ".promo", paths())).toMatchObject({
      placement: { y: 110, gapAbove: 10, gapBelow: null },
    });
  });

  const fixed = (rect: [number, number, number, number], over: object = {}) => ({
    ...{ position: "fixed", visibility: "visible", opacity: 1, backgroundColor: "rgba(19, 20, 23, 0.9)" },
    ...{ hasBackgroundImage: false, borderBottomWidth: 0, landmark: { tag: "section", role: "", label: "Cookies" } },
    ...{ rect: { x: rect[0], y: rect[1], width: rect[2], height: rect[3] } },
    ...over,
  });
  const coveredOf = (elements: object[], nodes = NODES, sel = ".hero") => {
    const g = golden();
    g.cap.fixedElements = { viewportWidth: 100, viewportHeight: 120, truncated: false, elements } as never;
    const p: CaptureResult = { ...probe, boxTree: { found: true, nodes, truncated: false } };
    const got = goldenSection(g, p, sel, paths());
    if ("why" in got) throw new Error(got.why);
    return got.capture.covered;
  };
  it("names what floated over it, in the crop's own px, and only what was painted there", () => {
    expect(coveredOf([fixed([0, 90, 100, 30])])).toEqual([
      { x: 0, y: 30, width: 80, height: 10, name: 'section "Cookies"' },
    ]);
    const unseen = [
      fixed([0, 110, 100, 10]),
      fixed([0, 0, 100, 120], { backgroundColor: "rgba(0, 0, 0, 0)" }),
      fixed([0, 0, 100, 120], { opacity: 0 }),
      fixed([0, 0, 100, 120], { visibility: "hidden" }),
      fixed([0, 0, 100, 120], { position: "sticky" }),
    ];
    expect(coveredOf(unseen)).toBeUndefined();
  });
  it("a cookie banner accepted before the frame covers nothing: the component is judged whole", () => {
    const g = golden();
    const at = { viewportWidth: 100, viewportHeight: 120, truncated: false };
    g.cap.fixedElements = { ...at, elements: [fixed([0, 90, 100, 30])] } as never;
    g.cap.consent = { clicked: true, fixedElements: { ...at, elements: [] } } as never;
    const p: CaptureResult = { ...probe, boxTree: { found: true, nodes: NODES, truncated: false } };
    const got = goldenSection(g, p, ".hero", paths());
    if ("why" in got) throw new Error(got.why);
    expect(got.capture.covered).toBeUndefined();
  });
  it("a component that is itself fixed, or inside something fixed, is not covered by itself", () => {
    for (const key of ["body>main[0]>section[0]", "body>main[0]"])
      expect(
        coveredOf(
          [fixed([10, 60, 80, 40])],
          NODES.map((n) => (n.key === key ? { ...n, styles: { position: "fixed" } } : n)),
        ),
      ).toBeUndefined();
  });

  // Each of these would otherwise compare the candidate against some other element, and answer clean about it.
  it("says why, and cuts nothing, when it cannot be sure which element the selector names", () => {
    const why = (g: GoldenPage, sel: string, p: CaptureResult = probe) => {
      const got = goldenSection(g, p, sel, paths());
      return "why" in got ? got.why : "placed";
    };
    expect(why(golden(), "section")).toMatch(/matches 2 elements/);
    expect(why(golden(), "footer")).toMatch(/matches 0 elements/);
    expect(why(golden(""), ".hero")).toMatch(/no DOM/);
    // The DOM moved between the snapshot and the frame: the node at that place holds other text.
    const moved = NODES.map((n) => (n.key.endsWith("section[0]") ? { ...n, text: "Sale!" } : n));
    expect(
      why(golden(), ".hero", {
        ...probe,
        boxTree: { found: true, nodes: moved, truncated: false },
      }),
    ).toMatch(/disagree/);
    // The reader stopped before it: absence of the node is not evidence.
    const cut = NODES.filter((n) => !n.key.includes("section"));
    expect(
      why(golden(), ".hero", { ...probe, boxTree: { found: true, nodes: cut, truncated: true } }),
    ).toMatch(/stopped before/);
    const tall = NODES.map((n) =>
      n.key.endsWith("section[1]") ? { ...n, rect: { ...n.rect, y: 290 } } : n,
    );
    expect(
      why(golden(), ".promo", {
        ...probe,
        boxTree: { found: true, nodes: tall, truncated: false },
      }),
    ).toMatch(/outside the recorded/);
  });
});

describe("where the component sits on the page", () => {
  const at = (o: Partial<Placement> = {}): Placement => ({
    ...{ x: 10, y: 60, width: 80, height: 40, gapAbove: 10, gapBelow: 10, pageWidth: 100 },
    ...o,
  });
  const result = (verdict: HeatmapViewportResult["verdict"]) =>
    ({ label: "desktop", verdict, findings: [] }) as unknown as HeatmapViewportResult;

  it("a component pushed down by what sits above it is named and left, not failed", () => {
    const r = withPlacement(result("identical"), at(), at({ y: 90 }));
    expect(r.verdict).toBe("identical");
    expect(r.placement?.judged).toEqual([]);
    expect(r.placement?.named).toEqual([expect.stringMatching(/30px lower .* not this component/)]);
    // Its own margin or its neighbour's: named, never judged.
    expect(withPlacement(result("identical"), at(), at({ gapAbove: 24 })).verdict).toBe(
      "identical",
    );
  });

  it("sideways or narrower is the component's own: a clean crop still differs", () => {
    const right = withPlacement(result("identical"), at(), at({ x: 30 }));
    expect(right.verdict).toBe("differs");
    expect(right.reason).toMatch(/placement: it starts 20px right of prod's/);
    expect(withPlacement(result("identical"), at(), at({ width: 70 })).placement?.judged).toEqual([
      expect.stringMatching(/10px narrower/),
    ]);
  });

  it("on a page of another width a centred component moves with it: named, not judged", () => {
    const r = withPlacement(result("identical"), at(), at({ x: 17.5, pageWidth: 115 }));
    expect(r.verdict).toBe("identical");
    expect(r.placement?.named[0]).toMatch(/115px wide against 100px/);
  });

  it("an inconclusive read stays inconclusive, and a subpixel move is nothing", () => {
    expect(withPlacement(result("inconclusive"), at(), at({ x: 40 })).verdict).toBe("inconclusive");
    const r = withPlacement(result("identical"), at(), at({ x: 10.5, y: 60.8 }));
    expect([r.verdict, r.placement?.judged.length, r.placement?.named.length]).toEqual([
      "identical",
      0,
      0,
    ]);
  });
});
