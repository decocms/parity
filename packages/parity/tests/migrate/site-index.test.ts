import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { robotsAllows, sameSite, siteIndexCommand, siteIndexRemerge, siteIndexStop } from "../../src/commands/site-index.ts";
import { parseRobots } from "../../src/diff/robots.ts";
import {
  type MigrationPlan,
  type PlanComponent,
  loadPlan,
  savePlan,
} from "../../src/migrate/plan.ts";
import { measureComponents, planRows } from "../../src/migrate/progress.ts";
import {
  loadSiteIndex,
  mergeIndexIntoPlan,
  progressOf,
  selectorsOf,
  refresh as refreshForTest,
  saveSiteIndex,
  siteIndexSummary,
} from "../../src/migrate/site-index.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const comp = (name: string, over: Partial<PlanComponent> = {}): PlanComponent => ({
  name,
  role: "section",
  scope: "page",
  origin: "both",
  status: "pending",
  file: null,
  liveType: `site/sections/${name}.tsx`,
  verified: null,
  ...over,
});
const planOf = (components: PlanComponent[], pages: string[]): MigrationPlan =>
  ({
    url: "https://prod.test/",
    timestamp: "",
    source: { kind: "x", label: "x", dir: null },
    components,
    pages: pages.map((path) => ({ path, kind: "other", components: [] })),
  }) as unknown as MigrationPlan;

const sec = (...types: string[]) =>
  `<html>${types.map((t) => `<section data-manifest-key="site/sections/${t}.tsx"></section>`).join("")}</html>`;
const PAGES: Record<string, string[]> = {
  "/": ["Header", "Hero", "Footer"],
  "/a": ["Header", "Shelf", "Footer"],
  "/b": ["Header", "Footer"],
  "/c": ["Header", "Footer"],
};
const base = (dir: string, over: Record<string, unknown> = {}) => ({
  deps: {
    sitemapPaths: async () => Object.keys(PAGES),
    robots: async () => null,
    fetchHtml: async (p: string) => sec(...(PAGES[p] ?? [])),
    renderHtml: async (p: string) => (PAGES[p] ? sec(...PAGES[p]) : null),
    sleep: async () => undefined,
    ...over,
  },
  opts: { dir, prod: "https://prod.test", every: 1 },
});
const seed = (dir: string) =>
  savePlan(
    dir,
    planOf(
      [comp("Header"), comp("Hero"), comp("Shelf"), comp("Footer"), comp("Legacy")],
      ["/", "/a"],
    ),
  );

