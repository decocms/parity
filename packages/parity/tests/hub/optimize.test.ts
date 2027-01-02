import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { emitEvent } from "../../src/events.ts";
import { readEvents } from "../../src/hub/data.ts";
import {
  type PerfOptDeps,
  judgeWithMemory,
  runPerfOptimization,
  visualChange,
} from "../../src/hub/go-live-perf.ts";
import { hubOverview, roundSummaries } from "../../src/hub/data.ts";
import { runRunLoop } from "../../src/hub/run-loop.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import {
  OPTIMIZE_PAGES,
  baselinePages,
  readingsOf,
  runBaseline,
  runFinalMeasure,
} from "../../src/hub/optimize.ts";
import type { WorkerTask } from "../../src/hub/worker.ts";
import type { MemoryReading } from "../../src/types/schema.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
const put = (name: string, v: unknown) => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(v));
};
const PROD = "https://shop.example.com";
const PREVIEW = "https://pr-7.example.com";

const template = (id: string, count: number, examples: string[]) => ({
  ...{ id, kind: id.split("-")[0], sections: [], viewportOnly: [], count, examples },
  ...{ members: examples, of: { routes: count, read: count } },
});

beforeEach(() => {
  tmp = makeTmpDir();
  dir = join(tmp.path, ".parity");
  put("migration-plan.json", {
    url: PROD,
    timestamp: "2026-01-01T00:00:00.000Z",
    source: { kind: "deco-tanstack", label: "deco", dir: null, notes: [] },
    target: { name: "tanstack-deco" },
    pages: [{ path: "/", kind: "home", status: "code" }],
    components: [],
  });
  put("migration.json", {
    ...{ kind: "optimize", phase: "baseline", round: 0 },
    source: { prodUrl: PROD },
    target: { repo: "acme/store", branch: "parity/optimize" },
    autonomy: { mode: "autonomous", confirmedAt: "2026-01-01T00:00:00.000Z" },
  });
  put("inventory.json", {
    prod: PROD,
    templates: [
      template("home-a", 1, ["/"]),
      template("pdp-b", 40, ["/p/shoe", "/p/hat"]),
      template("plp-c", 12, ["/c/shoes"]),
    ],
  });
});
afterEach(() => tmp.cleanup());

let n = 0;
type Side = Record<string, Record<string, number | null>>;
/** A `parity vitals` report: per side, per viewport, a Lighthouse score by page (null = Lighthouse read none). */
const report =
  (prod: Side, cand: Side = prod, opportunities: object[] = []) =>
  () => {
    const id = `v-${++n}`;
    const caps = (side: "prod" | "cand", by: Side) =>
      ["mobile", "desktop"].map((viewport) => ({
        ...{ flow: "homepage", side, viewport },
        pages: Object.entries(by).map(([p, v]) => ({
          url: `https://${side}.example.com${p}`,
          ...(v[viewport] === null || v[viewport] === undefined
            ? {}
            : { lhScores: { performance: v[viewport] } }),
          vitals: { lcp: 2000, cls: 0, tbt: 300 },
          network: [
            { resourceType: "document", bytes: 30_000 },
            { resourceType: "script", bytes: 200_000 },
            { resourceType: "image", bytes: null },
          ],
        })),
      }));
    put(`runs/${id}/report.json`, {
      timestamp: new Date().toISOString(),
      flowCaptures: [...caps("prod", prod), ...caps("cand", cand)],
    });
    put(`runs/${id}/vitals.json`, { opportunities });
  };
