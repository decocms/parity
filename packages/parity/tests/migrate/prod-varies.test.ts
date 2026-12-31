import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { visualRegressionKeyframes } from "../../src/checks/visual-regression.ts";
import type { CaptureResult } from "../../src/commands/heatmap.ts";
import { applyProdVariance } from "../../src/diff/expected-divergence.ts";
import type { BoxTreeResult } from "../../src/engine/box-tree.ts";
import {
  PROD_VARIES_FILE,
  keptVariant,
  measureProdVaries,
  pageVariesState,
  prodVariesReport,
  prodVariesSummary,
  readProdVaries,
  variesFromVisual,
  variesLine,
  variesMap,
} from "../../src/migrate/prod-varies.ts";
import {
  loadCheckContext,
  saveCheckContext,
  saveFetchLog,
} from "../../src/storage/capture-store.ts";
import type { CheckResult, VisualDiffPage } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const W = 400;
const H = 1000;
type Patch = { x: number; y: number; w: number; h: number; rgb: [number, number, number] };

function png(path: string, patches: Patch[] = []): string {
  const p = new PNG({ width: W, height: H });
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const i = (W * y + x) << 2;
      const hit = patches.find((q) => x >= q.x && x < q.x + q.w && y >= q.y && y < q.y + q.h);
      const [r, g, b] = hit?.rgb ?? [240, 240, 240];
      p.data[i] = r;
      p.data[i + 1] = g;
      p.data[i + 2] = b;
      p.data[i + 3] = 255;
    }
  writeFileSync(path, PNG.sync.write(p));
  return path;
}

const probe = (screenshot: string, repeat: string | null = null): CaptureResult => ({
  side: {
    selector: null,
    matches: null,
    rect: null,
    screenshot,
    imageHosts: [],
    devicePixelRatio: 1,
    fontsStatus: "loaded",
    horizontalOverflow: null,
  },
  repeatScreenshot: repeat,
});

const pageOf = (side: "prod" | "cand", screenshotPath: string, url = "https://acme.example.com/") =>
  makePageCapture({
    url,
    side,
    pass: "visual",
    pairKey: "/",
    viewport: "desktop",
    screenshotPath,
    html: "",
  });

// A banner that rotates between loads: production's own variation. Everything else is the same.
const BANNER_A: Patch = { x: 0, y: 100, w: W, h: 200, rgb: [200, 30, 30] };
const BANNER_B: Patch = { x: 0, y: 100, w: W, h: 200, rgb: [30, 30, 200] };
const BUTTON: Patch = { x: 50, y: 600, w: 100, h: 40, rgb: [0, 0, 0] };
const button = (width: number): BoxTreeResult => ({
  found: true,
  truncated: false,
  nodes: [
    {
      key: "main>button",
      tag: "button",
      depth: 1,
      label: 'button "Buy"',
      rect: { x: 50, y: 600, width, height: 40 },
      styles: {},
      text: null,
    },
  ],
});

let tmp: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  tmp = makeTmpDir();
});
afterEach(() => tmp.cleanup());

/** A golden as the hub records it: production against itself, so `cand` is production's second load. */
function golden(second: Patch[]): string {
  const shots = join(tmp.path, "shots");
  mkdirSync(shots, { recursive: true });
  const p = png(join(shots, "prod.png"), [BANNER_A, BUTTON]);
  const pr = png(join(shots, "prod-repeat.png"), [BANNER_A, BUTTON]);
  const c = png(join(shots, "second.png"), [...second, BUTTON]);
  const dir = join(tmp.path, "golden");
  const ctx = makeContext({
    prodPages: [pageOf("prod", p)],
    candPages: [pageOf("cand", c)],
    viewports: ["desktop"],
    visualProbes: new Map([
      [p, probe(p, pr)],
      [c, probe(c)],
    ]),
  });
  saveCheckContext(dir, ctx, {
    prodUrl: "https://acme.example.com",
    candUrl: "https://acme.example.com",
  });
  saveFetchLog(dir, { formatVersion: 1, entries: [] });
  return dir;
}