describe("site index", () => {
  it("maps components to pages, tags single-page reach, and lists legacy only once complete", async () => {
    const dir = makeTmpDir("si").path;
    seed(dir);
    const { opts, deps } = base(dir);
    expect(await siteIndexCommand(opts, deps)).toBe(0);
    const idx = loadSiteIndex(dir)!;
    expect(idx.complete).toBe(true);
    expect(idx.components.Header?.reach).toBe(4);
    expect(idx.components.Hero?.reach).toBe(1); // single-page
    expect(idx.components.Legacy?.reach).toBe(0);
    expect(idx.legacyCandidates).toEqual(["Legacy"]);
    const plan = loadPlan(dir)!;
    expect(plan.components.find((c) => c.name === "Hero")?.reach).toBe(1);
    // Edges are merged onto plan pages; pages the crawl found are added only as templates.
    expect(plan.pages.find((p) => p.path === "/a")?.components).toEqual([
      "Header",
      "Shelf",
      "Footer",
    ]);
    expect(plan.pages.slice(0, 2).map((p) => p.path)).toEqual(["/", "/a"]);
    expect(plan.pages.slice(2).every((p) => p.from === "site-index")).toBe(true);
    // The crawler decides nothing: the legacy row keeps its status.
    expect(plan.components.find((c) => c.name === "Legacy")?.status).toBe("pending");
    const events = readFileSync(join(dir, "events.jsonl"), "utf8");
    expect(events).toContain("index-progress");
    expect(events).toContain("index-complete");
  });

  it("a bounded crawl never produces legacy candidates", async () => {
    const dir = makeTmpDir("si").path;
    seed(dir);
    const { opts, deps } = base(dir);
    await siteIndexCommand({ ...opts, maxPages: 2 }, deps);
    const idx = loadSiteIndex(dir)!;
    expect(Object.keys(idx.pages)).toHaveLength(2);
    expect(idx.complete).toBe(false);
    expect(idx.legacyCandidates).toEqual([]);
    expect(idx.components.Legacy?.reach).toBe(0); // not seen yet, not "absent"
    expect(siteIndexSummary(dir)?.bounded).toBe(true);
  });

  it("resumes from disk and does not re-read finished pages", async () => {
    const dir = makeTmpDir("si").path;
    seed(dir);
    let stop = false;
    const reads: string[] = [];
    const { opts, deps } = base(dir, {
      renderHtml: async (p: string) => {
        reads.push(p);
        if (reads.length === 2) stop = true;
        return sec(...(PAGES[p] ?? []));
      },
      shouldStop: () => stop,
    });
    await siteIndexCommand(opts, deps);
    expect(loadSiteIndex(dir)?.complete).toBe(false);
    expect(Object.keys(loadSiteIndex(dir)!.pages)).toHaveLength(2);
    const again: string[] = [];
    await siteIndexCommand(opts, {
      ...base(dir).deps,
      renderHtml: async (p: string) => {
        again.push(p);
        return sec(...(PAGES[p] ?? []));
      },
    });
    expect(again).toHaveLength(2);
    expect(again.some((p) => reads.slice(0, 2).includes(p))).toBe(false);
    expect(loadSiteIndex(dir)?.complete).toBe(true);
  });

  it("honours the rate: starts are spaced by 60/rate seconds", async () => {
    const dir = makeTmpDir("si").path;
    seed(dir);
    let t = 1_000_000;
    const waits: number[] = [];
    const { opts, deps } = base(dir, {
      now: () => t,
      sleep: async (ms: number) => {
        waits.push(ms);
        t += ms;
      },
    });
    await siteIndexCommand({ ...opts, rate: 12 }, deps);
    // 4 pages, 5s apart: the first starts at once, the other three each wait 5s.
    expect(waits).toEqual([5000, 5000, 5000]);
  });

  it("an unreadable page is reported, never counted as the component being absent", async () => {
    const dir = makeTmpDir("si").path;
    seed(dir);
    const { opts, deps } = base(dir, {
      renderHtml: async (p: string) => (p === "/a" ? null : sec(...(PAGES[p] ?? []))),
    });
    await siteIndexCommand(opts, deps);
    const idx = loadSiteIndex(dir)!;
    expect(idx.pages["/a"]).toBeUndefined();
    expect(idx.unreadable["/a"]?.attempts).toBe(1);
    expect(idx.complete).toBe(false);
    expect(idx.legacyCandidates).toEqual([]);
    expect(idx.components.Shelf?.reach).toBe(0);
    expect(siteIndexSummary(dir)?.unreadable).toBe(1);
  });

  it("a robots-disallowed page is not fetched and keeps the crawl incomplete", async () => {
    const dir = makeTmpDir("si").path;
    seed(dir);
    const fetched: string[] = [];
    const { opts, deps } = base(dir, {
      robots: async () => parseRobots("User-agent: *\nDisallow: /a\n"),
      renderHtml: async (p: string) => {
        fetched.push(p);
        return sec(...(PAGES[p] ?? []));
      },
    });
    await siteIndexCommand(opts, deps);
    expect(fetched).not.toContain("/a");
    const idx = loadSiteIndex(dir)!;
    expect(idx.disallowed).toEqual(["/a"]);
    expect(idx.complete).toBe(false);
  });

  it("refuses a second crawler while one is alive; nothing to crawl is an error", async () => {
    const dir = makeTmpDir("si").path;
    seed(dir);
    const { opts, deps } = base(dir);
    await siteIndexCommand(opts, deps);
    const idx = loadSiteIndex(dir)!;
    idx.run = { pid: process.ppid, startedAt: "", heartbeat: "" };
    saveSiteIndex(dir, idx);
    expect(await siteIndexCommand(opts, deps)).toBe(3);
    const empty = makeTmpDir("si").path;
    expect(
      await siteIndexCommand({ ...opts, dir: empty }, { ...deps, sitemapPaths: async () => [] }),
    ).toBe(2);
    expect(existsSync(join(empty, "site-index.json"))).toBe(false);
  });
});