const MB = 1024 * 1024;
/** A memory reading: settled heap median/spread and its growth after the cycles, in MB. */
const mem = (heap: [number, number], growth: [number, number] = [0, 0.1]): MemoryReading => ({
  ...{ readings: 3, cycles: 3 },
  settled: {
    heap: { median: heap[0] * MB, spread: heap[1] * MB },
    nodes: { median: 900, spread: 0 },
    listeners: { median: 30, spread: 0 },
  },
  growth: {
    heap: { median: growth[0] * MB, spread: growth[1] * MB },
    nodes: { median: 0, spread: 0 },
    listeners: { median: 0, spread: 0 },
  },
});
/** `make`'s report, with `memory` on every capture of each side (`parity vitals --memory`). */
const withMemory = (make: () => void, by: { prod: MemoryReading; cand: MemoryReading }) => () => {
  make();
  const file = join(dir, `runs/v-${n}/report.json`);
  const r = JSON.parse(readFileSync(file, "utf8"));
  for (const f of r.flowCaptures) for (const c of f.pages) c.memory = by[f.side as "prod" | "cand"];
  writeFileSync(file, JSON.stringify(r));
};
/** A `parity run` report with this verdict. */
const runReport = (verdict: object) => () => {
  const id = `r-${++n}`;
  put(`runs/${id}/report.json`, { timestamp: new Date().toISOString(), verdict });
};
const parityOf = (out: Array<() => void>, args: string[][] = []) => ({
  args,
  parity: async (a: string[]) => {
    args.push(a);
    out.shift()?.();
    return { exit: 0, out: "" };
  },
});

describe("the pages the baseline measures", () => {
  it("takes one page per template, the biggest templates first, and fills up to the floor", () => {
    const pages = baselinePages({
      templates: [
        template("home-a", 1, ["/"]),
        template("pdp-b", 40, ["https://shop.example.com/p/shoe", "/p/hat"]),
      ] as never,
    });
    // Two templates under a floor of three: one more page of the biggest one, never a duplicate.
    expect(OPTIMIZE_PAGES.floor).toBe(3);
    expect(pages).toEqual(["/p/shoe", "/", "/p/hat"]);
  });

  it("stops at the ceiling, and measures nothing when the inventory has no page", () => {
    const many = Array.from({ length: 12 }, (_, i) => template(`t-${i}`, 12 - i, [`/t${i}`]));
    const pages = baselinePages({ templates: many as never });
    expect(pages).toHaveLength(OPTIMIZE_PAGES.ceiling);
    expect(pages[0]).toBe("/t0");
    expect(baselinePages({ templates: [template("x", 3, [])] as never })).toEqual([]);
  });
});

describe("a reading", () => {
  it("is null where Lighthouse read nothing: never a zero", () => {
    const at = { "/": { mobile: 61, desktop: null } };
    report(at)();
    const raw = JSON.parse(readFileSync(join(dir, `runs/v-${n}/report.json`), "utf8"));
    const r = readingsOf(raw, "prod", ["/", "/missing"]);
    expect(r["/"]?.mobile).toEqual({
      ...{ performance: 61, lcp: 2000, cls: 0, tbt: 300 },
      ...{ transferBytes: 230_000, jsBytes: 200_000 },
    });
    expect(r["/"]?.desktop).toBeNull();
    expect(r["/missing"]).toEqual({ mobile: null, desktop: null });
  });
});

describe("the baseline", () => {
  it("measures production on phone and desktop in one run, and names what it could not measure", async () => {
    const x = parityOf([
      report(
        {
          "/p/shoe": { mobile: 40, desktop: 80 },
          "/c/shoes": { mobile: 50, desktop: null },
          "/": { mobile: 70, desktop: 90 },
        },
        {
          "/p/shoe": { mobile: 43, desktop: 80 },
          "/c/shoes": { mobile: 50, desktop: null },
          "/": { mobile: 70, desktop: 90 },
        },
      ),
    ]);
    const r = await runBaseline({ dir }, x);
    expect(r.status).toBe("measured");
    expect(r.pages).toEqual(["/p/shoe", "/c/shoes", "/"]);
    expect(x.args[0]?.slice(0, 11)).toEqual([
      ...["vitals", "--prod", PROD, "--cand", PROD, "--urls", "/p/shoe,/c/shoes,/"],
      ...["--viewports", "mobile,desktop", "--runs", "3"],
    ]);
    expect(r.notMeasured).toEqual(["/c/shoes (desktop)"]);
    expect(r.reason).toContain("5 of 6");
    // The two sides are both production: their gap is the page's noise.
    expect(r.spread?.["/p/shoe"]).toEqual({ mobile: 3, desktop: 0 });
    expect(readEvents(dir).filter((e) => e.type === "baseline-end")).toHaveLength(1);
  });

  it("is failed, never a baseline of nothing, when no page has a score", async () => {
    const x = parityOf([report({ "/p/shoe": { mobile: null, desktop: null } })]);
    const r = await runBaseline({ dir }, x);
    expect(r.status).toBe("failed");
    expect(r.notMeasured).toHaveLength(6);
    put("inventory.json", { prod: PROD, templates: [] });
    expect((await runBaseline({ dir }, parityOf([]))).status).toBe("failed");
  });
});

