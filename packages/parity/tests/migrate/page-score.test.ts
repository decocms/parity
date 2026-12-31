import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadCoverage } from "../../src/migrate/coverage.ts";
import { pageScoresOfRecord } from "../../src/migrate/page-score.ts";
import { scoreOfRecord } from "../../src/migrate/score.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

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
    expect(score()).toEqual({ score: expect.any(Number), runId: "10" });
    expect(all()).toEqual({ page: "10", coverage: ["covered"], site: "10" });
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

  it("with no golden recorded, a run on another host is skipped as before", () => {
    json(join(dir, "migration.json"), {});
    run("10", { prodUrl: RECORDED, golden: { dir: join(dir, "golden") } });
    expect(score()).toBeUndefined();
    run("11", { prodUrl: PROD });
    expect(score()).toMatchObject({ runId: "11" });
  });
});