describe("v8 plan over a v7 prod (names changed, pages did not)", () => {
  // The plan after a framework upgrade: kebab block-map names, no declared type on most rows.
  const v8Plan = () =>
    planOf(
      [
        // a row the capture named by the page's own key (declared type, kebab name)
        comp("redesign-footer", { file: null, liveType: "site/sections/Redesign/Footer.tsx" }),
        // a source row by file only: its key is implied by the path
        comp("Hero", { liveType: undefined, file: "src/sections/Hero.tsx" }),
        // a renamed section: the block map keeps the v7 key as an alias
        comp("product-shelf", { liveType: undefined, file: "src/sections/Shelf.tsx", aliases: ["site/sections/Product/ProductShelf.tsx"] }),
        comp("Orphan", { liveType: undefined, file: "src/sections/Orphan.tsx" }),
        // nothing to look for: not a section, no selector
        comp("util", { liveType: undefined, file: "src/lib/util.ts" }),
      ],
      ["/", "/a"],
    );
  const pages: Record<string, string[]> = {
    "/": ["Redesign/Footer", "Hero"],
    "/a": ["Redesign/Footer", "Product/ProductShelf"],
  };
  const crawl = async (dir: string) =>
    siteIndexCommand(
      { dir, prod: "https://prod.test", every: 1 },
      {
        sitemapPaths: async () => Object.keys(pages),
        robots: async () => null,
        fetchHtml: async (p) => sec(...(pages[p] ?? [])),
        renderHtml: async (p) => sec(...(pages[p] ?? [])),
        sleep: async () => undefined,
      },
    );

  it("matches by declared type, alias and file-derived key; counts what it cannot look for", async () => {
    const dir = makeTmpDir("si").path;
    savePlan(dir, v8Plan());
    await crawl(dir);
    const idx = loadSiteIndex(dir)!;
    expect(idx.complete).toBe(true);
    expect(idx.components["redesign-footer"]?.reach).toBe(2);
    expect(idx.components.Hero?.reach).toBe(1);
    expect(idx.components["product-shelf"]?.reach).toBe(1);
    expect(idx.components.Orphan?.reach).toBe(0);
    const s = siteIndexSummary(dir)!;
    // Floor: the counts are out of the whole plan, and the unfindable row is not "located".
    expect(s.planned).toBe(5);
    expect(s).toMatchObject({ located: 3, unseen: 1, unlocatable: 1 });
    expect(idx.legacyCandidates).toEqual(["Orphan"]); // the unfindable row is never a legacy claim
    expect(loadPlan(dir)!.pages.find((p) => p.path === "/a")?.components).toEqual([
      "redesign-footer",
      "product-shelf",
    ]);
  });

  it("--remerge re-applies the index to a changed plan without crawling", async () => {
    const dir = makeTmpDir("si").path;
    // The crawl ran against a plan that could only find one row (the old behaviour's view).
    savePlan(dir, planOf([comp("redesign-footer", { file: null })], ["/", "/a"]));
    await crawl(dir);
    savePlan(dir, v8Plan());
    expect(siteIndexRemerge(dir)).toBe(0);
    const s = siteIndexSummary(dir)!;
    expect(s).toMatchObject({ planned: 5, located: 3, unseen: 1, unlocatable: 1 });
    expect(loadPlan(dir)!.components.find((c) => c.name === "Hero")?.reach).toBe(1);
  });

  it("--remerge refuses with no index", () => {
    const dir = makeTmpDir("si").path;
    savePlan(dir, v8Plan());
    expect(siteIndexRemerge(dir)).toBe(2);
  });
});