describe("production measured against itself, from the golden's two loads (#908)", () => {
  it("names the region that varies, and a gate run against that recording sets aside only what lies in it", async () => {
    const dir = golden([BANNER_B]);
    const v = await measureProdVaries(dir, join(tmp.path, "out"), { verdict: "none", page: "/" });
    expect(v?.pages).toHaveLength(1);
    expect(v?.pages[0]).toMatchObject({ key: "/::desktop", state: "varies" });
    const region = v?.pages[0]?.regions[0];
    expect(region).toMatchObject({ x: 0, y: 100, width: W, height: 200 });
    expect(readProdVaries(dir)).toEqual(v);
    expect(v?.kept).toMatch(/first load.*no A\/B test was seen on \//);

    // The candidate: another slide in the banner (production's variation) and a real defect below it.
    const cand = png(join(tmp.path, "cand.png"), [
      { ...BANNER_A, rgb: [30, 200, 30] },
      { ...BUTTON, w: 120 },
    ]);
    // The gate's prod is the golden's own first load: the very image the region was measured on.
    const rec = loadCheckContext(dir).ctx;
    const prod = rec.prodPages[0];
    const prodProbe = prod && rec.visualProbes?.get(prod.screenshotPath);
    expect(prodProbe).toBeDefined();
    const check = await visualRegressionKeyframes(
      makeContext({
        outDir: join(tmp.path, "gate"),
        prodPages: rec.prodPages,
        candPages: [pageOf("cand", cand, "http://localhost:3000/")],
        viewports: ["desktop"],
        visualProbes: new Map([
          [
            prod?.screenshotPath as string,
            { ...(prodProbe as CaptureResult), boxTree: button(100) },
          ],
          [cand, { ...probe(cand), boxTree: button(120) }],
        ]),
      }),
    );
    const heat = check.issues.filter((i) => i.id.startsWith("visual:heatmap:"));
    expect(heat).toHaveLength(2);
    const out = applyProdVariance([check], variesMap(v));
    expect(out[0]?.setAside).toHaveLength(1);
    expect(heat.filter((i) => !i.inconclusive)).toHaveLength(1);
    expect(heat.find((i) => !i.inconclusive)?.summary).not.toMatch(/at 0,100/);
  });

  it("says steady when the two loads matched, and keeps that apart from not checked", async () => {
    const dir = golden([BANNER_A]);
    const v = await measureProdVaries(dir, join(tmp.path, "out"));
    expect(v?.pages.map((p) => p.state)).toEqual(["steady"]);
    expect(variesLine(v, "/")).toMatch(/^desktop: no difference between its two loads/);
    expect(variesLine(null, "/")).toMatch(/^not checked/);
    expect(variesLine(v, "/other")).toMatch(/^not checked/);
    expect(pageVariesState([])).toBe("unchecked");
  });

  it("calls a recording with no visual pass unchecked, and writes that down", async () => {
    const dir = join(tmp.path, "golden");
    const ctx = makeContext({ prodPages: [pageOf("prod", "")], candPages: [pageOf("cand", "")] });
    saveCheckContext(dir, ctx, {
      prodUrl: "https://acme.example.com",
      candUrl: "https://acme.example.com",
    });
    saveFetchLog(dir, { formatVersion: 1, entries: [] });
    const v = await measureProdVaries(dir, join(tmp.path, "out"));
    expect(v?.pages).toHaveLength(1);
    expect(v?.pages[0]).toMatchObject({
      state: "unchecked",
      reason: "the recording holds no visual pass",
    });
    expect(existsSync(join(dir, PROD_VARIES_FILE))).toBe(true);
  });

  it("is null on a folder that holds no recording", async () => {
    expect(await measureProdVaries(join(tmp.path, "none"), join(tmp.path, "out"))).toBeNull();
    expect(readProdVaries(join(tmp.path, "none"))).toBeNull();
  });
});

const result = (over: Partial<VisualDiffPage>): VisualDiffPage =>
  ({
    pageKey: "/::desktop",
    pagePath: "/",
    pageLabel: "Home",
    viewport: "desktop",
    prodUrl: "",
    candUrl: "",
    prodScreenshotPath: "/nowhere.png",
    candScreenshotPath: "/nowhere.png",
    pctDiff: 0,
    verdict: "pass",
    prodSections: [],
    candSections: [],
    sectionsOnlyInProd: [],
    sectionsOnlyInCand: [],
    differences: [],
    llmCalled: false,
    ...over,
  }) as VisualDiffPage;
const check = (results: VisualDiffPage[]) =>
  ({
    name: "visual-regression-keyframes",
    status: "warn",
    data: { visualDiff: { results } },
  }) as unknown as CheckResult;
const hot = (x: number, y: number, width: number, height: number) => ({
  type: "unattributed",
  severity: "high" as const,
  summary: "s",
  hotspot: { x, y, width, height, pixelCount: width * height },
});

describe("variesFromVisual", () => {
  it("never lets a region grow to cover the page: over the limit the page is unsteady and nothing is set aside", () => {
    // 100,000 differing px over a 400,000 px page: 25%, then 50%.
    const page = { diffPixels: 100_000, pctDiff: 25 };
    const under = variesFromVisual(
      check([result({ ...page, verdict: "diffs", findings: [hot(0, 0, 400, 250)] })]),
      ["/::desktop"],
    );
    expect(under[0]).toMatchObject({ state: "varies", share: 0.25 });
    const over = variesFromVisual(
      check([result({ ...page, verdict: "diffs", findings: [hot(0, 0, 400, 500)] })]),
      ["/::desktop"],
    );
    expect(over[0]).toMatchObject({ state: "unsteady", share: 0.5 });
    expect(over[0]?.reason).toMatch(/cover 50% of the page, over the 33%/);
  });

  it("tells an unsteady page (two heights) from an unchecked one (not captured) and from a pair the pass skipped", () => {
    const out = variesFromVisual(
      check([
        result({ verdict: "failed", notComparedKind: "height-differs" }),
        result({
          pageKey: "/p::desktop",
          verdict: "failed",
          notComparedKind: "not-captured",
          reason: "cand not captured",
        }),
      ]),
      ["/::desktop", "/p::desktop", "/q::desktop"],
    );
    expect(out).toHaveLength(3);
    expect(out.map((p) => p.state)).toEqual(["unsteady", "unchecked", "unchecked"]);
    expect(out[1]?.reason).toBe("cand not captured");
  });
});

describe("what the report says", () => {
  it("says not checked when the run read no golden, and when the golden was never measured", () => {
    expect(prodVariesSummary(undefined)).toMatch(/not checked \(this run read no golden/);
    const unmeasured = prodVariesReport(null, [
      { page: "/::desktop", state: "unchecked", regions: 0, setAside: [] },
    ]);
    expect(unmeasured).toMatchObject({ measured: false, unchecked: 1, steady: 0 });
    expect(prodVariesSummary(unmeasured)).toMatch(/not checked/);
  });

  it("counts the regions of each page that varies", () => {
    const v = {
      version: 1 as const,
      recordedAt: "t",
      measuredAt: "t",
      seen: "s",
      kept: "k",
      maxShare: 0.33,
      pages: [],
    };
    const r = prodVariesReport(v, [
      { page: "/::desktop", state: "varies", regions: 2, setAside: ["a"] },
      { page: "/::mobile", state: "steady", regions: 0, setAside: [] },
    ]);
    expect(r).toMatchObject({ measured: true, varying: 1, regions: 2, setAside: 1, steady: 1 });
    expect(prodVariesSummary(r)).toMatch(
      /1 page view\(s\) vary in 2 region\(s\).* — \/ · desktop 2 region\(s\)$/,
    );
  });

  it("names the variant the recording kept", () => {
    expect(keptVariant(undefined)).toMatch(/was not read/);
    const pinned = keptVariant({ verdict: "ab-detected", page: "/", cookie: "exp-do-as-I-say" });
    expect(pinned).toMatch(/pinned to one variant by the cookie/);
    // A cookie's name is the page's own text, and this line reaches a brief as the hub's.
    expect(pinned).not.toContain("exp-do-as-I-say");
    expect(keptVariant({ verdict: "possible", page: "/" })).toMatch(/may hold different ones/);
  });
});