describe("the optimization of an optimize run", () => {
  const OPP = { id: "unused-javascript", title: "JS", savingsMs: 900, savingsBytes: 120_000 };
  const THREE = { "/p/shoe": { mobile: 40, desktop: 80 }, "/c/shoes": { mobile: 50, desktop: 85 } };
  /** A baseline on record, with the opportunities its vitals.json found. */
  async function baseline() {
    const r = await runBaseline(
      { dir },
      // The third page has no score: it is left out of what the optimization judges.
      parityOf([report({ ...THREE, "/": { mobile: null, desktop: null } }, undefined, [OPP])]),
    );
    expect(r.status).toBe("measured");
  }
  function deps(out: Array<() => void>) {
    const x = parityOf(out);
    const tasks: WorkerTask[] = [];
    const d: PerfOptDeps = {
      env: {},
      pollMs: 0,
      parity: x.parity,
      worker: {
        run: async (t) => {
          tasks.push(t);
          return { status: "done" };
        },
        close: async () => [],
      },
      github: {
        find: async () => null,
        head: async () => ({ branch: "parity/perf-optimization", sha: "abcdef1234" }),
        preview: async () => ({ url: PREVIEW }),
      },
      run: async () => ({ exit: 0, out: "https://github.com/acme/store/pull/7\n", err: "" }),
    };
    return { d, args: x.args, tasks };
  }
  const faster = report(THREE, {
    "/p/shoe": { mobile: 55, desktop: 90 },
    "/c/shoes": { mobile: 60, desktop: 92 },
  });

  it("reads the baseline's causes, times the PR against production on both viewports, and keeps it unchanged on screen", async () => {
    await baseline();
    const x = deps([faster, runReport({ status: "pass", critical: 0, high: 0 })]);
    const r = await runPerfOptimization({ dir }, x.d);
    expect(r).toMatchObject({ status: "improved", kept: true, pr: 7 });
    expect(r.after?.url).toBe(PREVIEW);
    expect(Object.keys(r.after?.pages ?? {})).toEqual([
      ...["/p/shoe (mobile)", "/p/shoe (desktop)", "/c/shoes (mobile)", "/c/shoes (desktop)"],
    ]);
    // Production measured once, by the baseline: the optimization times only the after.
    expect(x.args.map((a) => a[0])).toEqual(["vitals", "run"]);
    expect(x.args[0]?.slice(0, 5)).toEqual(["vitals", "--prod", PROD, "--cand", PREVIEW]);
    expect(x.args[0]).toContain("mobile,desktop");
    expect(x.args[1]?.slice(0, 5)).toEqual(["run", "--prod", PROD, "--cand", PREVIEW]);
    const prompt = (x.tasks[0]?.job as { prompt: string }).prompt;
    expect(prompt).toContain("unused-javascript");
    expect(prompt).toContain("not being migrated");
  });

  it("does not keep a faster page that changed on screen or in its content", async () => {
    await baseline();
    const x = deps([faster, runReport({ status: "warn", critical: 0, high: 2 })]);
    const r = await runPerfOptimization({ dir }, x.d);
    expect(r).toMatchObject({ status: "changed", kept: false });
    expect(r.reason).toContain("2 high");
  });

  it("does not keep a phone that got slower behind a faster desktop", async () => {
    await baseline();
    const x = deps([
      report(THREE, {
        "/p/shoe": { mobile: 30, desktop: 99 },
        "/c/shoes": { mobile: 50, desktop: 99 },
      }),
    ]);
    const r = await runPerfOptimization({ dir }, x.d);
    expect(r).toMatchObject({ status: "worse", kept: false });
    expect(x.args.map((a) => a[0])).toEqual(["vitals"]);
  });

  describe("with memory read (#1069)", () => {
    const LEAKS = mem([20, 0.5], [6, 0.4]);
    /** A baseline whose only cause is memory: no Lighthouse opportunity, and every page leaks. */
    async function leakyBaseline() {
      const r = await runBaseline(
        { dir },
        parityOf([withMemory(report(THREE), { prod: LEAKS, cand: LEAKS })]),
      );
      expect(r.readings?.["/p/shoe"]?.mobile?.memory).toEqual(LEAKS);
    }

    it("a leak is a cause, and freeing it beyond the noise with the score held is kept", async () => {
      await leakyBaseline();
      const fixed = mem([14, 0.5]);
      const x = deps([
        withMemory(report(THREE), { prod: LEAKS, cand: fixed }),
        runReport({ status: "pass", critical: 0, high: 0 }),
      ]);
      const r = await runPerfOptimization({ dir }, x.d);
      expect(r.cause?.id).toBe("memory-leak");
      expect(r).toMatchObject({ status: "improved", kept: true });
      expect(r.reason).toContain("memory fell beyond the noise");
      expect(Object.keys(r.after?.memory ?? {})).toHaveLength(4);
      expect(x.args[0]).toContain("--memory");
      expect((x.tasks[0]?.job as { prompt: string }).prompt).toContain("memory-leak");
      // The round card shows the heap next to the score.
      const page = roundSummaries(dir)[0]?.optimize?.pages[0];
      expect(page?.heap).toEqual({ before: 20, after: 14 });
    });

    it("false positive: the same page with a noisy heap on both sides is no gain", async () => {
      await leakyBaseline();
      // 2 MB apart, each side swinging 3 MB, and still leaking as much.
      const x = deps([
        withMemory(report(THREE), { prod: mem([20, 3], [6, 0.4]), cand: mem([18, 3], [6, 0.4]) }),
      ]);
      const r = await runPerfOptimization({ dir }, x.d);
      expect(r).toMatchObject({ status: "flat", kept: false });
      expect(x.args.map((a) => a[0])).toEqual(["vitals"]);
    });

    it("a faster page that holds more memory beyond the noise is not kept", async () => {
      await baseline();
      const x = deps([withMemory(faster, { prod: mem([10, 0.5]), cand: mem([16, 0.5]) })]);
      const r = await runPerfOptimization({ dir }, x.d);
      expect(r).toMatchObject({ status: "worse", kept: false });
      expect(r.reason).toContain("memory rose beyond the noise");
    });
  });

  it("judges a run with no memory recorded on its score, as before, and a memory round on it as unmeasured", () => {
    const pages = { "/ (mobile)": { before: 40, after: 60 } };
    expect(judgeWithMemory(pages, undefined, false)[0]).toBe("improved");
    expect(judgeWithMemory(pages, undefined, false)[1]).toContain("not judged");
    const unread = { "/ (mobile)": { before: mem([10, 1]), after: null } };
    expect(judgeWithMemory(pages, unread, true)[0]).toBe("unmeasured");
  });

  it("reads a visual check that compared nothing as unmeasured, never as unchanged", () => {
    expect(visualChange({ status: "inconclusive", critical: 0, high: 0 }).changed).toBeNull();
    expect(visualChange(null).changed).toBeNull();
    expect(visualChange({ status: "pass", critical: 0, high: 0 }).changed).toBe(false);
    expect(visualChange({ status: "fail", critical: 1, high: 0 }).changed).toBe(true);
  });
});