describe("discovered pages join the plan, one per template", () => {
  // 50 crawled pages in 4 templates: home, category (20, two section orders would split), search, product (28).
  const pagesOf = (): Record<string, string[]> => {
    const p: Record<string, string[]> = { "/": ["Header", "Hero", "Footer"], "/busca": ["Header", "Shelf", "Footer"] };
    for (let i = 0; i < 20; i++) p[`/cat-${i}`] = ["Header", "Shelf", "Hero", "Footer"];
    for (let i = 0; i < 28; i++) p[`/produto-${i}/p`] = ["Header", "Hero", "Shelf", "Footer"];
    return p;
  };
  const run = async (dir: string) => {
    const pages = pagesOf();
    await siteIndexCommand(
      { dir, prod: "https://prod.test", every: 5 },
      {
        sitemapPaths: async () => Object.keys(pages),
        robots: async () => null,
        fetchHtml: async (p) => sec(...(pages[p] ?? [])),
        renderHtml: async (p) => sec(...(pages[p] ?? [])),
        sleep: async () => undefined,
      },
    );
  };
  const seedPlan = (dir: string) => {
    const plan = planOf([comp("Header"), comp("Hero"), comp("Shelf"), comp("Footer")], ["/"]);
    (plan.pages[0] as { status: string; kind: string }).status = "done";
    (plan.pages[0] as { kind: string }).kind = "home";
    savePlan(dir, plan);
  };

  it("50 pages, 3 new templates: one plan page each, milestone kinds first, existing page untouched", async () => {
    const dir = makeTmpDir("si").path;
    seedPlan(dir);
    await run(dir);
    const pages = loadPlan(dir)!.pages;
    expect(Object.keys(pagesOf())).toHaveLength(50);
    expect(pages.map((p) => [p.path, p.kind])).toEqual([
      ["/", "home"],
      ["/cat-0", "plp"],
      ["/produto-0/p", "pdp"],
      ["/busca", "search"],
    ]);
    expect(pages[0]).toMatchObject({ status: "done" });
    expect(pages[0]?.from).toBeUndefined();
    expect(pages[1]).toMatchObject({ from: "site-index", templateInstances: 20, status: "pending" });
    expect(pages[1]?.samples).toEqual(["/cat-1", "/cat-2", "/cat-3"]);
    expect(pages[2]?.templateInstances).toBe(28);
    expect(pages[2]?.components).toEqual(["Header", "Hero", "Shelf", "Footer"]);
  });

  it("--remerge adds them without crawling, and a second one adds nothing", async () => {
    const dir = makeTmpDir("si").path;
    savePlan(dir, planOf([comp("Header")], ["/"]));
    await run(dir);
    seedPlan(dir); // the plan lost the discovered pages
    expect(siteIndexRemerge(dir)).toBe(0);
    const once = JSON.stringify(loadPlan(dir)!.pages);
    expect(loadPlan(dir)!.pages).toHaveLength(4);
    siteIndexRemerge(dir);
    expect(JSON.stringify(loadPlan(dir)!.pages)).toBe(once);
  });
});

describe("robots matching", () => {
  const r = parseRobots("User-agent: *\nDisallow: /cart\nDisallow: /*?q=\nAllow: /cart/public\n");
  it.each([
    ["/cart", false],
    ["/cart/public/x", true],
    ["/p/shoe?q=1", false],
    ["/p/shoe", true],
  ])("%s -> %s", (path, ok) => expect(robotsAllows(r, path)).toBe(ok));
  it("no robots allows", () => expect(robotsAllows(null, "/x")).toBe(true));
});

describe("progress inheritance", () => {
  it("a component reaching done lifts every page that uses it, through the merged edges", () => {
    const plan = planOf([comp("Header"), comp("Hero")], ["/", "/a", "/b"]);
    const sections = (...x: Array<[string, number]>) =>
      x.map(([n, c]) => ({ key: `site/sections/${n}.tsx`, n: c, where: "server" }));
    const idx = {
      components: { Header: { reach: 3, pages: [] }, Hero: { reach: 1, pages: [] } },
      pages: {
        "/": { kind: "home", scannedAt: "", sections: sections(["Header", 1], ["Hero", 1]) },
        "/a": { kind: "plp", scannedAt: "", sections: sections(["Header", 2]) },
        "/b": { kind: "plp", scannedAt: "", sections: sections(["Header", 1]) },
      },
    } as never;
    expect(mergeIndexIntoPlan(plan, idx)).toBe(true);
    expect(plan.pages[1]?.instances).toEqual({ Header: 2 });
    expect(mergeIndexIntoPlan(plan, idx)).toBe(false); // idempotent
    const pct = (path: string) => {
      const rows = planRows(plan as never);
      const mine = plan.pages.find((p) => p.path === path)?.components ?? [];
      return measureComponents(rows.filter((r) => mine.includes(r.name))).pct;
    };
    expect([pct("/"), pct("/a"), pct("/b")]).toEqual([0, 0, 0]);
    const header = plan.components[0] as PlanComponent;
    header.status = "done";
    header.verified = { at: "", verdict: "pass", against: "prod", page: "/" } as never;
    expect(pct("/a")).toBe(100); // every page with the Header moves
    expect(pct("/b")).toBe(100);
    expect(pct("/")).toBe(50); // Hero still open
  });
});

