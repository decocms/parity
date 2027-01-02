import { describe, expect, it } from "vitest";
import {
  type VaryingPage,
  applyProdVariance,
  varyingRegionOf,
} from "../../src/diff/expected-divergence.ts";
import { scoreChecks } from "../../src/engine/score-run.ts";
import type { CheckResult, Issue, VisualFinding } from "../../src/types/schema.ts";

const KEY = "/::desktop";
const finding = (
  type: string,
  hotspot: { x: number; y: number; width: number; height: number },
  severity: VisualFinding["severity"] = "high",
): VisualFinding => ({
  type,
  severity,
  summary: `${type} at ${hotspot.x},${hotspot.y}`,
  hotspot: { ...hotspot, pixelCount: hotspot.width * hotspot.height },
});

/** A visual check as `visualRegressionKeyframes` files it: one issue per finding, `visual:heatmap:<key>:<i>`. */
function visualCheck(findings: VisualFinding[], key = KEY): CheckResult {
  const issues: Issue[] = findings.map((f, i) => ({
    id: `visual:heatmap:${key}:${i}`,
    severity: f.severity,
    category: "visual",
    page: key,
    check: "visual-regression-keyframes",
    summary: `[${f.type}] ${f.summary}`,
  }));
  return {
    name: "visual-regression-keyframes",
    status: "fail",
    severity: "high",
    durationMs: 1,
    summary: "",
    issues,
    unit: "page-pair",
    compared: 1,
    passed: 0,
    inconclusive: 0,
    data: {
      visualDiff: {
        results: [
          {
            pageKey: key,
            pagePath: key.split("::")[0],
            pageLabel: key,
            viewport: "desktop",
            prodUrl: "https://acme.example.com/",
            candUrl: "http://localhost:3000/",
            prodScreenshotPath: "/nowhere/prod.png",
            candScreenshotPath: "/nowhere/cand.png",
            pctDiff: 5,
            verdict: "diffs",
            prodSections: [],
            candSections: [],
            sectionsOnlyInProd: [],
            sectionsOnlyInCand: [],
            differences: [],
            llmCalled: false,
            engine: "heatmap",
            findings,
          },
        ],
      },
    },
  } as unknown as CheckResult;
}

// A rotating banner at the top of the page: the golden's two loads of production differed there.
const BANNER = { x: 0, y: 100, width: 1440, height: 500 };
const varies = (state: VaryingPage["state"] = "varies") =>
  new Map<string, VaryingPage>([[KEY, { state, regions: state === "varies" ? [BANNER] : [] }]]);

