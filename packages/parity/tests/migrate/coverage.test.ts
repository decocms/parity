import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CoverageRun, coverageOf, loadCoverage } from "../../src/migrate/coverage.ts";
import { discoverRuns } from "../../src/storage/fs.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import type { MigrationPlan } from "../../src/migrate/plan.ts";
import type { SiteIndex } from "../../src/migrate/site-index.ts";

const PROD = "https://prod.example.com";

const plan = (pages: MigrationPlan["pages"], components: string[] = []) =>
  ({ url: PROD, pages, components: components.map((name) => ({ name })) }) as unknown as MigrationPlan;

const index = (queue: string[]) => ({ prod: PROD, queue }) as unknown as SiteIndex;

/** One run: `caps` is [side, viewport, path] per captured page. */
const run = (id: string, viewports: string[], caps: [string, string, string, number?][], prodUrl = PROD): CoverageRun => ({
  id,
  prodUrl,
  viewports,
  flowCaptures: caps.map(([side, viewport, path, status]) => ({
    side,
    viewport,
    pages: [{ url: `${side === "prod" ? PROD : "http://localhost:3000"}${path}`, status: status ?? 200 }],
  })),
});

describe("coverageOf", () => {
  const pages = ["/", "/c/shoes", "/p/sku-1", "/about", "/cart", "/blog"].map((path) => ({ path, kind: "other" }));

  it("counts covered / partial / unseen over the whole inventory", () => {
    const runs = [
      run("r1", ["desktop", "mobile"], [
        // both sides, both viewports: covered
        ["prod", "desktop", "/"], ["cand", "desktop", "/"], ["prod", "mobile", "/"], ["cand", "mobile", "/"],
        // both sides on one viewport of two: partial
        ["prod", "desktop", "/c/shoes"], ["cand", "desktop", "/c/shoes"],
        // one side only: partial
        ["prod", "desktop", "/p/sku-1"], ["prod", "mobile", "/p/sku-1"],
        // cand never answered (status 0): not a capture, so partial
        ["prod", "desktop", "/about"], ["cand", "desktop", "/about", 0],
      ]),
      // a later run closes /about with a trailing slash; sides are never paired across runs
      run("r2", ["desktop"], [["prod", "desktop", "/about/"], ["cand", "desktop", "/about/"], ["cand", "desktop", "/cart"]]),
      run("r3", ["desktop"], [["prod", "desktop", "/cart"]]),
      // another store sharing runs/: ignored
      run("other", ["desktop"], [["prod", "desktop", "/blog"], ["cand", "desktop", "/blog"]], "https://other.example.com"),
    ];
    const c = coverageOf(plan(pages), null, runs);
    expect(c.pages.total).toBe(6);
    expect(c.pages.rows.map((r) => [r.path, r.state])).toEqual([
      ["/", "covered"],
      ["/c/shoes", "partial"],
      ["/p/sku-1", "partial"],
      ["/about", "covered"],
      ["/cart", "partial"],
      ["/blog", "unseen"],
    ]);
    expect(c.pages).toMatchObject({ covered: 2, partial: 3, unseen: 1, waived: 0 });
    // why each partial is partial: the readiness detail and the cockpit list say it
    expect(c.pages.rows.map((r) => r.gap)).toEqual([undefined, { viewports: ["mobile"] }, { side: "prod" }, undefined, { side: "cand" }, undefined]);
    expect(c.runs).toBe(3);
    expect(c.inconclusive).toBe(false);
  });

  it("a template page is compared through any of its samples; components ride their pages", () => {
    const p = plan(
      [
        { path: "/p/a", kind: "pdp", samples: ["/p/b"], components: ["Gallery"] },
        { path: "/x", kind: "other", components: ["Footer"] },
      ],
      ["Gallery", "Footer", "Orphan"],
    );
    const c = coverageOf(p, null, [run("r", ["mobile"], [["prod", "mobile", "/p/b"], ["cand", "mobile", "/p/b"]])]);
    expect(c.pages.rows[0]).toEqual({ path: "/p/a", state: "covered", run: "r" });
    expect(c.components).toEqual({ total: 3, covered: 1, partial: 0, unseen: 2 });
  });

  it("site-index routes are counted literally and the unseen ones listed", () => {
    const queue = ["/", "/p/1", "/p/2", "/p/3"];
    const c = coverageOf(null, index(queue), [run("r", ["mobile"], [["prod", "mobile", "/"], ["cand", "mobile", "/"]])]);
    expect(c.routes?.total).toBe(queue.length);
    expect(c.routes).toMatchObject({ covered: 1, partial: 0, unseen: 3, unseenPaths: ["/p/1", "/p/2", "/p/3"] });
  });

  it("plan pages measured through pagePairs count, and a cand that answered another page does not", () => {
    const pair = (viewport: string, path: string, cand: string | null, match = true) => ({
      viewport,
      requested: { prod: path, cand: path },
      measured: { prod: `${PROD}${path}`, cand: cand && `http://localhost:3000${cand}` },
      match,
    });
    const r: CoverageRun = {
      id: "pages-run",
      prodUrl: PROD,
      viewports: ["desktop", "mobile"],
      // A `--pages` measurement: no flowCaptures for these pages at all, only the pairing.
      pagePairs: [
        pair("desktop", "/about", "/about"),
        pair("mobile", "/about", "/about"),
        pair("desktop", "/blog", "/blog"),
        pair("mobile", "/blog", null),
        pair("desktop", "/cart", "/", false),
        pair("mobile", "/cart", "/", false),
      ],
    };
    const c = coverageOf(plan(pages), null, [r]);
    const row = (p: string) => c.pages.rows.find((x) => x.path === p);
    expect(c.pages.rows).toHaveLength(6);
    expect(row("/about")?.state).toBe("covered");
    expect(row("/blog")?.state).toBe("partial");
    // the candidate redirected elsewhere: prod alone was measured for /cart
    expect(row("/cart")).toMatchObject({ state: "partial", gap: { side: "prod" } });
    expect(row("/")?.state).toBe("unseen");
  });

  it("an empty inventory is inconclusive, not 100%", () => {
    const runs = [run("r", ["mobile"], [["prod", "mobile", "/"], ["cand", "mobile", "/"]])];
    for (const c of [coverageOf(null, null, runs), coverageOf(plan([]), index([]), runs)]) {
      expect(c.inconclusive).toBe(true);
      expect(c.pages.total).toBe(0);
      expect(c.pages.covered).toBe(0);
    }
  });
});