describe("templates are keyed on required sections, not the exact list", () => {
  const OPT = ["Banner", "SeoText", "Carousel", "Campaign"];
  const names = ["Header", "Footer", "Breadcrumb", "Grid", "Filters", ...OPT];
  const indexOf = (pages: Record<string, string[]>) =>
    ({
      version: 1,
      prod: "https://prod.test",
      startedAt: "",
      queue: Object.keys(pages),
      sitemapTotal: Object.keys(pages).length,
      disallowed: [],
      unreadable: {},
      complete: true,
      components: {},
      legacyCandidates: [],
      pages: Object.fromEntries(
        Object.entries(pages).map(([p, ts]) => [
          p,
          { kind: "plp", scannedAt: "", sections: ts.map((t) => ({ key: `site/sections/${t}.tsx`, n: 1, where: "server" })) },
        ]),
      ),
    }) as unknown as Parameters<typeof mergeIndexIntoPlan>[1];
  const plp = (i: number, withFilters = true) => [
    "Header",
    "Breadcrumb",
    ...(withFilters ? ["Filters"] : []),
    "Grid",
    // each optional section on ~25% of pages, in a pattern that yields many distinct lists
    ...OPT.filter((_, j) => (i >> j) % 4 === 0 || (i + j) % 5 === 0),
    "Footer",
  ];
  const build = () => {
    const pages: Record<string, string[]> = {};
    for (let i = 0; i < 57; i++) pages[`/cat-${i}`] = plp(i);
    for (let i = 0; i < 4; i++) pages[`/landing-${i}`] = plp(i, false);
    return pages;
  };
  const planWith = () => {
    const plan = planOf(names.map((n) => comp(n)), ["/"]);
    (plan.pages[0] as { kind: string; status: string }).kind = "home";
    (plan.pages[0] as { status: string }).status = "done";
    return plan;
  };

  it("57 varying PLPs fold to few templates; a no-filters layout stays apart; existing rows untouched", () => {
    const pages = build();
    const distinct = new Set(Object.values(pages).map((s) => s.join()));
    expect(distinct.size).toBeGreaterThan(8); // the old key would have made this many rows
    const plan = planWith();
    const before = JSON.stringify(plan.pages[0]);
    const idx = indexOf(pages);
    refreshForTest(idx, plan);
    mergeIndexIntoPlan(plan, idx);
    const added = plan.pages.filter((p) => p.from === "site-index");
    expect(added.length).toBeLessThanOrEqual(3);
    expect(added.length).toBe(2);
    const main = added.find((p) => p.components?.includes("Filters"));
    expect(main?.templateInstances).toBe(57);
    expect(main?.variants?.length).toBeGreaterThan(8);
    expect(main?.variants?.reduce((n, v) => n + v.instances, 0)).toBe(57);
    expect(added.find((p) => !p.components?.includes("Filters"))?.templateInstances).toBe(4);
    expect(JSON.stringify(plan.pages[0])).toBe(before);
  });

  it("re-merge drops stale pending site-index rows only, keeps human and advanced rows", () => {
    const idx = indexOf(build());
    const plan = planWith();
    plan.pages.push({ path: "/old-a", kind: "plp", status: "pending", template: "plp#deadbeef", from: "site-index" });
    plan.pages.push({ path: "/old-b", kind: "plp", status: "done", template: "plp#cafe0000", from: "site-index" });
    plan.pages.push({ path: "/human", kind: "plp", status: "pending" } as never);
    refreshForTest(idx, plan);
    mergeIndexIntoPlan(plan, idx);
    const paths = plan.pages.map((p) => p.path);
    expect(paths).not.toContain("/old-a");
    expect(paths).toContain("/old-b");
    expect(paths).toContain("/human");
    expect(plan.pages[0]?.path).toBe("/");
  });
});