describe("a finding inside a region where production varies by itself (#908)", () => {
  it("is set aside: inconclusive, counted, and the check no longer fails on it", () => {
    const check = visualCheck([
      finding("image-source", { x: 20, y: 120, width: 600, height: 400 }),
    ]);
    const out = applyProdVariance([check], varies());
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ page: KEY, state: "varies", regions: 1 });
    expect(out[0]?.setAside).toEqual([`visual:heatmap:${KEY}:0`]);
    expect(check.issues[0]?.inconclusive).toBe(true);
    expect(check.issues[0]?.details).toMatch(/production differs from itself/);
    expect(check.status).toBe("warn");
    // The page's only finding was its variation: the page was not judged, not passed.
    expect(check).toMatchObject({ compared: 0, inconclusive: 1, passed: 0 });
  });

  it("keeps a real defect beside it a defect", () => {
    const check = visualCheck([
      finding("image-source", { x: 20, y: 120, width: 600, height: 400 }),
      finding("spacing", { x: 0, y: 900, width: 1440, height: 80 }),
    ]);
    const out = applyProdVariance([check], varies());
    expect(out[0]?.setAside).toEqual([`visual:heatmap:${KEY}:0`]);
    expect(check.issues.map((i) => Boolean(i.inconclusive))).toEqual([true, false]);
    expect(check.status).toBe("fail");
    expect(check).toMatchObject({ compared: 1, inconclusive: 0 });
  });

  it("keeps a region the candidate lacks a defect, although it varies", () => {
    const check = visualCheck([finding("missing", { x: 0, y: 100, width: 1440, height: 500 })]);
    const out = applyProdVariance([check], varies());
    expect(out[0]?.setAside).toEqual([]);
    expect(check.issues[0]?.inconclusive).toBeUndefined();
    expect(check.status).toBe("fail");
  });

  it("keeps a finding that only starts inside the region", () => {
    const check = visualCheck([finding("size", { x: 0, y: 400, width: 1440, height: 400 })]);
    expect(applyProdVariance([check], varies())[0]?.setAside).toEqual([]);
    expect(check.issues[0]?.inconclusive).toBeUndefined();
  });

  it("keeps a wrong size inside the region a defect, unless production changes its size there too", () => {
    const wrong = () => [finding("size", { x: 20, y: 120, width: 600, height: 400 })];
    expect(applyProdVariance([visualCheck(wrong())], varies())[0]?.setAside).toEqual([]);
    const as = (type: string) =>
      new Map<string, VaryingPage>([[KEY, { state: "varies", regions: [{ ...BANNER, type }] }]]);
    expect(applyProdVariance([visualCheck(wrong())], as("image-source"))[0]?.setAside).toEqual([]);
    expect(applyProdVariance([visualCheck(wrong())], as("size"))[0]?.setAside).toHaveLength(1);
  });

  it("sets nothing aside on an unsteady page, and says so", () => {
    const check = visualCheck([
      finding("image-source", { x: 20, y: 120, width: 600, height: 400 }),
    ]);
    const out = applyProdVariance([check], varies("unsteady"));
    expect(out[0]).toMatchObject({ state: "unsteady", setAside: [] });
    expect(check.issues[0]?.inconclusive).toBeUndefined();
  });

  it("lists a page the recording never measured as unchecked, never steady", () => {
    const check = visualCheck([
      finding("image-source", { x: 20, y: 120, width: 600, height: 400 }),
    ]);
    const out = applyProdVariance([check], new Map());
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ state: "unchecked", setAside: [], reason: expect.any(String) });
    expect(check.issues[0]?.inconclusive).toBeUndefined();
  });

  it("is applied by the score: a run whose only defect is production's variation scores as if it had none", () => {
    const pages = { prodPages: [], candPages: [] };
    const plain = scoreChecks(
      [visualCheck([finding("image-source", { x: 20, y: 120, width: 600, height: 400 })])],
      {},
      pages,
    );
    const aside = scoreChecks(
      [visualCheck([finding("image-source", { x: 20, y: 120, width: 600, height: 400 })])],
      {},
      { ...pages, prodVaries: varies() },
    );
    expect(plain.prodVaries).toBeNull();
    expect(aside.prodVaries?.[0]?.setAside).toHaveLength(1);
    expect(aside.remainingIssues.filter((i) => !i.inconclusive)).toHaveLength(0);
    expect(plain.remainingIssues.filter((i) => !i.inconclusive)).toHaveLength(1);
  });
});

describe("varyingRegionOf: the one rule every reader applies (#908)", () => {
  const page: VaryingPage = { state: "varies", regions: [{ ...BANNER, type: "image-source" }] };
  const f = (type: string, x: number, y: number, width = 100, height = 100) => ({
    type,
    hotspot: { x, y, width, height },
  });

  it("names the region for another image or text wholly inside it, in the frame's px or moved there by an offset", () => {
    expect(varyingRegionOf(f("image-source", 20, 120), page)).toMatchObject({ x: 0, y: 100 });
    // A component at 0,400 of the frame: its own 0,0 is the frame's 0,400, inside the banner (100-600).
    expect(
      varyingRegionOf(f("unattributed", 0, 0), page, undefined, { x: 0, y: 400 }),
    ).not.toBeNull();
  });

  it("names none for a component that sits partly outside the region once moved, a wrong size, or a missing element", () => {
    // Its own 0,0 inside the banner when read unmoved; at 0,550 it runs 50 px past the region's bottom.
    expect(varyingRegionOf(f("image-source", 0, 0), page, undefined, { x: 0, y: 550 })).toBeNull();
    expect(varyingRegionOf(f("size", 20, 120), page)).toBeNull();
    expect(varyingRegionOf(f("missing", 20, 120), page)).toBeNull();
    expect(varyingRegionOf(f("image-source", 20, 120), { ...page, state: "unsteady" })).toBeNull();
    expect(varyingRegionOf(f("image-source", 20, 120), undefined)).toBeNull();
  });
});
