import type { Browser } from "playwright";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type HeatmapSide,
  type HeatmapViewportResult,
  judgePair,
} from "../../src/commands/heatmap.ts";
import * as cheerio from "cheerio";
import {
  candSectionSelector,
  type DesignCompare,
  auditDesignNodes,
  designCompareWith,
  designViewport,
  splitNames,
  type Comparer,
  applyDerivedLiveTypes,
  collectTouchedRoutes,
  type PageIndex,
  folderOf,
  routesFromText,
  deriveLiveType,
  discoverEdges,
  findParents,
  recordInherited,
  locate,
  pickPage,
  planAuditCommand,
  selectScanPages,
  selectTargets,
} from "../../src/commands/plan-audit.ts";
import {
  type MigrationPlan,
  type PlanComponent,
  loadPlan,
  savePlan,
} from "../../src/migrate/plan.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { candidatePreset } from "../../src/commands/design.ts";
import { VIEWPORT_PRESETS } from "../../src/engine/browser.ts";
import { at, figKiwi, g, pi, solid, solidPng, zip } from "../design/fixture.ts";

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
    const loc = locate(comp("hero"));
    expect(loc?.prod).toBe('[data-manifest-key="site/sections/hero.tsx"]');
    expect(loc?.cand).toContain('[data-manifest-key="site/sections/hero.tsx"]');
    expect(loc?.cand).toContain('[data-section="hero"]');
    expect(locate(comp("g", { liveType: undefined, selector: null }))).toBeNull();
  });

  it("finds the cand section by either marker, exactly once (Next target, Deco target, both nested)", () => {
    const sel = candSectionSelector("site/sections/Blog/ArticleShelf.tsx");
    const count = (html: string) => cheerio.load(html)(sel).length;
    const cases = [
      '<div data-section="Blog/ArticleShelf"><p>x</p></div>', // Next target: data-section only
      '<section data-manifest-key="site/sections/Blog/ArticleShelf.tsx"><div>x</div></section>',
      '<section data-manifest-key="site/sections/Blog/ArticleShelf.tsx"><div data-section="Blog/ArticleShelf">x</div></section>',
      '<div data-section="Blog/ArticleShelf"><section data-manifest-key="site/sections/Blog/ArticleShelf.tsx">x</section></div>',
      '<section data-manifest-key="site/sections/Blog/ArticleShelf.tsx" data-section="Blog/ArticleShelf">x</section>',
    ];
    expect(cases).toHaveLength(5);
    for (const html of cases) expect(count(html)).toBe(1);
    expect(count('<div data-section="Blog/Other">x</div>')).toBe(0);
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

  it("--page measures on that page, a global included, and reads no other page of prod", async () => {
    const plan = mkPlan();
    plan.components.push(comp("header", { scope: "global" }));
    savePlan(tmp.path, plan);
    const urls: string[] = [];
    const compare: Comparer = async (_b, a) => {
      urls.push(a.candUrl);
      return res({});
    };
    const never = async (): Promise<never> => {
      throw new Error("another page of prod was read");
    };
    const code = await planAuditCommand(
      {
        ...{ prod: "https://prod.test", cand: "http://cand.test", dir: tmp.path },
        ...{ viewports: "desktop", page: "/p", only: ["shelf", "header", "hero"] },
      },
      { compare, fetchHtml: never, renderHtml: never, sitemapPaths: never },
    );
    expect(code).toBe(0);
    expect(urls).toEqual(["http://cand.test/p", "http://cand.test/p"]);
    const verdicts = loadPlan(tmp.path)?.components.map((c) => [c.name, c.verified?.page]);
    expect(verdicts).toContainEqual(["header", "/p"]);
    // `hero` is not on /p: not measured somewhere else in its place.
    expect(verdicts).toContainEqual(["hero", undefined]);
  });

  it("--page stops when the candidate does not answer it, and leaves every verdict as it was", async () => {
    let calls = 0;
    const down: Comparer = async () => {
      calls++;
      return res({ verdict: "inconclusive", cand: side({ failed: "connection refused" }) });
    };
    const o = { page: "/long/path/here", parallel: 1 };
    expect(await run(down, o)).toBe(2);
    expect(calls).toBe(1);
    expect(loadPlan(tmp.path)?.components).toEqual(mkPlan().components);
    // False positive: a candidate that answers, without the element, is still a reading of that component.
    const without: Comparer = async () =>
      res({ verdict: "inconclusive", reason: "cand matched 0", cand: side({ matches: 0 }) });
    await run(without, { ...o, only: ["hero"] });
    expect(loadPlan(tmp.path)?.components[0]?.verified?.verdict).toBe("inconclusive");
  });

  it("keeps what others wrote in the plan while it measured: a page's lease, a decision", async () => {
    const claim = { by: "loop", token: "t", at: "2026-01-01", heartbeatAt: "2026-01-02" };
    const compare: Comparer = async () => {
      const now = loadPlan(tmp.path) as MigrationPlan;
      Object.assign(now.pages[0] as object, { claim });
      (now.components[3] as PlanComponent).status = "as-is";
      savePlan(tmp.path, now);
      return res({});
    };
    expect(await run(compare, { only: ["hero"] })).toBe(0);
    const after = loadPlan(tmp.path) as MigrationPlan;
    expect(after.components[0]?.verified?.verdict).toBe("pass");
    expect(after.pages[0]?.claim).toMatchObject(claim);
    expect(after.components[3]?.status).toBe("as-is");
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

describe("scan widening", () => {
  const many = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `/${prefix}-${i}/p`);
  it("is bounded, deduped, tiered, and mixes page kinds", () => {
    const r = selectScanPages(
      { plan: ["/", "/a"], golden: ["/a", "/g"], sitemap: [...many("prod", 100), ...many("cat", 100).map((p) => p.replace("/p", ""))] },
      40,
    );
    expect(r.paths).toHaveLength(40);
    expect(new Set(r.paths).size).toBe(40);
    expect(r.from).toEqual({ plan: 2, golden: 1, sitemap: 37 });
    expect(r.paths.slice(0, 3)).toEqual(["/", "/a", "/g"]);
    // not 37 product pages in a row: kinds are interleaved
    expect(r.paths.slice(3, 7).some((p) => p.endsWith("/p"))).toBe(true);
    expect(r.paths.slice(3, 7).some((p) => !p.endsWith("/p"))).toBe(true);
  });
  it("a big plan leaves room for the other tiers (40% quota); alone it still fills the bound", () => {
    const r = selectScanPages({ plan: many("x", 90), golden: ["/g"], sitemap: many("s", 90) }, 40);
    expect(r.paths).toHaveLength(40);
    expect(r.from).toMatchObject({ plan: 16, golden: 1, sitemap: 23 });
  });
  it("a plan larger than the bound still stops at the bound; empty inputs scan nothing", () => {
    expect(selectScanPages({ plan: many("x", 90), golden: [], sitemap: [] }, 40).paths).toHaveLength(40);
    expect(selectScanPages({ plan: [], golden: [], sitemap: [] }, 40).paths).toEqual([]);
  });
  it("a sitemap-only page locates a component without adding a page to the plan", async () => {
    const plan = mkPlan();
    plan.components.push(comp("lonely", { liveType: "site/sections/lonely.tsx" }));
    const n = plan.pages.length;
    const r = await discoverEdges(
      plan,
      async (p) => (p === "/extra" ? '<i data-manifest-key="site/sections/lonely.tsx"></i>' : "<p></p>"),
      ["/extra"],
    );
    expect(plan.pages).toHaveLength(n);
    expect(r.located).toEqual(["lonely"]);
    expect(r.extraPages).toEqual([expect.objectContaining({ path: "/extra", components: ["lonely"] })]);
    expect(selectTargets(plan, { order: ["never-verified"], only: ["lonely"], extraPages: r.extraPages }).targets).toHaveLength(1);
  });
  it("the page index spares a second fetch, and refetches on a stale entry", async () => {
    const plan = mkPlan();
    plan.components.push(comp("lonely", { liveType: "site/sections/lonely.tsx" }));
    let fetches = 0;
    const f = async () => {
      fetches++;
      return '<i data-manifest-key="site/sections/lonely.tsx"></i>';
    };
    const index = {};
    const t0 = Date.parse("2026-11-18T00:00:00Z");
    await discoverEdges(structuredClone(plan), f, ["/x"], index, t0);
    const second = await discoverEdges(structuredClone(plan), f, ["/x"], index, t0 + 3600_000);
    expect(fetches).toBe(1);
    expect(second).toMatchObject({ fromCache: 1, scanned: 1, located: ["lonely"] });
    await discoverEdges(structuredClone(plan), f, ["/x"], index, t0 + 48 * 3600_000);
    expect(fetches).toBe(2);
  });
});

describe("derived section keys", () => {
  const bare = (name: string, file: string | null): PlanComponent =>
    comp(name, { file, selector: null, liveType: undefined });

  it("derives the manifest key from source and target paths, sections only", () => {
    expect(deriveLiveType("sections/Redesign/Header.tsx")).toBe("site/sections/Redesign/Header.tsx");
    expect(deriveLiveType("src/sections/Redesign/Header.tsx")).toBe(
      "site/sections/Redesign/Header.tsx",
    );
    expect(deriveLiveType("components/ui/Button.tsx")).toBeNull();
    expect(deriveLiveType("sections/readme.md")).toBeNull();
    expect(deriveLiveType(null)).toBeNull();
  });

  it("labels the provenance and leaves rows with a type or selector alone", () => {
    const plan = {
      components: [
        bare("a", "sections/A.tsx"),
        comp("b", { file: "sections/B.tsx" }),
        comp("c", { file: "sections/C.tsx", liveType: undefined, selector: "#c" }),
      ],
    } as unknown as MigrationPlan;
    expect(applyDerivedLiveTypes(plan)).toEqual(["a"]);
    expect(plan.components[0]).toMatchObject({
      liveType: "site/sections/A.tsx",
      liveTypeSource: "derived-from-file",
    });
    expect(plan.components[1]?.liveTypeSource).toBeUndefined();
    expect(plan.components[2]?.liveType).toBeUndefined();
  });

  it("false positive: a derived key absent from the page is not-found, never audited as identical", async () => {
    const plan = {
      url: "",
      timestamp: "",
      source: { kind: "x", label: "x", dir: null },
      components: [bare("ghost", "sections/Ghost.tsx")],
      pages: [{ path: "/", kind: "home", components: [] }],
    } as unknown as MigrationPlan;
    applyDerivedLiveTypes(plan);
    const d = await discoverEdges(
      plan,
      async () => '<div data-manifest-key="site/sections/Other.tsx"></div>',
      5,
    );
    expect(d.notFound).toEqual(["ghost"]);
    const sel = selectTargets(plan, { order: ["never-verified"] });
    expect(sel.targets).toEqual([]);
    expect(sel.unauditable[0]?.why).toMatch(/^not-found: derived key/);
  });

  it("a plain component inherits its parent's reading, labelled, never as a pass", () => {
    const parent = comp("header", {
      file: "sections/Header.tsx",
      verified: { at: "2026-02-01", verdict: "pass", against: "prod", page: "/" },
    });
    const plain = bare("logo", "components/Logo.tsx");
    const plan = { components: [parent, plain] } as unknown as MigrationPlan;
    const parents = findParents(plan, {
      "sections/Header.tsx": ["components/Nav.tsx"],
      "components/Nav.tsx": ["components/Logo.tsx"],
    });
    expect(parents.get("logo")).toBe("header");
    expect(recordInherited(plan, parents, "2026-01-01", "2026-02-02")).toEqual(["logo"]);
    expect(plain.verified).toMatchObject({
      verdict: "inherited",
      inheritedFrom: { component: "header", verdict: "identical" },
    });
    // A parent not measured by this run lends nothing.
    parent.verified = { at: "2025-01-01", verdict: "pass", against: "prod", page: "/" };
    plain.verified = null;
    expect(recordInherited(plan, parents, "2026-01-01", "x")).toEqual([]);
    expect(plain.verified).toBeNull();
  });

  it("no importing section recorded: stays not-locatable", () => {
    const plan = { components: [bare("orphan", "components/O.tsx")] } as unknown as MigrationPlan;
    expect(findParents(plan, { "components/X.tsx": ["components/O.tsx"] }).size).toBe(0);
    expect(selectTargets(plan, { order: ["never-verified"] }).unauditable[0]?.why).toMatch(
      /^not-locatable/,
    );
  });
});

describe("rendered scan", () => {
  const tag = (k: string) => `<section data-manifest-key="${k}"></section>`;
  const planWith = (...names: string[]) => {
    const plan = mkPlan();
    plan.components.push(...names.map((n) => comp(n, { liveType: `site/sections/Redesign/${n}.tsx` })));
    return plan;
  };

  it("a section present only after the scroll is located as rendered-only", async () => {
    const r = await discoverEdges(
      planWith("Lazy", "Eager", "Nowhere"),
      async () => tag("site/sections/Redesign/Eager.tsx"),
      ["/lp"],
      {},
      Date.now(),
      {
        renderHtml: async () =>
          tag("site/sections/Redesign/Eager.tsx") + tag("site/sections/Redesign/Lazy.tsx"),
      },
    );
    expect(r.locatedServer).toEqual(["Eager"]);
    expect(r.locatedRenderedOnly).toEqual(["Lazy"]);
    expect(r.notFound).toContain("Nowhere");
    expect(r.notFound).not.toContain("Lazy");
    expect(r.extraPages[0]?.components).toEqual(expect.arrayContaining(["Eager", "Lazy"]));
  });

  it("without a renderer the same page leaves the deferred section unseen", async () => {
    const r = await discoverEdges(planWith("Lazy"), async () => "<p></p>", ["/lp"]);
    expect(r.notFound).toContain("Lazy");
  });

  it("a page that fails to render is unreadable, never indexed as empty, and retried", async () => {
    const plan = planWith("Lazy");
    const index: PageIndex = {};
    let renders = 0;
    const go = () =>
      discoverEdges(structuredClone(plan), async () => "<p></p>", ["/boom"], index, Date.now(), {
        renderHtml: async () => {
          renders++;
          return renders === 1 ? null : tag("site/sections/Redesign/Lazy.tsx");
        },
      });
    const first = await go();
    expect(first.unreadable).toEqual(["/boom"]);
    // the server read still stands, but nothing says the rendered page held no sections
    expect(index["/boom"]?.rkeys).toBeUndefined();
    const second = await go();
    expect(renders).toBe(2);
    expect(second).toMatchObject({ unreadable: [], fromCache: 0, locatedRenderedOnly: ["Lazy"] });
  });

  it("a page unreadable on both sides is not scanned at all", async () => {
    const r = await discoverEdges(planWith("Lazy"), async () => null, ["/x"], {}, Date.now(), {
      renderHtml: async () => null,
    });
    expect(r).toMatchObject({ scanned: 0, unreadable: ["/x"], located: [] });
  });

  it("stops starting pages at the deadline and says how many were left", async () => {
    const r = await discoverEdges(planWith("Lazy"), async () => "<p></p>", ["/a", "/b", "/c"], {}, Date.now(), {
      deadline: Date.now() - 1,
    });
    expect(r).toMatchObject({ scanned: 0, notStarted: 3 });
  });

  it("a cache entry from a server-only run does not satisfy a rendered scan", async () => {
    const index = {};
    const plan = planWith("Lazy");
    await discoverEdges(plan, async () => "<p></p>", ["/x"], index);
    let rendered = 0;
    await discoverEdges(plan, async () => "<p></p>", ["/x"], index, Date.now(), {
      renderHtml: async () => {
        rendered++;
        return "<p></p>";
      },
    });
    expect(rendered).toBe(1);
  });

  it("groups by the folder under sections/", () => {
    expect(folderOf(comp("A", { liveType: "site/sections/Redesign/Product/A.tsx" }))).toBe("Redesign");
    expect(folderOf(comp("B", { liveType: "site/sections/B.tsx" }))).toBe("(root)");
    expect(folderOf(comp("C", { liveType: undefined, file: "src/components/ui/C.tsx" }))).toBe("components");
  });
});

describe("routes the run touched", () => {
  it("reads routes from prose and rejects paths that are not routes", () => {
    const got = routesFromText(
      "fixed /landing-a and `/landing-b`, then /s?q=relogio. See src/sections/X.tsx, /Users/x/y, a/b, https://h.test/zzz, /ajuda/*, /.parity/rounds/1.md, /deco/invoke, 1/2",
    );
    expect(got).toEqual(["/landing-a", "/landing-b", "/s?q=relogio"]);
  });

  it("skips platform roots and static files, keeps pages with a dot in the slug", () => {
    const blocked = routesFromText(
      "/_v/private/graphql /_v/private /stores_geocoded.csv /api/x /_serverFn/a /deco/b /live/c /.well-known/x /a.json /b.xml /c.txt /d.pdf /e.png /f.js /g.css /h.js.map /i.woff2",
    );
    expect(blocked).toEqual([]);
    expect(routesFromText("see /relogio-1.5l and /colecao/v2.0/novo")).toEqual(["/relogio-1.5l", "/colecao/v2.0/novo"]);
  });

  it("collects events (newest first), round notes, qa/sweep json and the card queue", () => {
    const dir = makeTmpDir("touched-");
    try {
      writeFileSync(
        join(dir.path, "events.jsonl"),
        [
          JSON.stringify({ type: "phase-change", data: { page: "/old-lp, then /trend" } }),
          "{ torn",
          JSON.stringify({ page: "none — all closed" }),
          JSON.stringify({ page: "/landing-a" }),
        ].join("\n"),
      );
      mkdirSync(join(dir.path, "rounds"));
      writeFileSync(join(dir.path, "rounds", "4.md"), "**Merged:** #22 /landing-a duplicate-path, /landing-c fixed");
      mkdirSync(join(dir.path, "qa"));
      writeFileSync(join(dir.path, "qa", "sweep-r6.json"), JSON.stringify({ issues: [{ page: "/landing-d" }] }));
      writeFileSync(
        join(dir.path, "cms-sweep-plan.json"),
        JSON.stringify({ groups: [{ routes: [{ path: "/relogio/feminino" }] }] }),
      );
      writeFileSync(join(dir.path, "migration.json"), JSON.stringify({ queue: [{ card: "home /black-friday shelf" }] }));
      const r = collectTouchedRoutes(dir.path);
      expect(r.events).toEqual(["/landing-a", "/old-lp", "/trend"]);
      expect(r.sweeps).toEqual(
        expect.arrayContaining(["/landing-a", "/landing-c", "/landing-d", "/relogio/feminino"]),
      );
      expect(r.cards).toEqual(["/black-friday"]);
    } finally {
      dir.cleanup();
    }
  });

  it("an empty run directory yields no routes, not an error", () => {
    const dir = makeTmpDir("touched-empty-");
    try {
      expect(collectTouchedRoutes(dir.path)).toEqual({ events: [], sweeps: [], cards: [] });
    } finally {
      dir.cleanup();
    }
  });

  it("tiers join the scan in order with per-source counts, deduped, within the bound", () => {
    const r = selectScanPages(
      { plan: ["/"], golden: ["/g"], events: ["/landing-a", "/"], sweeps: ["/landing-a", "/cms-a"], cards: [], sitemap: ["/s1", "/s2"] },
      5,
    );
    expect(r.paths).toEqual(["/", "/g", "/landing-a", "/cms-a", "/s1"]);
    expect(r.from).toEqual({ plan: 1, golden: 1, events: 1, sweeps: 1, cards: 0, sitemap: 1 });
  });

  it("a touched route outside the plan and sitemap is scanned and its section located", async () => {
    const tmp = makeTmpDir("plan-audit-touched-");
    const log = console.log;
    try {
      const plan = mkPlan();
      plan.components.push(comp("Campaign", { liveType: "site/sections/Redesign/Campaign.tsx" }));
      savePlan(tmp.path, plan);
      writeFileSync(join(tmp.path, "events.jsonl"), JSON.stringify({ page: "/landing-a" }));
      console.log = () => undefined;
      let out = "";
      console.log = (x: string) => {
        out += x;
      };
      const rendered: string[] = [];
      await planAuditCommand(
        { prod: "https://prod.test", cand: "http://cand.test", dir: tmp.path, viewports: "desktop", only: ["Campaign"], json: true },
        {
          sitemapPaths: async () => [],
          fetchHtml: async () => "<p></p>",
          renderHtml: async (p) => {
            rendered.push(p);
            return p === "/landing-a" ? '<i data-manifest-key="site/sections/Redesign/Campaign.tsx"></i>' : "<p></p>";
          },
          compare: async () => res({}),
        },
      );
      expect(rendered).toContain("/landing-a");
      const j = JSON.parse(out);
      expect(j).toMatchObject({ locatedRenderedOnly: 1, audited: 1 });
      expect(j.scanFrom.events).toBe(1);
      expect(j.locatedByFolder.renderedOnly).toEqual({ Redesign: ["Campaign"] });
    } finally {
      console.log = log;
      tmp.cleanup();
    }
  });
});

describe("design nodes", () => {
  const ok = (over: object = {}) => ({
    verdict: "identical" as const,
    compared: 5000,
    width: 100,
    height: 50,
    diff: 0,
    edge: 3,
    real: 0,
    edgeText: 0,
    realText: 0,
    pct: 0,
    ...over,
  });
  const designed = (names: string[]): MigrationPlan => {
    const plan = mkPlan();
    for (const c of plan.components)
      if (names.includes(c.name))
        c.reference = { url: "", selector: null, note: "from the design", designNode: { file: "/d/source.fig", nodeId: "1:2" } };
    return plan;
  };
  const o = { cand: "http://cand.test", outDir: "/tmp/x", waitMs: 0 };

  it("maps approve's verdicts through, and inconclusive stays inconclusive", async () => {
    const compare: DesignCompare = async (a) => {
      if (a.prefix.includes("hero")) return ok();
      if (a.prefix.includes("shelf")) return ok({ verdict: "differs", real: 40, pct: 0.8 });
      return ok({ verdict: "inconclusive", compared: 0, reason: "size mismatch: design 100x50 vs candidate 90x50" });
    };
    const { rows } = await auditDesignNodes(designed(["hero", "shelf", "footer"]), o, compare);
    expect(rows.map((r) => [r.name, r.verdict])).toEqual([
      ["hero", "identical"],
      ["shelf", "differs"],
      ["footer", "inconclusive"],
    ]);
    expect(rows[1]).toMatchObject({ diffPct: 0.8, reason: "40 real error px of 5000 compared" });
    expect(rows[2]?.reason).toContain("size mismatch");
    expect(rows[2]?.diffPct).toBeNull();
  });

  it("an identical verdict with nothing compared is not a pass", async () => {
    const { rows } = await auditDesignNodes(designed(["hero"]), o, async () => ok({ compared: 0 }));
    expect(rows[0]).toMatchObject({ verdict: "inconclusive", reason: "no pixels were compared" });
  });

  it("a throwing compare, a component on no page and one with no selector are inconclusive, not failures", async () => {
    const { rows: boom } = await auditDesignNodes(designed(["hero"]), o, async () => {
      throw new Error("no such .fig");
    });
    expect(boom[0]).toMatchObject({ verdict: "inconclusive", reason: "no such .fig" });
    const plan = designed(["ghost", "orphan"]);
    let called = 0;
    const { rows } = await auditDesignNodes(plan, o, async () => {
      called++;
      return ok();
    });
    expect(called).toBe(0);
    expect(rows.map((r) => r.verdict)).toEqual(["inconclusive", "inconclusive"]);
  });

  it("a design LINK is not diffed: only a structured node is judged", async () => {
    const plan = mkPlan();
    const hero = plan.components.find((c) => c.name === "hero") as PlanComponent;
    hero.reference = { url: "", selector: null, note: "n", design: "https://figma.example/file/abc" };
    let called = 0;
    const { rows } = await auditDesignNodes(plan, o, async () => {
      called++;
      return ok();
    });
    expect(rows).toEqual([]);
    expect(called).toBe(0);
  });

  it("a phone-width viewport opens with the mobile preset (UA, isMobile), a desktop one with desktop", () => {
    expect(candidatePreset(designViewport({ width: 390 }).width)).toBe("mobile");
    expect(candidatePreset(designViewport({ width: 1440 }).width)).toBe("desktop");
    expect(candidatePreset(designViewport(null).width)).toBe("desktop");
    expect(VIEWPORT_PRESETS.mobile).toMatchObject({ isMobile: true });
    expect(VIEWPORT_PRESETS.mobile.userAgent).not.toBe(VIEWPORT_PRESETS.desktop.userAgent);
  });

  it("--only splits on commas but keeps an escaped one inside a name", () => {
    expect(splitNames("hero,Header\\, mobile,shelf")).toEqual(["hero", "Header, mobile", "shelf"]);
  });

  it("a transparent node on a non-white page is judged over the page's colour, not over white", async () => {
    const tmp = makeTmpDir("plan-audit-bg-");
    try {
      // FRAME "Card" 40x20 with NO fill, a red 10x10 square at (5,5). The candidate page is beige.
      const file = join(tmp.path, "source.fig");
      writeFileSync(
        file,
        zip({
          "canvas.fig": figKiwi([
            { guid: g(0), type: "DOCUMENT" },
            { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "P" },
            { guid: g(2), parentIndex: pi(1, "a"), type: "FRAME", name: "Card", size: { x: 40, y: 20 }, transform: at(0, 0) },
            { guid: g(3), parentIndex: pi(2, "a"), type: "RECTANGLE", name: "Dot", size: { x: 10, y: 10 }, transform: at(5, 5), fillPaints: [solid(1, 0, 0)] },
          ]),
        }),
      );
      const beige: [number, number, number, number] = [245, 235, 220, 255];
      const cand = solidPng(80, 40, (x, y) => (x >= 10 && x < 30 && y >= 10 && y < 30 ? [255, 0, 0, 255] : beige));
      const compare = designCompareWith(async (a) => {
        if (a.meta) a.meta.background = [245, 235, 220];
        writeFileSync(a.outPath, cand);
        return null;
      });
      const r = await compare({ file, nodeId: "0:2", candUrl: "http://cand.test/", selector: "#card", outDir: tmp.path, prefix: "bg", waitMs: 0 });
      expect(r.compared).toBeGreaterThan(0); // a floor: pixels were compared
      expect(r.verdict).toBe("identical");
      // The same pair judged over white (the old behaviour) is the false positive this prevents.
      const white = designCompareWith(async (a) => {
        writeFileSync(a.outPath, cand);
        return null;
      });
      expect((await white({ file, nodeId: "0:2", candUrl: "http://cand.test/", selector: "#card", outDir: tmp.path, prefix: "w", waitMs: 0 })).verdict).toBe("differs");
    } finally {
      tmp.cleanup();
    }
  });

  it("a design render with text that has no glyph data is inconclusive, naming it — never differs", async () => {
    const tmp = makeTmpDir("plan-audit-missing-");
    try {
      const file = join(tmp.path, "source.fig");
      writeFileSync(
        file,
        zip({
          "canvas.fig": figKiwi([
            { guid: g(0), type: "DOCUMENT" },
            { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "P" },
            { guid: g(2), parentIndex: pi(1, "a"), type: "FRAME", name: "Card", size: { x: 40, y: 20 }, transform: at(0, 0), fillPaints: [solid(1, 1, 1)] },
            { guid: g(3), parentIndex: pi(2, "a"), type: "TEXT", name: "Price", size: { x: 30, y: 10 }, transform: at(0, 0), textData: { characters: "R$ 10" }, fillPaints: [solid(0, 0, 0)] },
          ]),
        }),
      );
      let captured = 0;
      const compare = designCompareWith(async (a) => {
        captured++;
        writeFileSync(a.outPath, solidPng(80, 40, () => [255, 255, 255, 255]));
        return null;
      });
      const r = await compare({ file, nodeId: "0:2", candUrl: "http://cand.test/", selector: "#card", outDir: tmp.path, prefix: "m", waitMs: 0 });
      expect(r.verdict).toBe("inconclusive");
      expect(r.reason).toContain('text "Price" has no glyph data');
      expect(captured).toBe(0);
    } finally {
      tmp.cleanup();
    }
  });

  it("opens the candidate at the screen the node is drawn on, not at the node's own box", async () => {
    const tmp = makeTmpDir("plan-audit-vp-");
    try {
      // DOCUMENT > CANVAS > FRAME "desktop/home" 1440x3000 > FRAME "Card" 300x420 (+ a 390-wide mobile screen
      // with its own card, and a loose 300x420 component on the canvas: no screen at all).
      const fr = (id: number, parent: number, name: string, w: number, h: number, pos = "a") => ({
        guid: g(id),
        parentIndex: pi(parent, pos),
        type: "FRAME",
        name,
        size: { x: w, y: h },
        transform: at(0, 0),
        fillPaints: [solid(1, 1, 1)],
      });
      const file = join(tmp.path, "source.fig");
      writeFileSync(
        file,
        zip({
          "canvas.fig": figKiwi([
            { guid: g(0), type: "DOCUMENT" },
            { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "Pages" },
            fr(2, 1, "desktop/home", 1440, 3000, "a"),
            fr(3, 2, "Card", 300, 420),
            fr(4, 1, "mobile/home", 390, 2400, "b"),
            fr(5, 4, "Card", 300, 420),
            fr(6, 1, "Loose card", 300, 420, "c"),
          ]),
        }),
      );
      const seen: Array<[string, number, number]> = [];
      const compare = designCompareWith(async (a) => {
        seen.push([a.selector ?? "", a.width, a.height]);
        writeFileSync(a.outPath, solidPng(600, 840, () => [255, 255, 255, 255]));
        return null;
      });
      for (const nodeId of ["0:3", "0:5", "0:6"])
        await compare({ file, nodeId, candUrl: "http://cand.test/", selector: "#card", outDir: tmp.path, prefix: nodeId.replace(":", "_"), waitMs: 0 });
      expect(seen).toEqual([
        ["#card", 1440, 900], // the desktop screen's width, a screen's height — never 300x420
        ["#card", 390, 812],
        ["#card", 1440, 900], // no screen: desktop
      ]);
    } finally {
      tmp.cleanup();
    }
  });

  describe("through planAuditCommand", () => {
    let tmp: ReturnType<typeof makeTmpDir>;
    const log = console.log;
    beforeEach(() => {
      tmp = makeTmpDir("plan-audit-design-");
      console.log = () => undefined;
    });
    afterEach(() => {
      console.log = log;
      tmp.cleanup();
    });
    const run = (extra: Record<string, unknown>, deps: Parameters<typeof planAuditCommand>[1]) =>
      planAuditCommand({ cand: "http://cand.test", dir: tmp.path, viewports: "desktop", ...extra }, deps);

    it("needs no prod: records `against: design` and exits by the verdict", async () => {
      savePlan(tmp.path, designed(["hero"]));
      const code = await run({ only: ["hero"] }, { designCompare: async () => ok() });
      expect(code).toBe(0);
      const v = loadPlan(tmp.path)?.components.find((c) => c.name === "hero")?.verified;
      expect(v).toMatchObject({ verdict: "pass", against: "design", viewport: "design", diffPct: 0 });
      savePlan(tmp.path, designed(["hero"]));
      expect(await run({ only: ["hero"] }, { designCompare: async () => ok({ verdict: "differs", real: 9, pct: 0.2 }) })).toBe(1);
      expect(loadPlan(tmp.path)?.components.find((c) => c.name === "hero")?.verified?.verdict).toBe("fail");
    });

    it("an all-inconclusive design run exits 2 and records inconclusive", async () => {
      savePlan(tmp.path, designed(["hero"]));
      const code = await run(
        { only: ["hero"] },
        { designCompare: async () => ok({ verdict: "inconclusive", compared: 0, reason: "an image is empty" }) },
      );
      expect(code).toBe(2);
      expect(loadPlan(tmp.path)?.components.find((c) => c.name === "hero")?.verified).toMatchObject({
        verdict: "inconclusive",
        against: "design",
      });
    });

    it("no prod and no design node is an error, not an empty pass", async () => {
      savePlan(tmp.path, mkPlan());
      expect(await run({}, { designCompare: async () => ok() })).toBe(2);
    });

    it("--limit below the design rows: the deferred ones never reach the prod pass, and are counted", async () => {
      savePlan(tmp.path, designed(["hero", "shelf", "footer"]));
      const designSeen: string[] = [];
      const prodSeen: string[] = [];
      const out: string[] = [];
      console.log = (s: string) => void out.push(s);
      const code = await run(
        { prod: "https://prod.test", limit: 1, scanPages: 0, render: false, json: true },
        {
          sitemapPaths: async () => [],
          fetchHtml: async () => "<p></p>",
          designCompare: async (a) => {
            designSeen.push(a.prefix);
            return ok();
          },
          compare: async (_b, a) => {
            prodSeen.push(a.prefix);
            return res({});
          },
        },
      );
      expect(designSeen).toHaveLength(1);
      expect(prodSeen.length).toBeGreaterThan(0); // a floor: the prod pass did run
      for (const n of ["hero", "shelf", "footer"]) expect(prodSeen.some((p) => p.includes(n)), n).toBe(false);
      const j = JSON.parse(out.find((l) => l.startsWith("{")) as string);
      expect(j.designDeferred).toHaveLength(2);
      // Deferred rows keep whatever they had before the run: nothing was recorded against prod.
      const before = designed(["hero", "shelf", "footer"]);
      const plan = loadPlan(tmp.path);
      for (const name of j.designDeferred as string[])
        expect(plan?.components.find((c) => c.name === name)?.verified, name).toEqual(
          before.components.find((c) => c.name === name)?.verified,
        );
      // Everything measured was identical, but two design rows are owed a reading: not a pass.
      expect(code).toBe(2);
    });

    it("without --prod, design rows deferred by --limit keep the exit off 0 unless --only scoped them out", async () => {
      savePlan(tmp.path, designed(["hero", "shelf"]));
      expect(await run({ only: ["hero", "shelf"], limit: 1 }, { designCompare: async () => ok() })).toBe(2);
      savePlan(tmp.path, designed(["hero", "shelf"]));
      expect(await run({ only: ["hero"], limit: 1 }, { designCompare: async () => ok() })).toBe(0);
    });

    it("--max-minutes bounds the design rows: those not reached are deferred and the exit is 2", async () => {
      savePlan(tmp.path, designed(["hero", "shelf", "footer"]));
      const out: string[] = [];
      console.log = (s: string) => void out.push(s);
      let calls = 0;
      const code = await run(
        { only: ["hero", "shelf", "footer"], maxMinutes: 0.0005, json: true }, // 30 ms
        {
          designCompare: async () => {
            calls++;
            await new Promise((r) => setTimeout(r, 60));
            return ok();
          },
        },
      );
      expect(calls).toBe(1);
      const j = JSON.parse(out.find((l) => l.startsWith("{")) as string);
      expect(j.designDeferred).toHaveLength(2);
      expect(code).toBe(2);
    });

    it("--resume with --limit 1 walks past a design row that could not be placed (verified.page \"\")", async () => {
      // `orphan` is on no page: its row is recorded inconclusive with page "". It comes first.
      const plan = designed(["orphan", "hero", "shelf"]);
      plan.components.sort((a, b) => (a.name === "orphan" ? -1 : b.name === "orphan" ? 1 : 0));
      savePlan(tmp.path, plan);
      const compared: string[] = [];
      const deps = {
        designCompare: async (a: { prefix: string }) => {
          compared.push(a.prefix);
          return ok();
        },
      };
      const scope = { only: ["orphan", "hero", "shelf"], limit: 1 };
      await run(scope, deps);
      await run({ ...scope, resume: true }, deps);
      await run({ ...scope, resume: true }, deps);
      expect(compared.map((p) => p.replace("design-", ""))).toEqual(["hero", "shelf"]);
      const after = loadPlan(tmp.path);
      for (const n of ["orphan", "hero", "shelf"])
        expect(after?.components.find((c) => c.name === n)?.verified?.against, n).toBe("design");
    });

    it("a browser that fails to launch in a design-only run: rows are printed as inconclusive and the exit is 2", async () => {
      const file = join(tmp.path, "source.fig");
      writeFileSync(
        file,
        zip({
          "canvas.fig": figKiwi([
            { guid: g(0), type: "DOCUMENT" },
            { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "Pages" },
            { guid: g(2), parentIndex: pi(1, "a"), type: "FRAME", name: "Hero", size: { x: 40, y: 20 }, transform: at(0, 0), fillPaints: [solid(1, 1, 1)] },
          ]),
        }),
      );
      const plan = designed(["hero"]);
      (plan.components.find((c) => c.name === "hero") as PlanComponent).reference = {
        url: "",
        selector: null,
        note: "n",
        designNode: { file: "source.fig", nodeId: "0:2" },
      };
      savePlan(tmp.path, plan);
      const out: string[] = [];
      console.log = (s: string) => void out.push(s);
      let launches = 0;
      const code = await run(
        { only: ["hero"], json: true },
        {
          launchBrowser: async () => {
            launches++;
            throw new Error("chromium did not start");
          },
        },
      );
      expect(launches).toBe(1); // a floor: the real compare reached the browser
      expect(code).toBe(2);
      const j = JSON.parse(out.find((l) => l.startsWith("{")) as string);
      expect(j.rows).toHaveLength(1);
      expect(j.rows[0]).toMatchObject({ name: "hero", verdict: "inconclusive" });
      expect(j.rows[0].reason).toContain("chromium did not start");
    });

    it("without --prod, rows with no design node are reported as not measured and the run is no pass", async () => {
      savePlan(tmp.path, designed(["hero", "shelf"]));
      const out: string[] = [];
      console.log = (s: string) => void out.push(s);
      const code = await run({ json: true }, { designCompare: async () => ok() });
      const j = JSON.parse(out.find((l) => l.startsWith("{")) as string);
      expect(j.identical).toBe(2);
      // mkPlan has 6 components: 2 with a design node, 4 never compared.
      expect(j.notMeasured.sort()).toEqual(["footer", "ghost", "old", "orphan"]);
      expect(code).toBe(2);
      // Scoped to the design rows, the same verdicts are a pass.
      savePlan(tmp.path, designed(["hero", "shelf"]));
      expect(await run({ only: ["hero", "shelf"] }, { designCompare: async () => ok() })).toBe(0);
    });

    it("with prod, design components are skipped by the prod pass", async () => {
      savePlan(tmp.path, designed(["hero"]));
      const prodSeen: string[] = [];
      const code = await run(
        { prod: "https://prod.test", only: ["hero", "shelf"], scanPages: 0, render: false },
        {
          sitemapPaths: async () => [],
          fetchHtml: async () => "<p></p>",
          designCompare: async () => ok(),
          compare: async (_b, a) => {
            prodSeen.push(a.prefix);
            return res({});
          },
        },
      );
      expect(code).toBe(0);
      expect(prodSeen.some((p) => p.includes("hero"))).toBe(false);
      expect(prodSeen.some((p) => p.includes("shelf"))).toBe(true);
      const plan = loadPlan(tmp.path);
      expect(plan?.components.find((c) => c.name === "hero")?.verified?.against).toBe("design");
      expect(plan?.components.find((c) => c.name === "shelf")?.verified?.against).toBe("prod");
    });
  });
});