describe("review fixes: duplicates, keys, ids, namespace, keyless, unlocated", () => {
  const idxOf = (pages: Record<string, string[]>) =>
    ({
      version: 1,
      prod: "https://prod.test",
      startedAt: "",
      queue: Object.keys(pages),
      sitemapTotal: Object.keys(pages).length,
      disallowed: [],
      unreadable: {},
      complete: true,
      components: {},
      legacyCandidates: [],
      pages: Object.fromEntries(
        Object.entries(pages).map(([p, ts]) => [
          p,
          { kind: "plp", scannedAt: "", sections: ts.map((t) => ({ key: t.includes(":") ? t : `site/sections/${t}.tsx`, n: 1, where: "server" })) },
        ]),
      ),
    }) as unknown as Parameters<typeof mergeIndexIntoPlan>[1];
  const PG = { "/c1": ["Header", "Grid"], "/c2": ["Header", "Grid"], "/c3": ["Header", "Grid"] };
  const plan0 = () => planOf([comp("Header"), comp("Grid")], ["/"]);
  const siRows = (p: MigrationPlan) => p.pages.filter((x) => x.from === "site-index");

  it("a plan page joining a template drops its pending site-index row (no duplicate)", () => {
    const plan = plan0();
    const idx = idxOf(PG);
    refreshForTest(idx, plan);
    mergeIndexIntoPlan(plan, idx);
    expect(siRows(plan)).toHaveLength(1); // floor: the row existed to be dropped
    plan.pages.push({ path: "/c2", kind: "plp", status: "pending", components: [] } as never);
    mergeIndexIntoPlan(plan, idx);
    expect(siRows(plan)).toHaveLength(0);
    expect(plan.pages.filter((p) => ["/c1", "/c2", "/c3"].includes(p.path)).map((p) => p.path)).toEqual(["/c2"]);
  });

  it("a selector still finds a component whose derived key is not on the page", () => {
    const plan = planOf([comp("Hero", { liveType: undefined, file: "src/sections/Hero.tsx", selector: ".hero" })], ["/"]);
    const idx = idxOf({ "/": ["sel:.hero"] });
    refreshForTest(idx, plan);
    expect(idx.components.Hero?.reach).toBe(1);
    expect(selectorsOf(plan)).toEqual([".hero"]);
    expect(idx.legacyCandidates).toEqual([]);
  });

  it("the template id survives a plan change, and an old-rule row is re-keyed by path", () => {
    const plan = plan0();
    const idx = idxOf(PG);
    refreshForTest(idx, plan);
    mergeIndexIntoPlan(plan, idx);
    const id = siRows(plan)[0]?.template;
    expect(id).toBeTruthy();
    plan.components.push(comp("Extra")); // a new plan row that matches nothing: ids must not move
    plan.pages[1]!.status = "done";
    refreshForTest(idx, plan);
    mergeIndexIntoPlan(plan, idx);
    expect(siRows(plan).map((p) => [p.template, p.status])).toEqual([[id, "done"]]);
    plan.pages[1]!.template = "plp#oldrule0"; // written by the names-hash rule
    mergeIndexIntoPlan(plan, idx);
    expect(siRows(plan).map((p) => [p.template, p.status])).toEqual([[id, "done"]]);
  });

  it("a template with no plan component located is not added, and is counted", () => {
    const plan = planOf([comp("Nothing")], ["/"]);
    const idx = idxOf(PG);
    refreshForTest(idx, plan);
    mergeIndexIntoPlan(plan, idx);
    expect(siRows(plan)).toEqual([]);
    expect(idx.unlocatedTemplates).toBe(1);
    expect(progressOf(idx).unlocatedTemplates).toBe(1);
  });

  it("unseen excludes keyless rows; the three counts add up to planned", () => {
    const plan = planOf([comp("Header"), comp("Orphan"), comp("util", { liveType: undefined, file: "src/lib/u.ts" })], ["/"]);
    const idx = idxOf(PG);
    refreshForTest(idx, plan);
    expect(progressOf(idx)).toMatchObject({ located: 1, unseen: 1, unlocatable: 1, planned: 3 });
  });
});