describe("the final measurement", () => {
  it("says the site is unchanged when nothing was kept, and times nothing", async () => {
    emitEvent(dir, "perf-opt-end", {
      ...{ status: "flat", reason: "the score moved 1.0 on average", kept: false },
      ...{ branch: "parity/perf-optimization", pr: 7 },
    });
    const x = parityOf([]);
    const r = await runFinalMeasure({ dir }, x);
    expect(r).toMatchObject({ status: "unchanged", pr: 7 });
    expect(r.reason).toContain("flat");
    expect(x.args).toEqual([]);
  });

  it("times production against the kept PR's deploy, in one run", async () => {
    await runBaseline(
      { dir },
      parityOf([
        report({
          ...{ "/p/shoe": { mobile: 40, desktop: 80 }, "/": { mobile: 70, desktop: 90 } },
          "/c/shoes": { mobile: 50, desktop: 85 },
        }),
      ]),
    );
    emitEvent(dir, "perf-opt-end", {
      ...{ status: "improved", reason: "rose", kept: true, branch: "parity/perf-optimization" },
      ...{ pr: 7, after: { runId: "v-x", pages: {}, url: PREVIEW } },
    });
    const x = parityOf([
      report(
        {
          ...{ "/p/shoe": { mobile: 40, desktop: 80 }, "/": { mobile: 70, desktop: 90 } },
          "/c/shoes": { mobile: 50, desktop: 85 },
        },
        {
          ...{ "/p/shoe": { mobile: 52, desktop: 88 }, "/": { mobile: null, desktop: 91 } },
          "/c/shoes": { mobile: 51, desktop: 86 },
        },
      ),
    ]);
    const r = await runFinalMeasure({ dir }, x);
    expect(r.status).toBe("measured");
    expect(x.args[0]?.slice(0, 5)).toEqual(["vitals", "--prod", PROD, "--cand", PREVIEW]);
    expect(r.after?.["/p/shoe"]?.mobile?.performance).toBe(52);
    expect(r.notMeasured).toEqual(["/ (mobile)"]);
  });

  it("does not start before the optimization ended", async () => {
    expect((await runFinalMeasure({ dir }, parityOf([]))).status).toBe("failed");
  });
});

