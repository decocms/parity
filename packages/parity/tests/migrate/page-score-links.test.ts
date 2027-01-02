import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readiness } from "../../src/hub/readiness.ts";
import type { Inventory } from "../../src/migrate/inventory.ts";
import {
  pageScoresOfRecord,
  togetherOfRecord,
  waitingLinksOf,
  waitingPaths,
} from "../../src/migrate/page-score.ts";
import type { MigrationPlan } from "../../src/migrate/plan.ts";
import type { Issue } from "../../src/types/schema.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { JUDGED } from "../helpers/page-groups.ts";

const PROD = "https://www.example.com";
let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
const put = (name: string, v: unknown) => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(v));
};
const plan = (sale: Record<string, unknown> | null) =>
  put("migration-plan.json", {
    url: PROD,
    components: [],
    pages: [
      { path: "/", kind: "home", status: "code" },
      ...(sale ? [{ path: "/sale", kind: "plp", ...sale }] : []),
    ],
  });
const issue = (over: Partial<Issue>): Issue => ({
  ...{ id: "nav:broken:/sale", severity: "high", category: "functional" },
  ...{ check: "nav-links-health", page: "/::mobile", summary: "x" },
  ...over,
});
const DEAD = issue({ waitsFor: "/sale" });
const EMPTY = issue({
  ...{ id: "link-target:content-drop:/sale", check: "link-target-content" },
  ...{ page: "/sale::mobile", linkedFrom: "/::mobile", waitsFor: "/sale" },
});
const WRONG = issue({ id: "link-destination:wrong:nav:sale", check: "link-destination" });
const measured = (issues: Issue[], paths = ["/"]) =>
  put("runs/r1/report.json", {
    ...{ timestamp: "2026-11-10T00:00:00.000Z", prodUrl: PROD, candUrl: "https://cand.example.net" },
    ...{ viewports: ["mobile"], verdict: { status: "warn", score: 88 }, checks: JUDGED, issues },
    pagePairs: paths.map((p) => ({
      ...{ viewport: "mobile", requested: { prod: p } },
      measured: { prod: p, cand: p },
    })),
  });
const out = () => join(dir, "no-output");
const read = (path = "/", built?: "all" | string[]) =>
  pageScoresOfRecord(dir, out(), [path], undefined, undefined, built).get(path);

beforeEach(() => {
  tmp = makeTmpDir("page-score-links-");
  dir = join(tmp.path, ".parity");
});
afterEach(() => tmp.cleanup());

describe("a page's score counts its own defects: a link to a page not migrated yet waits", () => {
  it.each([
    ["fails", DEAD],
    ["opens empty", EMPTY],
  ])("a link that %s waits while its page is pending, and counts once it is built", (_, found) => {
    measured([found]);
    plan({ status: "pending" });
    expect(read()).toMatchObject({ score: 100, runId: "r1", waiting: ["/sale"] });
    expect(togetherOfRecord(dir, out(), ["/"], 95)).toMatchObject({ atTarget: 1 });
    // The same report: only the plan's word changed, and nobody acted.
    for (const status of ["code", "done"]) {
      plan({ status });
      expect(read()?.score).toBeLessThan(95);
      expect(read()).not.toHaveProperty("waiting");
    }
  });

  it("a link to the wrong place counts whatever the state of its page", () => {
    measured([WRONG]);
    plan({ status: "pending" });
    expect(read()?.score).toBeLessThan(95);
  });

  it("only the plan's `pending` excuses: no row, no status, skipped or an unknown one do not", () => {
    measured([DEAD]);
    for (const row of [null, {}, { status: "skipped" }, { status: "soon" }]) {
      plan(row);
      expect(read()?.score, JSON.stringify(row)).toBeLessThan(95);
    }
    expect(waitingLinksOf([DEAD], null)).toEqual([]);
  });

  it("a page of the same template the crawl listed waits; one that only looks like it does not", () => {
    plan({ status: "pending", template: "/:category", samples: ["/boots"] });
    measured([issue({ waitsFor: "/boots" })]);
    expect(read()?.score).toBe(100);
    measured([issue({ waitsFor: "/hats" })]);
    expect(read()?.score).toBeLessThan(95);
  });

  it("the empty page's own score counts it, pending or not", () => {
    measured([EMPTY], ["/", "/sale"]);
    plan({ status: "pending" });
    expect(read("/sale")?.score).toBeLessThan(95);
    expect(read("/")?.score).toBe(100);
  });

  it("in the final review nothing waits, and readiness names what still does", () => {
    measured([DEAD]);
    plan({ status: "pending" });
    expect(read("/", "all")?.score).toBeLessThan(95);
    expect(read("/", ["/", "/sale"])?.score).toBeLessThan(95);
    expect(read("/", ["/"])?.score).toBe(100);
    put("migration.json", { parity: { target: 95 } });
    const item = () => readiness(dir, { output: out() }).items.find((i) => i.id === "waiting-links");
    expect(item()).toMatchObject({ status: "fail" });
    expect(item()?.detail).toContain("/sale");
    plan({ status: "done" });
    expect(item()).toBeUndefined();
  });

  it("the report lists what waits, by the page that has the link", () => {
    const p = { pages: [{ path: "/sale", kind: "plp", status: "pending" }] } as MigrationPlan;
    expect(waitingLinksOf([DEAD, EMPTY, WRONG], p)).toEqual([
      { id: DEAD.id, page: "/::mobile", waitsFor: "/sale" },
      { id: EMPTY.id, page: "/::mobile", waitsFor: "/sale" },
    ]);
  });
});

