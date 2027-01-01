import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readiness } from "../../src/hub/readiness.ts";
import { pageScoresOfRecord, togetherOfRecord, waitingLinksOf } from "../../src/migrate/page-score.ts";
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
