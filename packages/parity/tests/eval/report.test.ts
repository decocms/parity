import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildReport, compareStat, formatReport, stat } from "../../src/eval/report.ts";
import { type EvalResult, appendResult, readResults } from "../../src/eval/results.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const SIDES = { baseline: "plugin", challenger: "hub" };
let commits = 0;
/** Each result is another agent run, so another commit, unless the test says otherwise. */
const result = (over: Partial<EvalResult> = {}): EvalResult => ({
  ts: "2026-01-01T00:00:00Z",
  task: "home",
  side: "plugin",
  commit: String(++commits).padStart(40, "0"),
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

describe("retries", () => {
  it("shows how many results needed one, whatever their outcome", () => {
    const retry = {
      reason: "the server answered 5xx: GET / (500)",
      first: { score: 80, serverErrors: ["GET / (500)"] },
    };
    const r = report([result(), result({ retry }), result({ retry, outcome: "fail" })]);
    expect(r.rows).toMatchObject([{ runs: 3, passed: 2, failed: 1, retried: 2 }]);
    const [head, , row] = formatReport(r, SIDES)
      .split("\n")
      .map((l) => l.split(" | "));
    expect(row?.[head?.indexOf("Retried") ?? -1]).toBe("2");
  });
});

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

/** `passed` of `n` runs reach the target, on one page each. */
const runs = (side: string, passed: number, n: number, costUsd = 10) =>
  Array.from({ length: n }, (_, i) =>
    result({ side, pages: 1, outcome: i < passed ? "pass" : "fail", ...metrics({ costUsd }) }),
  );

describe("the share of runs that reach the target", () => {
  it.each([
    [5, 3, 5, "worse"],
    [3, 2, 3, "worse"],
    [2, 1, 3, "worse"],
    [3, 5, 5, "better"],
    [2, 3, 3, "better"],
    [1, 2, 3, "better"],
    [2, 2, 3, "tie"],
  ])("plugin %i, hub %i, of %i runs: %s", (plugin, hub, n, verdict) => {
    const r = report([...runs("plugin", plugin, n), ...runs("hub", hub, n)]);
    expect(r.comparisons[0]?.metrics.reached).toBe(verdict);
  });

  it("a cheaper run does not win when the page that reached the target costs more", () => {
    const r = report([...runs("plugin", 5, 5), ...runs("hub", 3, 5, 9)]); // $10 against $15
    expect(r.comparisons[0]?.metrics).toMatchObject({ reached: "worse", cost: "worse" });
    expect(r.decision.result).toBe("does not win");
  });

  it("the spread of the cost is on the same scale as the cost", () => {
    // $10 a page against $12, and the hub's runs differ by $4: noise.
    const hub = [10, 14].map((c) => result({ side: "hub", pages: 1, ...metrics({ costUsd: c }) }));
    const r = report([...runs("plugin", 2, 2), ...hub]);
    expect(r.comparisons[0]?.metrics.cost).toBe("tie");
  });

  it("a side that never reached the target has no cost to win with", () => {
    const cost = (plugin: number, hub: number) =>
      report([...runs("plugin", plugin, 2), ...runs("hub", hub, 2, 1)]).comparisons[0]?.metrics
        .cost;
    expect(cost(2, 0)).toBe("worse");
    expect(cost(0, 2)).toBe("better");
    expect(cost(0, 0)).toBe("inconclusive");
  });
});

describe("a commit scored again", () => {
  const twice = (over: Partial<EvalResult>) => {
    const r = result(over);
    return [r, { ...r, ts: "2026-01-02T00:00:00Z" }];
  };

  it("is one run, not two repeats, and its cost counts once", () => {
    const r = report([...twice({}), ...twice({ side: "hub", ...metrics({ costUsd: 5 }) })]);
    expect(r.decision.result).toBe("inconclusive");
    expect(r.rows.map((x) => [x.side, x.runs, x.costPerPage])).toEqual([
      ["hub", 1, 2.5],
      ["plugin", 1, 5],
    ]);
  });

  it("keeps the latest line and lists the replaced one", () => {
    const old = both(metrics({ costUsd: 5 })).map((x) => ({ ...x, parityVersion: "0" }));
    expect(report([...old, result()]).decision.result).toBe("inconclusive");
    const r = report([...old, ...old.map((x) => ({ ...x, parityVersion: "1" }))]);
    expect(r.decision.result).toBe("wins");
    expect(r.replaced.map((x) => x.run)).toEqual(old);
    expect(formatReport(r, SIDES)).toContain("Scored again, so not counted:");
  });

  it("two agent runs that both committed nothing do not become one failure", () => {
    // 2 of 4 against 3 of 5 is worse, but merged it would read as 2 of 3, better.
    const stuck = result({ side: "hub", outcome: "fail", pages: 1 });
    const hub = [...runs("hub", 2, 2), stuck, { ...stuck, ...metrics({ costUsd: 7 }) }];
    const r = report([...runs("plugin", 3, 5), ...hub]);
    expect(r.decision.result).toBe("inconclusive");
    expect(r.decision.why).toContain("may be two agent runs");
    expect(formatReport(r, SIDES)).toContain("its metrics differ");
  });

  it("scoring again to add the metrics that were missing is still one run", () => {
    const all = both(metrics({ costUsd: 5 }));
    const r = report([...all.map((x) => ({ ...x, metrics: {} })), ...all]);
    expect(r.decision.result).toBe("wins");
  });

  it("the same commit on the other side or another task is another run", () => {
    const r = result();
    expect(report([r, { ...r, side: "hub" }, { ...r, task: "plp" }]).replaced).toEqual([]);
  });
});

describe("runs without a value", () => {
  it("a cost missing on one run of three is not a better cost", () => {
    const hub = runs("hub", 3, 3, 5);
    const r = report([...runs("plugin", 3, 3), ...hub.slice(1), { ...hub[0]!, metrics: {} }]);
    expect(r.comparisons[0]?.metrics.cost).toBe("inconclusive");
    expect(r.decision.result).toBe("inconclusive");
    expect(r.decision.why).toContain("cost missing on 1 of 3 hub runs on home");
  });

  it("inconclusive runs do not leave a win to the others", () => {
    const hub = runs("hub", 5, 5, 5).map((x, i) =>
      i < 3 ? { ...x, outcome: "inconclusive" as const, score: null } : x,
    );
    const r = report([...runs("plugin", 5, 5), ...hub]);
    expect(r.decision.result).toBe("inconclusive");
    expect(r.decision.why).toContain("reached missing on 3 of 5 hub runs on home");
    // $25 over the 2 pages known to have passed would read as "worse".
    expect(r.comparisons[0]?.metrics.cost).toBe("inconclusive");
    expect(r.rows[0]).toMatchObject({ side: "hub", costNote: "3 of 5 runs inconclusive" });
  });

  it("a failed run without a score still lets the rest decide, and the decision says so", () => {
    const plugin = runs("plugin", 2, 3).map((x) =>
      x.outcome === "fail" ? { ...x, score: null } : x,
    );
    const r = report([...plugin, ...runs("hub", 3, 3)]);
    expect(r.comparisons[0]?.metrics.score).toBe("tie");
    expect(r.decision.result).toBe("wins");
    expect(r.decision.why).toContain("score missing on 1 of 3 plugin runs on home");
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
      why: "not enough comparable data: dispatches on home (dispatches missing on 2 of 2 hub runs on home)",
    });
    expect(report(both(metrics({ costUsd: 5 })), 1).decision.result).toBe("inconclusive");
  });

  it("results scored with another golden are not compared", () => {
    const r = report(both({ ...metrics({ costUsd: 5 }), goldenSha256: "other" }));
    expect(r.decision.result).toBe("inconclusive");
    expect(r.comparisons[0]?.note).toContain("score them again");
  });

  it("one side run at two plugin commits is not compared; two sides at different commits are", () => {
    const a = "a".repeat(40);
    const b = "b".repeat(40);
    // Without the check, the hub's cheaper runs win against a plugin row that pools two plugins.
    const pooled = [
      result({ sideVersion: a }),
      result({ sideVersion: b }),
      result({ side: "hub", sideVersion: "h", ...metrics({ costUsd: 5 }) }),
      result({ side: "hub", sideVersion: "h", ...metrics({ costUsd: 5 }) }),
    ];
    const r = report(pooled);
    expect(r.comparisons).toHaveLength(1);
    expect(Object.values(r.comparisons[0]?.metrics ?? {})).toEqual(Array(6).fill("inconclusive"));
    expect(r.comparisons[0]?.note).toBe(
      `plugin ran as ${a}, ${b}: keep one version of a side per results file`,
    );
    expect(r.decision.result).toBe("inconclusive");
    // The false positive: each side at one version of its own is the comparison eval exists for.
    const apart = pooled.map((x) => (x.side === "plugin" ? { ...x, sideVersion: a } : x));
    expect(report(apart).decision.result).toBe("wins");
    expect(report(apart).comparisons[0]?.note).toBeUndefined();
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

  it("equal costs that add up differently in floating point tie", () => {
    const r = report([...runs("plugin", 3, 3, 0.1), ...runs("hub", 5, 5, 0.1)]);
    expect(r.comparisons[0]?.metrics.cost).toBe("tie");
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