describe("the rounds of an optimize run, carried out by the run loop", () => {
  const OPP = (id: string, savingsMs: number) => ({ id, title: id, savingsMs, savingsBytes: 0 });
  const BASE = { "/p/shoe": { mobile: 40, desktop: 80 }, "/c/shoes": { mobile: 50, desktop: 85 } };
  /** The baseline on record, its third page unmeasured unless `home` says so, with these causes in its vitals.json. */
  async function baseline(opportunities: object[], home: Record<string, number | null> = { mobile: null, desktop: null }) {
    const r = await runBaseline(
      { dir },
      parityOf([report({ ...BASE, "/": home }, undefined, opportunities)]),
    );
    expect(r.status).toBe("measured");
    const st = JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
    put("migration.json", { ...st, phase: "optimization" });
    // The run loop reads the inventory as gone through before it routes the phase.
    emitEvent(dir, "inventory-end", { status: "complete", reason: "the fixture's" });
  }
  /**
   * The run loop with the steps the hub gives it, on the first slice's fakes: `parity` answers each call with the
   * next report of `out`; each PR is numbered from 7 and deployed at `https://pr-<n>.example.com`.
   */
  function loop(out: Array<() => void>) {
    const x = parityOf(out);
    const tasks: WorkerTask[] = [];
    let pr = 6;
    const perf: PerfOptDeps = {
      env: {},
      pollMs: 0,
      parity: x.parity,
      worker: {
        run: async (t) => {
          tasks.push(t);
          return { status: "done", costUsd: 1.5 };
        },
        close: async () => [],
      },
      github: {
        find: async () => null,
        head: async (n) => ({ branch: "b", sha: `sha-${n}` }),
        preview: async (sha) => ({ url: `https://pr-${sha.slice(4)}.example.com` }),
      },
      run: async () => ({ exit: 0, out: `https://github.com/acme/store/pull/${++pr}\n`, err: "" }),
    };
    const go = () =>
      runRunLoop(
        { dir },
        {
          page: async () => {
            throw new Error("an optimize run opens no page loop");
          },
          preflight: async () => null,
          paneAlive: () => false,
          pollMs: 0,
          steps: {
            "perf-optimization": () => runPerfOptimization({ dir }, perf),
            "final-measure": () => runFinalMeasure({ dir }, { parity: x.parity }),
          },
        },
      );
    return { go, args: x.args, tasks };
  }
  const ends = () => readEvents(dir).filter((e) => e.type === "perf-opt-end");
  const finalEnd = () => readEvents(dir).filter((e) => e.type === "final-measure-end").at(-1);
  const at = (mobile: number, desktop: number) => ({
    "/p/shoe": { mobile, desktop },
    "/c/shoes": { mobile, desktop },
  });

  it("stops at the target when every page of the baseline has a score that reaches it", async () => {
    const home = { "/": { mobile: 91, desktop: 96 } };
    await baseline([OPP("unused-javascript", 900)], home["/"]);
    const l = loop([
      report({ ...BASE, ...home }, { ...at(92, 95), ...home }),
      runReport({ status: "pass", critical: 0, high: 0 }),
      report({ ...at(40, 80), ...home }, { ...at(92, 95), ...home }),
    ]);
    expect(await l.go()).toMatchObject({ end: "stop", why: "done" });
    expect(finalEnd()?.stop).toMatchObject({ kind: "target", numbers: { lowest: 91, notMeasured: 0 } });
  });

  it("with the pages it can measure at the target, stops as inconclusive on the one it cannot, and times what the round kept", async () => {
    await baseline([OPP("unused-javascript", 900), OPP("render-blocking", 400)]);
    const l = loop([
      report(BASE, at(92, 95)),
      runReport({ status: "pass", critical: 0, high: 0 }),
      report(at(40, 80), at(92, 95)),
    ]);
    const r = await l.go();
    expect(r).toMatchObject({ end: "stop", why: "done" });
    const rounds = ends();
    expect(rounds).toHaveLength(1);
    expect(rounds[0]).toMatchObject({ status: "improved", kept: true, round: 0, costUsd: 1.5 });
    // One cause, the costliest.
    expect(rounds[0]?.cause).toMatchObject({ id: "unused-javascript" });
    const prompt = (l.tasks[0]?.job as { prompt: string }).prompt;
    expect(prompt).toContain("unused-javascript");
    expect(prompt).not.toContain("render-blocking");
    const fin = finalEnd();
    expect(fin).toMatchObject({ status: "measured", pr: 7, url: "https://pr-7.example.com" });
    expect(fin?.stop).toMatchObject({
      ...{ kind: "inconclusive", reason: expect.stringContaining("/ (mobile)") },
      numbers: { target: 90, lowest: 92, notMeasured: 2 },
    });
    // The stop never waited for a merge: no round follows the kept one.
    expect(readQuestions(dir)).toHaveLength(0);
  });

  it("merges a kept round, measures again, never tries a cause twice, and stops after two rounds with no gain", async () => {
    const [js, css, font] = [OPP("unused-javascript", 900), OPP("unused-css", 500), OPP("font-display", 300)];
    await baseline([js, css]);
    const l = loop([
      // Round 0: faster on every page and viewport, unchanged on screen.
      report(BASE, at(60, 90)),
      runReport({ status: "pass", critical: 0, high: 0 }),
      // Round 1: measured again from round 0's deploy; its first cause was tried, so the next.
      report(at(60, 90), at(60, 90), [js, css, font]),
      report(at(60, 90), at(61, 90)),
      // Round 2: again; two causes tried.
      report(at(60, 90), at(60, 90), [js, css, font]),
      report(at(60, 90), at(58, 91)),
      // The final measurement: production against round 0's deploy.
      report(at(40, 80), at(60, 90)),
    ]);
    const first = await l.go();
    expect(first.end).toBe("waiting");
    const q = readQuestions(dir).find((x) => x.status === "open");
    expect(q?.blocks).toBe("run: optimize merge r0");
    expect(q?.question).toContain("PR 7");
    answerQuestion(dir, q?.id as string, "merged");

    const r = await l.go();
    expect(r).toMatchObject({ end: "stop", why: "done" });
    const rounds = ends();
    expect(rounds.map((e) => [e.round, e.status, (e.cause as { id: string }).id])).toEqual([
      [0, "improved", "unused-javascript"],
      [1, "flat", "unused-css"],
      [2, "flat", "font-display"],
    ]);
    // Each round on a branch of its own, cut from the run's branch once the one before it was merged.
    expect(l.tasks.map((t) => t.branch)).toEqual([
      ...["parity/perf-optimization", "parity/perf-optimization-r1", "parity/perf-optimization-r2"],
    ]);
    // Measured again from round 0's deploy, and each round's after against it.
    const vitals = l.args.filter((a) => a[0] === "vitals").map((a) => [a[2], a[4]]);
    expect(vitals).toEqual([
      ["https://shop.example.com", "https://pr-7.example.com"],
      ["https://shop.example.com", "https://pr-7.example.com"],
      ["https://pr-7.example.com", "https://pr-8.example.com"],
      ["https://shop.example.com", "https://pr-7.example.com"],
      ["https://pr-7.example.com", "https://pr-9.example.com"],
      ["https://shop.example.com", "https://pr-7.example.com"],
    ]);
    // The visual reference is the page before the run, never a round's.
    expect(l.args.find((a) => a[0] === "run")?.slice(0, 3)).toEqual(["run", "--prod", PROD]);
    // The next agent reads what was tried and what it measured.
    const brief = (n: number) => (l.tasks[n]?.job as { prompt: string }).prompt;
    expect(brief(0)).not.toContain("source=tried");
    expect(brief(2)).toMatch(/source=tried>[\s\S]*unused-javascript[\s\S]*improved[\s\S]*unused-css[\s\S]*flat/);
    const fin = finalEnd();
    expect(fin).toMatchObject({ status: "measured", pr: 7, rounds: { ended: 3, kept: 1 } });
    expect(fin?.stop).toMatchObject({ kind: "no-gain", numbers: { rounds: "1,2" } });

    // The screen: each round's cause and before/after, and why it stopped.
    const cards = roundSummaries(dir);
    expect(cards.map((c) => c.round)).toEqual([2, 1, 0]);
    expect(cards[2]?.optimize).toMatchObject({ cause: "unused-javascript", kept: true, pr: 7 });
    expect(cards[2]?.optimize?.pages).toHaveLength(4);
    // (20 + 10 + 10 + 5) / 4, from one run.
    expect(cards[2]?.scoreDelta).toBe(11.3);
    expect(hubOverview(dir).optimizeStop?.kind).toBe("no-gain");
  });

  it("stops as inconclusive when a round's measurement has no score, saying so, and keeps nothing", async () => {
    await baseline([OPP("unused-javascript", 900)]);
    const none = { "/p/shoe": { mobile: null, desktop: null }, "/c/shoes": { mobile: null, desktop: null } };
    const l = loop([report(BASE, none)]);
    const r = await l.go();
    expect(r).toMatchObject({ end: "stop", why: "done" });
    expect(ends().map((e) => e.status)).toEqual(["unmeasured"]);
    const fin = finalEnd();
    expect(fin).toMatchObject({ status: "unchanged", rounds: { ended: 1, kept: 0 } });
    expect(fin?.stop).toMatchObject({ kind: "inconclusive", numbers: { round: 0 } });
    // Not one of the facts: neither the target nor "no gain".
    expect(String(fin?.reason)).toContain("nothing was kept (unmeasured");
    // Nothing more was timed: no visual check of a change nobody measured, and no final run.
    expect(l.args.map((a) => a[0])).toEqual(["vitals"]);
  });
});

