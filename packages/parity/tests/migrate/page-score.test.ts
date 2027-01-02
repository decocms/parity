import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadCoverage } from "../../src/migrate/coverage.ts";
import { pageScoresOfRecord } from "../../src/migrate/page-score.ts";
import { scoreOfRecord } from "../../src/migrate/score.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { JUDGED } from "../helpers/page-groups.ts";

const PROD = "https://www.example.com";
/** The host the migration's own recording was made against: not the plan's. */
const RECORDED = "https://origin.example.com";

const json = (p: string, v: unknown) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, JSON.stringify(v));
};

describe("page scores from runs measured with --golden", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  const run = (id: string, over: Record<string, unknown>) =>
    json(join(dir, "runs", "r1", "runs", id, "report.json"), {
      timestamp: `2026-11-${id}T00:00:00.000Z`,
      candUrl: "https://cand.example.com",
      viewports: ["desktop"],
      verdict: { status: "warn", score: 88 },
      checks: JUDGED,
      pagePairs: [
        { viewport: "desktop", requested: { prod: "/" }, measured: { prod: "/", cand: "/" } },
      ],
      ...over,
    });
  const score = () => pageScoresOfRecord(dir, join(dir, "no-output"), ["/"]).get("/");
  /** The same run read by the three that decide on it: one rule (`measuredThisProd`), or a scored page stays unseen. */
  const all = () => {
    const out = join(dir, "no-output");
    const site = scoreOfRecord(dir, out);
    return {
      page: score()?.runId ?? null,
      coverage: loadCoverage(dir, out).pages.rows.map((r) => r.state),
      site: site.measured ? site.runId : null,
    };
  };

  beforeEach(() => {
    tmp = makeTmpDir("page-score-");
    dir = join(tmp.path, ".parity");
    mkdirSync(join(dir, "golden"), { recursive: true });
    json(join(dir, "migration-plan.json"), {
      url: PROD,
      components: [],
      pages: [{ path: "/", kind: "home" }],
    });
    json(join(dir, "migration.json"), {
      golden: { path: "golden", recordedAt: "2026-11-01T00:00:00.000Z", prodUrl: RECORDED },
    });
  });
  afterEach(() => tmp.cleanup());

  it("counts a run against the recording this migration installed, whose prod host is the recording's", () => {
    // What `parity run --golden` writes: the recording's prod, and where it read it.
    run("10", { prodUrl: RECORDED, golden: { dir: join(dir, "golden"), recordedAt: "x" } });
    expect(score()).toMatchObject({ score: expect.any(Number), runId: "10" });
    expect(all()).toEqual({ page: "10", coverage: ["covered"], site: "10" });
  });

  it("a reading from before production was recorded again says so; one after it, and one with no new recording, do not", () => {
    const recorded = (replacedAt?: string) =>
      json(join(dir, "migration.json"), {
        golden: {
          ...{ path: "golden", recordedAt: "2026-11-01T00:00:00.000Z", prodUrl: RECORDED },
          ...(replacedAt ? { replacedAt } : {}),
        },
      });
    run("10", { prodUrl: RECORDED, golden: { dir: join(dir, "golden"), recordedAt: "x" } });
    // The first recording: nothing was measured against another one (false positive).
    expect(score()).toMatchObject({ runId: "10" });
    expect(score()?.beforeRecording).toBeUndefined();
    recorded("2026-11-15T00:00:00.000Z");
    expect(score()).toMatchObject({
      runId: "10",
      score: expect.any(Number),
      beforeRecording: true,
    });
    // Measured again after it: the number stands for the new recording.
    run("20", { prodUrl: RECORDED, golden: { dir: join(dir, "golden"), recordedAt: "x" } });
    expect(score()).toMatchObject({ runId: "20" });
    expect(score()?.beforeRecording).toBeUndefined();
  });

  it("still skips a run against some other site, recorded or not (false positive)", () => {
    // Another site, live.
    run("10", { prodUrl: "https://other.example.net" });
    // Another site through this migration's golden directory: not the host its pointer recorded.
    run("11", { prodUrl: "https://other.example.net", golden: { dir: join(dir, "golden") } });
    // The recorded host, but read from a recording that is not this migration's.
    run("12", { prodUrl: RECORDED, golden: { dir: join(tmp.path, "elsewhere") } });
    // The recorded host with no recording at all: a live run against another host.
    run("13", { prodUrl: RECORDED });
    expect(score()).toBeUndefined();
    expect(all()).toEqual({ page: null, coverage: ["unseen"], site: null });
  });

  it("a section decided out of the score now (an app left out) stops counting; a critical on it still counts", () => {
    json(join(dir, "migration.json"), {});
    const issue = (severity: string, summary: string) => ({
      id: summary,
      severity,
      category: "visual",
      check: "visual-diff",
      page: "/::desktop",
      summary,
    });
    run("10", {
      prodUrl: PROD,
      issues: [issue("high", "footer#main differs"), issue("medium", "hero#top differs")],
    });
    const accept = [{ match: "footer#main", note: "app acme.footer@1.x left out" }];
    const read = (a = accept) =>
      pageScoresOfRecord(dir, join(dir, "no-output"), ["/"], undefined, a).get("/")?.score;
    const all = read([]);
    const without = read();
    expect(typeof all).toBe("number");
    expect(without).toBeGreaterThan(all as number);
    // Only the medium one is left: the same as a run that never had the footer finding.
    run("11", { prodUrl: PROD, issues: [issue("medium", "hero#top differs")] });
    expect(read([])).toBe(without);
    run("12", { prodUrl: PROD, issues: [issue("critical", "footer#main is gone")] });
    expect(read()).toBe(read([]));
  });

  describe("one score per group", () => {
    beforeEach(() => json(join(dir, "migration.json"), {}));
    const finding = (check: string, over: Record<string, unknown> = {}) => ({
      ...{ id: `${check}:/:x`, severity: "medium", category: "functional", check },
      ...{ page: "/::desktop", summary: "x", ...over },
    });
    const ran = (name: string, over: Record<string, unknown> = {}) => ({
      ...{ name, status: "pass", issues: [], ...over },
    });
    const read = (issues: unknown[], checks: unknown[] = JUDGED, over = {}) => {
      run("10", { prodUrl: PROD, issues, checks, ...over });
      return score();
    };

    it("a finding costs its own group only; the average is rounded down", () => {
      const r = read([finding("meta-seo-parity", { severity: "low", category: "seo" })]);
      expect(r?.groups).toMatchObject({ visual: 100, behaviour: 100 });
      expect(r?.groups.seo).toBeLessThan(100);
      expect(r?.score).toBeLessThan(100);
    });

    it("go-live findings cost no group; a live critical caps its own group only", () => {
      const live = finding("web-vitals-mobile", { severity: "critical", category: "performance" });
      expect(read([live])?.groups).toEqual({ visual: 100, behaviour: 100, seo: 100 });
      const g = read([finding("console-errors-baseline", { severity: "critical" })])?.groups;
      expect(g).toMatchObject({ visual: 100, seo: 100 });
      expect(g?.behaviour).toBeLessThanOrEqual(79);
    });

    it("an inconclusive finding costs nothing, and a group with no other word is not measured", () => {
      const held = finding("meta-seo-parity", {
        id: "meta:variant-mismatch:/",
        inconclusive: true,
      });
      expect(read([held])?.groups).toEqual({ visual: 100, behaviour: 100, seo: null });
      // Another check of the group judged the page.
      const more = [...JUDGED, ran("http-status-parity")];
      expect(read([held], more)?.groups.seo).toBe(100);
      // A check that files an undecided DIFFERENCE judged the page all the same.
      const undecided = finding("html-structural-diff", { inconclusive: true });
      expect(read([undecided])?.groups.visual).toBe(100);
    });

    it.each([
      ["no check of it in the report", []],
      ["its checks skipped", [ran("meta-seo-parity", { status: "skipped" })]],
      ["its checks turned off", [ran("meta-seo-parity", { excluded: { by: "profile" } })]],
      ["nothing compared", [ran("meta-seo-parity", { compared: 0 })]],
      ["its check threw", [ran("meta-seo-parity", { status: "fail" })]],
    ])("a group nothing judged is null, never 100: %s", (_, seo) => {
      const r = read([], [...JUDGED.slice(0, 2), ...seo]);
      expect(r?.groups).toEqual({ visual: 100, behaviour: 100, seo: null });
      expect(r?.score).toBe(66);
    });

    it("an old report has its groups at read time, from each finding's check or category", () => {
      const old = [
        finding("visual-regression-keyframes", { category: "visual", severity: "high" }),
        finding("a-check-since-renamed", { category: "seo" }),
      ];
      const g = read(old, JUDGED)?.groups;
      expect(g?.behaviour).toBe(100);
      expect(g?.visual).toBeLessThan(100);
      expect(g?.seo).toBeLessThan(100);
    });

    it("says what no flow judged only when the run walked none", () => {
      const checks = [...JUDGED, ran("purchase-journey-flow", { status: "skipped" })];
      expect(read([], checks, { flows: [] })?.left).toEqual(["purchase-journey-flow"]);
      expect(read([], checks, { flows: ["plp"] })).not.toHaveProperty("left");
      expect(read([], checks)).not.toHaveProperty("left");
    });
  });

  it("with no golden recorded, a run on another host is skipped as before", () => {
    json(join(dir, "migration.json"), {});
    run("10", { prodUrl: RECORDED, golden: { dir: join(dir, "golden") } });
    expect(score()).toBeUndefined();
    run("11", { prodUrl: PROD });
    expect(score()).toMatchObject({ runId: "11" });
  });
});
