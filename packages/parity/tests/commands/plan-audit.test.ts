import type { Browser } from "playwright";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type HeatmapSide,
  type HeatmapViewportResult,
  judgePair,
} from "../../src/commands/heatmap.ts";
import {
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
      "fixed /centenario and `/stone`, then /s?q=relogio. See src/sections/X.tsx, /Users/x/y, a/b, https://h.test/zzz, /ajuda/*, /.parity/rounds/1.md, /deco/invoke, 1/2",
    );
    expect(got).toEqual(["/centenario", "/stone", "/s?q=relogio"]);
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
          JSON.stringify({ page: "/centenario" }),
        ].join("\n"),
      );
      mkdirSync(join(dir.path, "rounds"));
      writeFileSync(join(dir.path, "rounds", "4.md"), "**Merged:** #22 /centenario duplicate-path, /pulsetech fixed");
      mkdirSync(join(dir.path, "qa"));
      writeFileSync(join(dir.path, "qa", "sweep-r6.json"), JSON.stringify({ issues: [{ page: "/catalogo-coringa" }] }));
      writeFileSync(
        join(dir.path, "cms-sweep-plan.json"),
        JSON.stringify({ groups: [{ routes: [{ path: "/relogio/feminino" }] }] }),
      );
      writeFileSync(join(dir.path, "migration.json"), JSON.stringify({ queue: [{ card: "home /black-friday shelf" }] }));
      const r = collectTouchedRoutes(dir.path);
      expect(r.events).toEqual(["/centenario", "/old-lp", "/trend"]);
      expect(r.sweeps).toEqual(
        expect.arrayContaining(["/centenario", "/pulsetech", "/catalogo-coringa", "/relogio/feminino"]),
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
      { plan: ["/"], golden: ["/g"], events: ["/centenario", "/"], sweeps: ["/centenario", "/cms-a"], cards: [], sitemap: ["/s1", "/s2"] },
      5,
    );
    expect(r.paths).toEqual(["/", "/g", "/centenario", "/cms-a", "/s1"]);
    expect(r.from).toEqual({ plan: 1, golden: 1, events: 1, sweeps: 1, cards: 0, sitemap: 1 });
  });

  it("a touched route outside the plan and sitemap is scanned and its section located", async () => {
    const tmp = makeTmpDir("plan-audit-touched-");
    const log = console.log;
    try {
      const plan = mkPlan();
      plan.components.push(comp("Campaign", { liveType: "site/sections/Redesign/Campaign.tsx" }));
      savePlan(tmp.path, plan);
      writeFileSync(join(tmp.path, "events.jsonl"), JSON.stringify({ page: "/centenario" }));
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
            return p === "/centenario" ? '<i data-manifest-key="site/sections/Redesign/Campaign.tsx"></i>' : "<p></p>";
          },
          compare: async () => res({}),
        },
      );
      expect(rendered).toContain("/centenario");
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
