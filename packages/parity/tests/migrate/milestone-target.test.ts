import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CapacityInputs, decideCapacity } from "../../src/commands/capacity.ts";
import { loadMilestones, milestonesCommand } from "../../src/commands/milestones.ts";
import { milestonesReport } from "../../src/hub/milestones.ts";
import { parseIntake } from "../../src/intake/schema.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { JUDGED } from "../helpers/page-groups.ts";

const PROD = "https://prod.example.com";
const PATHS = Array.from({ length: 15 }, (_, i) => `/blog/p${i + 1}`);
const roomy: CapacityInputs = {
  cores: 16,
  load1: 1,
  availableGB: 40,
  swapUsedGB: 0,
  swapTotalGB: 0,
  freeDiskGB: 500,
};

const json = (p: string, v: unknown) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, JSON.stringify(v));
};

describe("milestone target: how far the pages are from it", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  const state = (m: Record<string, unknown>) =>
    json(join(dir, "migration.json"), {
      phase: "fix",
      milestones: [{ id: "hub", name: "Hub", flows: [], pages: PATHS, target: 97, ...m }],
    });
  /** A paired run that compared `pages` on both sides, with the given findings (issue.page is `path::viewport`). */
  const run = (
    id: string,
    pages: string[],
    issues: Array<{ page: string; severity: string }> = [],
    over: Record<string, unknown> = {},
  ) =>
    json(join(dir, "runs", "r1", "runs", id, "report.json"), {
      timestamp: `2026-12-${id}T00:00:00.000Z`,
      prodUrl: PROD,
      candUrl: "https://cand.example.com",
      viewports: ["desktop"],
      verdict: { status: "warn", score: 90 },
      checks: JUDGED,
      pagePairs: pages.map((p) => ({
        viewport: "desktop",
        requested: { prod: p, cand: p },
        measured: { prod: p, cand: p },
        match: true,
      })),
      issues: issues.map((i, n) => ({
        id: `i${n}`,
        check: "demo",
        summary: "x",
        category: "visual",
        ...i,
      })),
      ...over,
    });
  const read = () => {
    const m = loadMilestones(dir).milestones[0]!;
    return m.attainment!;
  };

  beforeEach(() => {
    tmp = makeTmpDir("milestone-target-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
    json(join(dir, "migration-plan.json"), {
      url: PROD,
      components: [],
      pages: PATHS.map((path) => ({ path, kind: "other" })),
    });
    state({});
  });
  afterEach(() => tmp.cleanup());

  it("nothing measured is 0 of 15 measured, never done, and no page reads as at target", () => {
    const a = read();
    expect(a.pages).toHaveLength(15); // floor: the loop below would pass over nothing
    expect(a.complete).toEqual({ atTarget: 0, total: 15, measured: 0, pct: 0 });
    for (const p of a.pages) expect(p).toMatchObject({ score: null, runId: null, atTarget: false });
    expect(a.done).toBe(false);
  });

  it("a page with findings is below target, the clean ones at it, and the newest run that compared a page is its record", () => {
    run("10", PATHS, [
      { page: "/blog/p1::desktop", severity: "high" },
      { page: "/blog/p1::desktop", severity: "high" },
    ]);
    let a = read();
    expect(a.complete).toMatchObject({ atTarget: 14, total: 15, measured: 15, pct: 93 });
    expect(a.done).toBe(false);
    const p1 = a.pages.find((p) => p.path === "/blog/p1")!;
    expect(p1.score).toBeLessThan(97);
    expect(p1).toMatchObject({ atTarget: false, runId: "10" });
    // The fix loop re-measures that one page with --pages: that run is now its record.
    run("11", ["/blog/p1"]);
    a = read();
    expect(a.pages.find((p) => p.path === "/blog/p1")).toMatchObject({
      score: 100,
      runId: "11",
      atTarget: true,
    });
    expect(a.pages.find((p) => p.path === "/blog/p2")?.runId).toBe("10");
    // Every page reads 97+ on its own record, but no ONE run saw them all clean: not done yet.
    expect(a.complete).toMatchObject({ atTarget: 15, total: 15, pct: 100 });
    expect(a.together).toEqual({ runId: "10", atTarget: 14, total: 15 });
    expect(a.done).toBe(false);
    run("12", PATHS);
    a = read();
    expect(a.together).toEqual({ runId: "12", atTarget: 15, total: 15 });
    expect(a.done).toBe(true);
  });

  it("together: a page at 97 in an old run, re-measured at 97 alone, is 90 in a newer complete run: not done", () => {
    const A = "/blog/p1";
    const B = "/blog/p2";
    state({ pages: [A, B] });
    run("10", [A, B]); // A at 100 here
    run("11", [B]); // a later run with only B
    run(
      "12",
      [A, B],
      [
        { page: `${A}::desktop`, severity: "medium" },
        { page: `${A}::desktop`, severity: "high" },
      ],
    ); // a shared component regressed A
    const a = read();
    expect(a.pages).toHaveLength(2); // floor
    expect(a.pages.find((p) => p.path === A)!.score).toBeLessThan(97);
    expect(a.together).toEqual({ runId: "12", atTarget: 1, total: 2 });
    expect(a.together.atTarget).toBe(a.together.total - 1);
    expect(a.done).toBe(false);
  });

  it("together: with no run that compared every page, done is false even when every per-page reading is at target", () => {
    run("10", PATHS.slice(0, 8));
    run("11", PATHS.slice(8));
    const a = read();
    expect(a.pages).toHaveLength(15);
    expect(a.complete).toMatchObject({ atTarget: 15, total: 15, measured: 15 });
    expect(a.together).toEqual({ runId: null, atTarget: 0, total: 15 });
    expect(a.done).toBe(false);
  });

  it("together: the newest complete run is the record even when it did not finish; an older complete run does not stand in", () => {
    run("10", PATHS);
    run("11", PATHS, [], { verdict: { status: "inconclusive", score: 0 } });
    const a = read();
    expect(a.together).toEqual({ runId: "11", atTarget: 0, total: 15 });
    expect(a.done).toBe(false);
  });

  it("false positive: a page no run captured has no findings and is NOT a 100", () => {
    run("10", PATHS.slice(0, 14));
    const a = read();
    expect(a.pages.find((p) => p.path === "/blog/p15")).toMatchObject({
      score: null,
      runId: null,
      atTarget: false,
    });
    expect(a.complete).toMatchObject({ atTarget: 14, measured: 14 });
    expect(a.done).toBe(false);
  });

  it("a candidate that answered with another page is not a comparison of this one", () => {
    run("10", PATHS);
    const file = join(dir, "runs", "r1", "runs", "10", "report.json");
    const r = JSON.parse(readFileSync(file, "utf8"));
    r.pagePairs[0].match = false;
    run("10", [], [], { ...r });
    expect(read().pages[0]).toMatchObject({ path: "/blog/p1", score: null });
  });

  it("the newest measurement that did not finish is the record: an older 100 does not stand in for it", () => {
    run("10", PATHS);
    run("11", ["/blog/p3"], [], { verdict: { status: "inconclusive", score: 0 } });
    const a = read();
    expect(a.pages.find((p) => p.path === "/blog/p3")).toMatchObject({
      score: null,
      runId: "11",
      atTarget: false,
    });
    expect(a.done).toBe(false);
  });

  it("a reference run against another site measures something else and is ignored", () => {
    run("10", PATHS, [], { prodUrl: "https://old.example.com" });
    expect(read().complete.measured).toBe(0);
  });

  it("a live critical holds the page at the cap even with nothing else wrong", () => {
    run("10", PATHS, [{ page: "/blog/p4::desktop", severity: "critical" }]);
    const page = read().pages.find((p) => p.path === "/blog/p4")!;
    expect(page).toMatchObject({ atTarget: false });
    expect(Number(page.said?.match(/Visual (\d+) de/)?.[1])).toBeLessThanOrEqual(79);
  });

  it("an entry the plan cannot resolve keeps the milestone open even when every resolved page is at target", () => {
    state({ pages: [...PATHS, "checkout"] });
    run("10", PATHS);
    const m = loadMilestones(dir).milestones[0]!;
    expect(m.missing).toEqual(["checkout"]);
    expect(m.attainment).toMatchObject({ complete: { atTarget: 15, total: 15 }, done: false });
  });

  it("no target changes nothing; a target that is not a score is surfaced, never a silently dropped gate", () => {
    state({ target: undefined });
    run("10", PATHS);
    const none = loadMilestones(dir).milestones[0]!;
    expect(none.attainment).toBeUndefined();
    expect(none.targetInvalid).toBeUndefined();
    state({ target: "97" });
    const bad = loadMilestones(dir).milestones[0]!;
    expect(bad).toMatchObject({ targetInvalid: true });
    expect(bad.attainment).toBeUndefined();
    state({ target: 140 });
    expect(loadMilestones(dir).milestones[0]).toMatchObject({ targetInvalid: true });
  });

  it("the hub report and `parity milestones --json` carry the same attainment; `pages` stays the path list", () => {
    run("10", PATHS, [
      { page: "/blog/p2::desktop", severity: "high" },
      { page: "/blog/p2::desktop", severity: "high" },
    ]);
    const hub = milestonesReport(dir, { capacity: decideCapacity(roomy) }).milestones[0]!;
    expect(hub.pages).toEqual(PATHS);
    expect(hub.target).toBe(97);
    expect(hub.attainment).toEqual(read());
    const lines: string[] = [];
    const log = console.log;
    console.log = (s: string) => lines.push(s);
    try {
      expect(milestonesCommand({ dir, json: true })).toBe(0);
    } finally {
      console.log = log;
    }
    expect(JSON.parse(lines[0]!).milestones[0].attainment).toEqual(read());
  });

  it("the intake accepts a target in 0–100 on a milestone and refuses one outside it", () => {
    const base = { site: { prodUrl: PROD }, kind: "framework" };
    const withTarget = (target: unknown) =>
      parseIntake({
        ...base,
        scope: { milestones: [{ id: "a", name: "A", pages: ["/a"], flows: [], target }] },
      });
    expect(withTarget(97).intake?.scope?.milestones?.[0]?.target).toBe(97);
    expect(withTarget(140).intake).toBeUndefined();
  });
});
