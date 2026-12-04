import { describe, expect, it } from "vitest";
import { type CoverageRun, coverageOf } from "../../src/migrate/coverage.ts";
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

  it("an empty inventory is inconclusive, not 100%", () => {
    const runs = [run("r", ["mobile"], [["prod", "mobile", "/"], ["cand", "mobile", "/"]])];
    for (const c of [coverageOf(null, null, runs), coverageOf(plan([]), index([]), runs)]) {
      expect(c.inconclusive).toBe(true);
      expect(c.pages.total).toBe(0);
      expect(c.pages.covered).toBe(0);
    }
  });
});