describe("a migration's perf optimization (not an optimize run)", () => {
  it("runs once per run, records no round, and draws no optimize round on the screen", async () => {
    const st = JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
    put("migration.json", { ...st, kind: "framework", round: 3 });
    emitEvent(dir, "perf-opt-end", {
      ...{ status: "flat", reason: "moved 1.0", kept: false, branch: "parity/perf-optimization" },
      pr: 7,
    });
    const tasks: WorkerTask[] = [];
    const r = await runPerfOptimization(
      { dir },
      {
        env: {},
        parity: parityOf([]).parity,
        worker: {
          run: async (t) => {
            tasks.push(t);
            return { status: "done" };
          },
          close: async () => [],
        },
        github: { find: async () => null, head: async () => ({ branch: "b", sha: "s" }), preview: async () => null },
      },
    );
    // A later round of a migration is not a new optimization: the run's one stands.
    expect(r).toMatchObject({ status: "flat", pr: 7 });
    expect(r.round).toBeUndefined();
    expect(tasks).toHaveLength(0);
    expect(readEvents(dir).filter((e) => e.type === "perf-opt-end")).toHaveLength(1);
    expect(roundSummaries(dir).some((c) => c.optimize)).toBe(false);
    expect(hubOverview(dir).optimizeStop).toBeUndefined();
  });
});