describe("resume keeps its pages", () => {
  const setup = async () => {
    const dir = makeTmpDir("si").path;
    seed(dir);
    const { opts, deps } = base(dir);
    await siteIndexCommand({ ...opts, maxPages: undefined }, deps);
    return { dir, opts, deps };
  };

  it("a trailing slash, or no --prod at all, is the same crawl; scanned pages survive", async () => {
    const { dir, opts, deps } = await setup();
    const idx = loadSiteIndex(dir)!;
    idx.prod = `${opts.prod.replace(/\/+$/, "")}/`;
    const before = Object.keys(idx.pages).length;
    expect(before).toBeGreaterThan(0);
    saveSiteIndex(dir, idx);
    const calls: string[] = [];
    const d = {
      ...deps,
      renderHtml: async (p: string) => {
        calls.push(p);
        return deps.renderHtml(p);
      },
    };
    expect(await siteIndexCommand({ ...opts, prod: undefined }, d)).toBe(0);
    expect(calls).toEqual([]);
    expect(Object.keys(loadSiteIndex(dir)!.pages)).toHaveLength(before);
  });

  it("no --prod and no state is an error, not a crawl", async () => {
    const dir = makeTmpDir("si").path;
    const { deps } = base(dir);
    expect(await siteIndexCommand({ dir, prod: undefined }, deps)).toBe(2);
  });

  it("a sitemap that grew merges into the queue", async () => {
    const { dir, opts, deps } = await setup();
    const done = Object.keys(loadSiteIndex(dir)!.pages);
    PAGES["/new"] = ["Header"];
    try {
      await siteIndexCommand(opts, { ...deps, sitemapPaths: async () => [...Object.keys(PAGES)] });
      const idx = loadSiteIndex(dir)!;
      expect(idx.queue).toContain("/new");
      expect(idx.pages["/new"]).toBeDefined();
      expect(Object.keys(idx.pages)).toEqual(expect.arrayContaining(done));
    } finally {
      delete PAGES["/new"];
    }
  });

  it("the live pid is on disk from the first moment, so --status sees it and a second start exits 3", async () => {
    const dir = makeTmpDir("si").path;
    seed(dir);
    const { opts, deps } = base(dir);
    let seen: ReturnType<typeof siteIndexSummary> = null;
    let second = -1;
    await siteIndexCommand(opts, {
      ...deps,
      renderHtml: async (p: string) => {
        seen ??= siteIndexSummary(dir);
        return deps.renderHtml(p);
      },
    });
    expect(seen).toMatchObject({ running: true, stuck: false });
    // A foreign live pid in the file: the second start must leave the file byte-identical.
    const idx = loadSiteIndex(dir)!;
    idx.run = { pid: process.ppid, startedAt: "", heartbeat: "" };
    saveSiteIndex(dir, idx);
    const bytes = readFileSync(join(dir, "site-index.json"), "utf8");
    second = await siteIndexCommand(opts, deps);
    expect(second).toBe(3);
    expect(readFileSync(join(dir, "site-index.json"), "utf8")).toBe(bytes);
  });

  it("a live crawler with an old heartbeat is stuck; a fresh one is not", async () => {
    const { dir } = await setup();
    const idx = loadSiteIndex(dir)!;
    idx.run = {
      pid: process.pid,
      startedAt: "",
      heartbeat: new Date(Date.now() - 40 * 60_000).toISOString(),
    };
    saveSiteIndex(dir, idx);
    expect(siteIndexSummary(dir)).toMatchObject({ running: true, stuck: true, stalledMin: 40 });
    idx.run.heartbeat = new Date().toISOString();
    saveSiteIndex(dir, idx);
    expect(siteIndexSummary(dir)?.stuck).toBe(false);
  });

  it("an unparseable or missing heartbeat falls back to startedAt, then to unknown; the limit scales with the flush gap", async () => {
    const { dir } = await setup();
    const idx = loadSiteIndex(dir)!;
    const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
    const put = (run: NonNullable<typeof idx.run>) => {
      idx.run = run;
      saveSiteIndex(dir, idx);
      return siteIndexSummary(dir);
    };
    expect(put({ pid: process.pid, startedAt: ago(40), heartbeat: "garbage" })).toMatchObject({ stuck: true, unknown: false });
    expect(put({ pid: process.pid, startedAt: "", heartbeat: "" })).toMatchObject({ stuck: null, unknown: true, stalledMin: null });
    // 40 min of silence is normal when a flush is 20 min apart (3 gaps = 60 min), stuck past that.
    expect(put({ pid: process.pid, startedAt: ago(0), heartbeat: ago(40), flushGapMs: 20 * 60_000 })).toMatchObject({ stuck: false });
    expect(put({ pid: process.pid, startedAt: ago(0), heartbeat: ago(70), flushGapMs: 20 * 60_000 })).toMatchObject({ stuck: true });
  });

  it("two starts: the lock is taken before any network I/O, a stale one is taken over", async () => {
    const dir = makeTmpDir("si").path;
    seed(dir);
    const { opts, deps } = base(dir);
    writeFileSync(join(dir, "site-index.lock"), JSON.stringify({ pid: process.ppid }));
    let touched = false;
    const robots = async () => {
      touched = true;
      return null;
    };
    expect(await siteIndexCommand(opts, { ...deps, robots })).toBe(3);
    expect(touched).toBe(false);
    expect(existsSync(join(dir, "site-index.json"))).toBe(false);
    // A dead pid's lock is stale.
    writeFileSync(join(dir, "site-index.lock"), JSON.stringify({ pid: 2 ** 22 + 12345 }));
    expect(await siteIndexCommand(opts, deps)).toBe(0);
    expect(existsSync(join(dir, "site-index.lock"))).toBe(false);
    // Release removes only our own lock: one that is someone else's by the time we finish stays.
    const theirs = JSON.stringify({ pid: process.ppid, token: "theirs" });
    const swap = async () => {
      writeFileSync(join(dir, "site-index.lock"), theirs);
      return null;
    };
    expect(await siteIndexCommand(opts, { ...deps, robots: swap })).toBe(0);
    expect(readFileSync(join(dir, "site-index.lock"), "utf8")).toBe(theirs);
  });

  it("sameSite folds case, default port, query, hash and slashes; a real mismatch is refused, pages kept", async () => {
    expect(sameSite("HTTPS://WWW.Prod.test:443/?a=1#x")).toBe("https://www.prod.test");
    expect(sameSite("https://prod.test///")).toBe(sameSite("https://prod.test"));
    expect(sameSite("not a url")).toBeNull();
    const { dir, opts, deps } = await setup();
    const bytes = readFileSync(join(dir, "site-index.json"), "utf8");
    expect(await siteIndexCommand({ ...opts, prod: "https://Prod.TEST:443/?utm=1" }, deps)).toBe(0);
    expect(await siteIndexCommand({ ...opts, prod: "https://other.test" }, deps)).toBe(2);
    expect(readFileSync(join(dir, "site-index.json"), "utf8")).toBe(bytes);
  });

  it("a bounded crawl stays bounded on a resume without the flag; --full lifts it", async () => {
    const dir = makeTmpDir("si").path;
    seed(dir);
    const { opts, deps } = base(dir);
    await siteIndexCommand({ ...opts, maxPages: 2 }, deps);
    expect(loadSiteIndex(dir)!).toMatchObject({ maxPages: 2 });
    expect(loadSiteIndex(dir)!.queue).toHaveLength(2);
    await siteIndexCommand(opts, deps);
    expect(loadSiteIndex(dir)!.queue).toHaveLength(2);
    expect(progressOf(loadSiteIndex(dir)!).scanned).toBe(2);
    await siteIndexCommand({ ...opts, full: true }, deps);
    const idx = loadSiteIndex(dir)!;
    expect(idx.maxPages).toBeUndefined();
    expect(idx.queue).toHaveLength(Object.keys(PAGES).length);
    expect(idx.complete).toBe(true);
  });
});

describe("--stop escalates", () => {
  const setup = () => {
    const dir = makeTmpDir("si").path;
    saveSiteIndex(dir, {
      version: 1, prod: "https://prod.test", startedAt: "", queue: [], sitemapTotal: 0, disallowed: [],
      pages: {}, unreadable: {}, complete: false, components: {}, legacyCandidates: [],
      run: { pid: 4242, startedAt: "", heartbeat: "" },
    });
    return dir;
  };
  it("SIGKILL only when SIGTERM was ignored past the grace", async () => {
    const sent: string[] = [];
    await siteIndexStop(setup(), { alive: () => true, kill: (_p, s) => void sent.push(s), sleep: async () => undefined, graceMs: 1000 });
    expect(sent).toEqual(["SIGTERM", "SIGKILL"]);
  });
  it("a crawler that exits on SIGTERM is not killed", async () => {
    const sent: string[] = [];
    let up = true;
    await siteIndexStop(setup(), { alive: () => up, kill: (_p, s) => { sent.push(s); up = false; }, sleep: async () => undefined });
    expect(sent).toEqual(["SIGTERM"]);
  });
});
