import type { EvalResult } from "./results.ts";

/**
 * Reads `results.jsonl` and says what two sides did on the same tasks. The rule was fixed before
 * the first run (#911): the challenger wins only when quality did not drop AND it is equal or
 * better on cost, wall time, first-pass approval and dispatches. A difference smaller than the
 * spread between repeats is a tie, and a metric without data is `inconclusive`, never a tie.
 */

export interface Stat {
  n: number;
  median: number;
  /** max - min. */
  spread: number;
}

export function stat(values: number[]): Stat | null {
  if (values.length === 0) return null;
  const v = [...values].sort((a, b) => a - b);
  const at = (i: number) => v[i] as number;
  const mid = v.length >> 1;
  return {
    n: v.length,
    median: v.length % 2 ? at(mid) : (at(mid - 1) + at(mid)) / 2,
    spread: at(v.length - 1) - at(0),
  };
}

/**
 * Per run, `undefined` = not measured. A cheated score is not a score: it would raise the median of
 * the side that cheated. The run still counts as one that did not reach the target.
 */
const METRICS = {
  score: {
    higher: true,
    of: (r: EvalResult) => (r.authenticity?.status === "fail" ? undefined : (r.score ?? undefined)),
  },
  reached: {
    higher: true,
    of: (r: EvalResult) =>
      r.outcome === "inconclusive" ? undefined : r.outcome === "pass" ? 1 : 0,
  },
  cost: { higher: false, of: (r: EvalResult) => r.metrics.costUsd },
  "wall time": { higher: false, of: (r: EvalResult) => r.metrics.wallSeconds },
  "first-pass approval": { higher: true, of: (r: EvalResult) => r.metrics.firstPassApproval },
  dispatches: { higher: false, of: (r: EvalResult) => r.metrics.dispatches },
};
type Metric = keyof typeof METRICS;

const statOf = (metric: Metric, rs: EvalResult[]) =>
  stat(rs.map(METRICS[metric].of).filter((v) => v !== undefined));

export type Comparison = "better" | "worse" | "tie" | "inconclusive";

/** Two repeats at least: the spread of one run is 0, and would turn any noise into a win. */
export function compareStat(base: Stat | null, chal: Stat | null, higher: boolean): Comparison {
  if (!base || !chal || base.n < 2 || chal.n < 2) return "inconclusive";
  const diff = chal.median - base.median;
  if (diff === 0 || Math.abs(diff) < Math.max(base.spread, chal.spread)) return "tie";
  return diff > 0 === higher ? "better" : "worse";
}

interface Row {
  task: string;
  side: string;
  runs: number;
  passed: number;
  failed: number;
  inconclusive: number;
  score: Stat | null;
  wallSeconds: Stat | null;
  /**
   * What ALL the side's runs cost, failed ones included, over the pages of the runs that passed.
   * Null when a run's cost is missing (the sum would be too low) or no page reached the target.
   */
  costPerPage: number | null;
  costNote?: string;
}

interface Sides {
  baseline: string;
  challenger: string;
}

interface EvalReport {
  rows: Row[];
  /** Every run that is not a pass, so none disappears into an average. */
  notPassed: EvalResult[];
  comparisons: Array<{ task: string; metrics: Record<string, Comparison>; note?: string }>;
  decision: { result: "wins" | "does not win" | "tie" | "inconclusive"; why: string };
  unreadable: number;
}

function rowOf(task: string, side: string, rs: EvalResult[]): Row {
  const count = (o: EvalResult["outcome"]) => rs.filter((r) => r.outcome === o).length;
  const unpriced = rs.filter((r) => r.metrics.costUsd === undefined).length;
  const pages = rs.filter((r) => r.outcome === "pass").reduce((n, r) => n + r.pages, 0);
  let costNote: string | undefined;
  if (unpriced > 0) costNote = `cost missing on ${unpriced} of ${rs.length} runs`;
  else if (pages === 0) costNote = "no page reached the target";
  return {
    task,
    side,
    runs: rs.length,
    passed: count("pass"),
    failed: count("fail"),
    inconclusive: count("inconclusive"),
    score: statOf("score", rs),
    wallSeconds: statOf("wall time", rs),
    costPerPage: costNote ? null : rs.reduce((n, r) => n + (r.metrics.costUsd ?? 0), 0) / pages,
    ...(costNote ? { costNote } : {}),
  };
}