describe("production's addresses that wait for a page of the plan", () => {
  const pages = (pdp: string) =>
    ({
      pages: [
        { path: "/", kind: "home", status: "done" },
        { path: "/shirt/p", kind: "pdp", status: pdp },
        { path: "/sale", kind: "plp", status: "pending", samples: ["/new"] },
      ],
    }) as MigrationPlan;
  const inv = (templates = ["pdp"]) =>
    ({
      templates: templates.map((kind, i) => ({ id: `${kind}-${i}`, kind, members: ["/shirt/p"] })),
      routes: [
        { path: "/shirt/p", kind: "pdp", status: 200, template: "pdp-0" },
        { path: "/hat/p", kind: "pdp", status: 200, template: "pdp-0" },
        { path: "/never-read/p", kind: "pdp" },
        { path: "/refused/p", kind: "pdp", status: 403, notRead: "blocked" },
        { path: "/about-us", kind: "other" },
      ],
    }) as unknown as Inventory;

  it("the page's own, its samples, and what the inventory says is of its template", () => {
    expect(waitingPaths(pages("pending"), inv())).toEqual({
      ...{ "/shirt/p": "/shirt/p", "/hat/p": "/shirt/p", "/never-read/p": "/shirt/p" },
      ...{ "/sale": "/sale", "/new": "/sale" },
    });
  });

  it("FALSE POSITIVE: a built template excuses no address, and neither do no plan and no inventory", () => {
    for (const status of ["code", "done", "skipped"])
      expect(Object.keys(waitingPaths(pages(status), inv()))).toEqual(["/sale", "/new"]);
    expect(Object.keys(waitingPaths(pages("pending"), null))).toEqual(["/shirt/p", "/sale", "/new"]);
    expect(waitingPaths(null, inv())).toEqual({});
  });

  it("with two templates of a kind, a page nobody read is of neither", () => {
    expect(waitingPaths(pages("pending"), inv(["pdp", "pdp"]))).not.toHaveProperty("/never-read/p");
  });
});

it("go-live: sitemap addresses still waiting in the newest run are a failed item, and none is no item", () => {
  const item = () => readiness(dir).items.find((i) => i.id === "waiting-sitemap");
  plan({ status: "pending" });
  const at = { timestamp: "2026-11-10T00:00:00.000Z", prodUrl: PROD, issues: [], checks: JUDGED };
  put("migration.json", { parity: { target: 95 } });
  put("runs/r1/report.json", { ...at, seo: { sitemap: { waiting: [{ page: "/sale", urls: 9 }] } } });
  expect(item()).toMatchObject({ status: "fail", detail: expect.stringContaining("/sale (9)") });
  put("runs/r1/report.json", { ...at, seo: { sitemap: {} } });
  expect(item()).toBeUndefined();
});
