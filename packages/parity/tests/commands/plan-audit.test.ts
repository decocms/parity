import type { Browser } from "playwright";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type HeatmapSide,
  type HeatmapViewportResult,
  judgePair,
} from "../../src/commands/heatmap.ts";
import {
  type Comparer,
  discoverEdges,
  locate,
  pickPage,
  planAuditCommand,
  selectTargets,
} from "../../src/commands/plan-audit.ts";
import {
  type MigrationPlan,
  type PlanComponent,
  loadPlan,
  savePlan,
} from "../../src/migrate/plan.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const comp = (name: string, over: Partial<PlanComponent> = {}): PlanComponent => ({
  name,
  role: "section",
  scope: "page",
  origin: "both",
  status: "done",
  file: null,
  selector: `#x-${name}`,
  liveType: `site/sections/${name}.tsx`,
  verified: null,
  ...over,
});

const mkPlan = (): MigrationPlan =>
  ({
    url: "https://prod.test/",
    timestamp: "",
    source: { kind: "x", label: "x", dir: null },
    components: [
      comp("hero"),
      comp("shelf"),
      comp("footer", { verified: { at: "2026-01-02", verdict: "pass", against: "prod" } }),
      comp("old", {
        verified: { at: "2026-01-01", verdict: "pass", against: "prod" },
        file: "src/sections/Old.tsx",
      }),
      comp("ghost", { selector: null, liveType: undefined }),
      comp("orphan"),
    ],
    pages: [
      { path: "/long/path/here", kind: "plp", components: ["hero", "shelf", "footer", "old"] },
      { path: "/?page=2", kind: "home", components: ["hero"] },
      { path: "/", kind: "home", components: ["hero", "footer"], instances: { hero: 2 } },
      { path: "/p", kind: "pdp", components: ["shelf"] },
    ],
  }) as unknown as MigrationPlan;

const side = (over: Partial<HeatmapSide> = {}): HeatmapSide => ({
  selector: "s",
  matches: 1,
  rect: { x: 0, y: 0, width: 300, height: 300 },
  screenshot: "/tmp/x.png",
  imageHosts: [],
  devicePixelRatio: 1,
  fontsStatus: "loaded",
  horizontalOverflow: null,
  ...over,
});

const res = (over: Partial<HeatmapViewportResult>): HeatmapViewportResult => ({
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
  heatmapPath: "/tmp/diff.png",
  ...over,
});

describe("selection", () => {
  const order = ["never-verified", "touched", "rotation"] as const;

  it("orders never-verified, then touched, then rotation (oldest first)", () => {
    const { targets } = selectTargets(mkPlan(), {
      order: [...order],
      touched: ["src/sections/Old.tsx"],
    });
    expect(targets.map((t) => t.component.name)).toEqual(["hero", "shelf", "old", "footer"]);
    // `orphan` is on no page in the fixture and must not appear: see unauditable.
  });

  it("reports what it cannot place instead of dropping it, and does not spend the limit on it", () => {
    const sel = selectTargets(mkPlan(), { order: [...order], limit: 2 });
    expect(sel.unauditable.map((u) => u.name).sort()).toEqual(["ghost", "orphan"]);
    expect(sel.targets).toHaveLength(2);
  });

  it("honours --order and --only", () => {
    const t = selectTargets(mkPlan(), { order: ["rotation"], only: ["Footer", "old"] }).targets;
    expect(t.map((x) => x.component.name)).toEqual(["old", "footer"]);
  });

  it("picks the single-instance, query-free, shortest page", () => {
    const plan = mkPlan();
    // "/" has hero twice; "/?page=2" has a query; so the long clean route wins.
    expect(pickPage(plan, plan.components[0] as PlanComponent)?.path).toBe("/long/path/here");
  });

  it("locates by the stable section marker on both sides", () => {
    expect(locate(comp("hero"))).toEqual({
      prod: '[data-manifest-key="site/sections/hero.tsx"]',
      cand: '[data-manifest-key="site/sections/hero.tsx"]',
    });
    expect(locate(comp("g", { liveType: undefined, selector: null }))).toBeNull();
  });

  it("the fixture exercises something (floor)", () => {
    expect(selectTargets(mkPlan(), { order: [...order] }).targets.length).toBeGreaterThan(3);
  });
});