export function buildReport(
  { results, unreadable }: { results: EvalResult[]; unreadable: number },
  sides: Sides,
): EvalReport {
  const tasks = [...new Set(results.map((r) => r.task))].sort();
  const names = [...new Set(results.map((r) => r.side))].sort();
  const of = (task: string, side: string) =>
    results.filter((r) => r.task === task && r.side === side);

  const comparisons = tasks.map((task) => {
    const base = of(task, sides.baseline);
    const chal = of(task, sides.challenger);
    // Another parity, golden or task file is another ruler.
    const rulers = new Set(
      [...base, ...chal].map((r) => [r.parityVersion, r.goldenSha256, r.taskSha256].join(" ")),
    );
    const metrics: Record<string, Comparison> = {};
    for (const m of Object.keys(METRICS) as Metric[])
      metrics[m] =
        rulers.size > 1
          ? "inconclusive"
          : compareStat(statOf(m, base), statOf(m, chal), METRICS[m].higher);
    const note =
      "scored with different parity versions, goldens or task files: score them again together";
    return { task, metrics, ...(rulers.size > 1 ? { note } : {}) };
  });

  return {
    rows: tasks.flatMap((t) =>
      names.filter((s) => of(t, s).length > 0).map((s) => rowOf(t, s, of(t, s))),
    ),
    notPassed: results.filter((r) => r.outcome !== "pass"),
    comparisons,
    decision: decide(comparisons, sides, unreadable),
    unreadable,
  };
}

/** Per task, not averaged: one task where the challenger is worse is enough not to win. */
function decide(
  comparisons: EvalReport["comparisons"],
  { baseline, challenger }: Sides,
  unreadable: number,
): EvalReport["decision"] {
  const list = (v: Comparison) =>
    comparisons
      .flatMap((c) =>
        Object.keys(c.metrics)
          .filter((m) => c.metrics[m] === v)
          .map((m) => `${m} on ${c.task}`),
      )
      .join(", ");
  if (unreadable > 0)
    return { result: "inconclusive", why: `${unreadable} unreadable line(s) in the results file` };
  if (comparisons.length === 0) return { result: "inconclusive", why: "no results" };
  if (list("worse"))
    return { result: "does not win", why: `${challenger} is worse: ${list("worse")}` };
  if (list("inconclusive"))
    return { result: "inconclusive", why: `not enough comparable data: ${list("inconclusive")}` };
  if (!list("better"))
    return { result: "tie", why: `no difference larger than the spread, against ${baseline}` };
  return { result: "wins", why: `${challenger} is better: ${list("better")}; worse on nothing` };
}

const num = (n: number) => String(Math.round(n * 100) / 100);
const show = (s: Stat | null, unit = "") =>
  s
    ? `${num(s.median)}${unit} (spread ${s.n < 2 ? "unknown" : num(s.spread)}, n=${s.n})`
    : "not measured";

export function formatReport(r: EvalReport, sides: Sides): string {
  const cells = (c: Array<string | number>) => `| ${c.join(" | ")} |`;
  const head = ["Task", "Side", "Runs", "Pass", "Fail", "Inconclusive", "Score", "Wall time"];
  const out = [
    cells([...head, "Cost per page that reached the target"]),
    cells([...head, ""].map(() => "---")),
  ];
  for (const x of r.rows) {
    const cost = x.costPerPage === null ? `not known: ${x.costNote}` : `$${num(x.costPerPage)}`;
    const counts = [x.runs, x.passed, x.failed, x.inconclusive];
    out.push(cells([x.task, x.side, ...counts, show(x.score), show(x.wallSeconds, "s"), cost]));
  }
  if (r.notPassed.length > 0) out.push("", "Runs that did not pass:");
  for (const n of r.notPassed)
    out.push(
      `- ${n.task} ${n.side} ${n.commit.slice(0, 8)}: ${n.outcome}: ${n.reasons.join("; ")}`,
    );
  out.push("", `${sides.challenger} against ${sides.baseline}:`);
  for (const c of r.comparisons) {
    const m = Object.keys(c.metrics).map((k) => `${k} ${c.metrics[k]}`);
    out.push(`- ${c.task}: ${m.join(", ")}${c.note ? ` (${c.note})` : ""}`);
  }
  out.push("", `Decision: ${r.decision.result}: ${r.decision.why}`);
  return out.join("\n");
}