describe("loadCoverage: where a migration's runs actually are", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  let output: string;
  const SHOP = "https://shop.example";
  const write = (p: string, v: unknown) => {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v));
  };
  /** A paired run report capturing `paths` on both sides, desktop. */
  const paired = (ts: string, paths: string[], over: Record<string, unknown> = {}) => ({
    id: ts,
    timestamp: ts,
    prodUrl: SHOP,
    candUrl: "http://localhost:3000",
    viewports: ["desktop"],
    verdict: { status: "pass", score: 95 },
    flowCaptures: ["prod", "cand"].map((side) => ({
      side,
      viewport: "desktop",
      pages: paths.map((p) => ({ url: `${side === "prod" ? SHOP : "http://localhost:3000"}${p}`, status: 200 })),
    })),
    ...over,
  });
  const PAGES = ["/", "/c/a", "/p/b", "/p/c", "/about", "/blog", "/sweep-only"];

  beforeEach(() => {
    tmp = makeTmpDir("coverage-walk-");
    dir = join(tmp.path, ".parity");
    output = join(tmp.path, "parity-output");
    write(join(dir, "migration-plan.json"), { url: SHOP, components: [], pages: PAGES.map((path) => ({ path, kind: "other" })) });
  });
  afterEach(() => tmp.cleanup());

  it("reads every layout the orchestrator writes, once each, and only this store's prod", () => {
    const r = join(dir, "runs");
    write(join(output, "runs", "2026-01-01T00-00-00-000Z", "report.json"), paired("2026-01-01T00:00:00.000Z", ["/"]));
    write(join(r, "round-1", "runs", "2026-01-02T00-00-00-000Z", "report.json"), paired("2026-01-02T00:00:00.000Z", ["/c/a"]));
    write(join(r, "round-2", "fix-a", "runs", "2026-01-03T00-00-00-000Z", "report.json"), paired("2026-01-03T00:00:00.000Z", ["/p/b"]));
    write(join(r, "2026-01-04T00-00-00-000Z", "report.json"), paired("2026-01-04T00:00:00.000Z", ["/p/c"]));
    // killed before the verdict was written: what it captured still counts
    write(join(r, "round-3", "runs", "2026-01-05T00-00-00-000Z", "report.json"), paired("2026-01-05T00:00:00.000Z", ["/about"], { verdict: undefined }));
    // the old site's preview standing in as "prod" for another comparison: not this store's prod
    write(join(r, "round-4", "runs", "2026-01-06T00-00-00-000Z", "report.json"), paired("2026-01-06T00:00:00.000Z", ["/blog"], { prodUrl: "https://preview.old-shop.example" }));
    // a sweep of prod: one site, every capture filed under cand, crawl pages at the top level
    write(join(r, "round-5", "runs", "2026-01-07T00-00-00-000Z", "report.json"), {
      runId: "2026-01-07T00-00-00-000Z",
      mode: "sweep",
      url: SHOP,
      timestamp: "2026-01-07T00:00:00.000Z",
      flowCaptures: [{ flow: "home", side: "cand", viewport: "desktop", pages: [{ url: `${SHOP}/sweep-only`, status: 200 }] }],
      pages: [{ url: `${SHOP}/sweep-only`, viewport: "desktop", status: 200 }],
    });
    write(join(r, "round-6", "runs", "2026-01-08T00-00-00-000Z", "report.json"), "{");
    // the same run duplicated under a second label: one run, not two
    write(join(r, "dup", "runs", "2026-01-01T00-00-00-000Z", "report.json"), paired("2026-01-01T00:00:00.000Z", ["/"]));
    // a run still in flight (no report yet): its payload is never walked into
    write(join(r, "round-7", "runs", "2026-01-09T00-00-00-000Z", "screenshots", "x", "report.json"), paired("2026-01-09T00:00:00.000Z", ["/blog"]));

    // floor first: the walk found every report on disk (8 distinct ids), newest first (the torn one,
    // with no timestamp to read, sorts last)
    const found = discoverRuns(dir, output);
    expect(found).toHaveLength(8);
    expect(found[0]?.id).toBe("2026-01-07T00-00-00-000Z");
    expect(found.filter((f) => f.id === "2026-01-01T00-00-00-000Z")).toHaveLength(1);

    const c = loadCoverage(dir, output);
    expect(c.runs).toBe(6); // 8 found − the other host − the torn one
    expect(c.sources).toEqual([
      { root: join(output, "runs"), reports: 1 },
      { root: r, reports: 5 },
    ]);
    expect(c.inconclusive).toBe(false);
    expect(Object.fromEntries(c.pages.rows.map((x) => [x.path, x.state]))).toEqual({
      "/": "covered",
      "/c/a": "covered",
      "/p/b": "covered",
      "/p/c": "covered",
      "/about": "covered",
      "/blog": "unseen",
      "/sweep-only": "partial",
    });
    // one side is partial, never covered — and it is the side the sweep actually measured
    expect(c.pages.rows.find((x) => x.path === "/sweep-only")?.gap).toEqual({ side: "prod" });
  });

  it("zero reports read is inconclusive and says where it looked, never 'every page unseen'", () => {
    // a run that exists, but against another host: still nothing compared for this store
    write(join(dir, "runs", "r", "runs", "2026-01-01T00-00-00-000Z", "report.json"), paired("2026-01-01T00:00:00.000Z", ["/"], { prodUrl: "https://other.example" }));
    expect(discoverRuns(dir, output)).toHaveLength(1);
    const c = loadCoverage(dir, output);
    expect(c.runs).toBe(0);
    expect(c.inconclusive).toBe(true);
    expect(c.sources).toEqual([
      { root: join(output, "runs"), reports: 0 },
      { root: join(dir, "runs"), reports: 0 },
    ]);
  });
});
