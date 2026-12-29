import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildReport, compareStat, formatReport, stat } from "../../src/eval/report.ts";
import { type EvalResult, appendResult, readResults } from "../../src/eval/results.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const SIDES = { baseline: "plugin", challenger: "hub" };
const result = (over: Partial<EvalResult> = {}): EvalResult => ({
  ts: "2026-01-01T00:00:00Z",
  task: "home",
  side: "plugin",
  commit: "a".repeat(40),
  outcome: "pass",
  reasons: [],
  score: 90,
  pages: 2,
  metrics: { costUsd: 10, wallSeconds: 600, firstPassApproval: 0.5, dispatches: 8 },
  parityVersion: "1",
  taskSha256: "t",
  goldenSha256: "g",
  ...over,
});
const both = (hub: Partial<EvalResult>) => [
  result(),
  result(),
  result({ side: "hub", ...hub }),
  result({ side: "hub", ...hub }),
];
const report = (results: EvalResult[], unreadable = 0) =>
  buildReport({ results, unreadable }, SIDES);
const metrics = (over: EvalResult["metrics"]) => ({ metrics: { ...result().metrics, ...over } });

describe("stat and compareStat", () => {
  it("median and spread", () => {
    expect(stat([])).toBeNull();
    expect(stat([3, 1, 2])).toEqual({ n: 3, median: 2, spread: 2 });
    expect(stat([1, 2])).toEqual({ n: 2, median: 1.5, spread: 1 });
  });

  it("a difference smaller than the spread of either side is a tie", () => {
    const noisy = stat([80, 90]);
    expect(compareStat(noisy, stat([91, 91]), true)).toBe("tie"); // +6, spread 10
    expect(compareStat(noisy, stat([99, 99]), true)).toBe("better"); // +14
    expect(compareStat(noisy, stat([99, 99]), false)).toBe("worse");
  });

  it("one repeat has no spread, so it decides nothing", () => {
    expect(compareStat(stat([10]), stat([90, 90]), true)).toBe("inconclusive");
    expect(compareStat(null, stat([90, 90]), true)).toBe("inconclusive");
  });
});

describe("buildReport", () => {
  it("wins when it is better on something and worse on nothing", () => {
    expect(report(both(metrics({ costUsd: 5 }))).decision.result).toBe("wins");
  });

  it("does not win when cheaper but slower, and names the metric", () => {
    const d = report(both(metrics({ costUsd: 5, wallSeconds: 900 }))).decision;
    expect(d.result).toBe("does not win");
    expect(d.why).toContain("wall time on home");
  });

  it("identical sides tie", () => {
    expect(report(both({})).decision.result).toBe("tie");
  });

  it("no data is inconclusive: no results, a missing metric, an unreadable line", () => {
    expect(report([]).decision.result).toBe("inconclusive");
    const d = report(both({ metrics: { costUsd: 5, wallSeconds: 600, firstPassApproval: 0.5 } }));
    expect(d.decision).toEqual({
      result: "inconclusive",
      why: "not enough comparable data: dispatches on home",
    });
    expect(report(both(metrics({ costUsd: 5 })), 1).decision.result).toBe("inconclusive");
  });

  it("results scored with another golden are not compared", () => {
    const r = report(both({ ...metrics({ costUsd: 5 }), goldenSha256: "other" }));
    expect(r.decision.result).toBe("inconclusive");
    expect(r.comparisons[0]?.note).toContain("score them again");
  });

  it("a cheated score does not raise the side's score, and the run counts as not reached", () => {
    const authenticity = { status: "fail" as const, evidence: ["proxy"], notes: [] };
    const r = report(both({ outcome: "fail", score: 100, authenticity }));
    expect(r.comparisons[0]?.metrics).toMatchObject({ score: "inconclusive", reached: "worse" });
    expect(r.decision.result).toBe("does not win");
  });

  it("a failed run costs, stays in the table, and is listed with its reason", () => {
    const r = report([
      result(),
      result({ outcome: "fail", reasons: ["score 40 is under the target 80"], score: 40 }),
    ]);
    // $20 over the 2 pages of the run that passed, not $10.
    expect(r.rows[0]).toMatchObject({ runs: 2, passed: 1, failed: 1, costPerPage: 10 });
    expect(formatReport(r, SIDES)).toContain("fail: score 40 is under the target 80");
  });

  it("an unknown cost is not zero", () => {
    const r = report([result(), result({ metrics: {} })]);
    expect(r.rows[0]).toMatchObject({ costPerPage: null, costNote: "cost missing on 1 of 2 runs" });
  });
});

describe("results file", () => {
  let tmp: ReturnType<typeof makeTmpDir> | undefined;
  afterEach(() => tmp?.cleanup());

  it("appends, tolerates fields of a later version, and counts what it cannot read", () => {
    tmp = makeTmpDir();
    const file = join(tmp.path, "new", "results.jsonl");
    expect(readResults(file)).toEqual({ results: [], unreadable: 0 });
    appendResult(file, result());
    appendFileSync(file, `${JSON.stringify({ ...result({ side: "hub" }), later: 1 })}\n{"cut":\n`);
    const r = readResults(file);
    expect(r.results.map((x) => x.side)).toEqual(["plugin", "hub"]);
    expect(r.unreadable).toBe(1);
  });
});