describe("planAuditCommand", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir("plan-audit-");
    savePlan(tmp.path, mkPlan());
    console.log = () => undefined;
  });
  afterEach(() => {
    console.log = log;
    tmp.cleanup();
  });

  const run = (compare: Comparer, extra: Record<string, unknown> = {}) =>
    planAuditCommand(
      {
        prod: "https://prod.test",
        cand: "http://cand.test",
        dir: tmp.path,
        viewports: "desktop",
        ...extra,
      },
      { compare },
    );
  const log = console.log;

  it("records identical, differs and inconclusive through the verify path", async () => {
    const compare: Comparer = async (_b: Browser, a) => {
      if (a.prefix.includes("hero"))
        return res({ verdict: "differs", diffPixels: 90, pctDiff: 3.2 });
      if (a.prefix.includes("shelf")) {
        // element missing on cand: the real judgePair decides, not a stub
        return judgePair({
          spec: { label: "desktop", viewport: "desktop", size: null },
          paths: { prod: "p", cand: "c" } as never,
          prod: side(),
          cand: side({ matches: 0, rect: null, screenshot: null }),
          prodRepeatScreenshot: null,
        });
      }
      return res({});
    };
    const code = await run(compare, { only: ["hero", "shelf", "footer"] });
    expect(code).toBe(1);
    const p = loadPlan(tmp.path) as MigrationPlan;
    const v = (n: string) => p.components.find((c) => c.name === n)?.verified;
    expect(v("hero")).toMatchObject({
      verdict: "fail",
      page: "/long/path/here",
      viewport: "desktop",
      diffPct: 3.2,
      against: "prod",
    });
    expect(v("shelf")?.verdict).toBe("inconclusive");
    expect(v("shelf")?.diffPct).toBeNull();
    expect(v("footer")).toMatchObject({
      verdict: "pass",
      evidence: ["/tmp/diff.png", "/tmp/x.png"],
    });
  });

  it("never records identical when no pixel count was produced", async () => {
    const code = await run(
      async () => res({ verdict: "identical", pctDiff: null, diffPixels: null }),
      { only: ["hero"] },
    );
    expect(code).toBe(2);
    expect(loadPlan(tmp.path)?.components[0]?.verified?.verdict).toBe("inconclusive");
  });

  it("an empty selection is not a pass", async () => {
    expect(await run(async () => res({}), { only: ["nonexistent"] })).toBe(2);
  });

  it("resumes: components done in the run are skipped", async () => {
    const seen: string[] = [];
    const compare: Comparer = async (_b, a) => {
      seen.push(a.prefix);
      return res({});
    };
    await run(compare, { only: ["hero"] });
    seen.length = 0;
    await run(compare, { only: ["hero", "shelf"], resume: true });
    expect(seen.some((s) => s.includes("hero"))).toBe(false);
    expect(seen.some((s) => s.includes("shelf"))).toBe(true);
  });
});

describe("discoverEdges", () => {
  const html = (keys: string[]) =>
    keys.map((k) => `<section data-manifest-key="${k}"></section>`).join("");

  it("adds edges for edge-less components from one scan per page, and reports misses", async () => {
    const plan = mkPlan();
    plan.components.push(
      comp("lonely", { liveType: "site/sections/lonely.tsx" }),
      comp("absent", { liveType: "x/absent.tsx" }),
    );
    plan.components.push(comp("bysel", { liveType: undefined, selector: ".promo" }));
    const fetched: string[] = [];
    const r = await discoverEdges(
      plan,
      async (p) => {
        fetched.push(p);
        return p === "/p"
          ? `${html(["site/sections/lonely.tsx", "site/sections/lonely.tsx"])}<div class="promo"></div>`
          : null;
      },
      10,
    );
    expect(fetched).toHaveLength(plan.pages.length);
    expect(r.located.sort()).toEqual(["bysel", "lonely"]);
    expect(r.notFound).toContain("absent");
    const p = plan.pages.find((x) => x.path === "/p");
    expect(p?.components).toEqual(expect.arrayContaining(["shelf", "lonely", "bysel"]));
    expect(p?.instances).toEqual({ lonely: 2 });
    // existing edges untouched
    expect(plan.pages[0]?.components).toEqual(["hero", "shelf", "footer", "old"]);
  });

  it("a scan that fetched nothing locates nothing", async () => {
    const r = await discoverEdges(mkPlan(), async () => null, 10);
    expect(r.scanned).toBe(0);
    expect(r.located).toEqual([]);
  });
});
