import type { EvalResult } from "./results.ts";

/**
 * Reads `results.jsonl` and says what two sides did on the same tasks. The rule was fixed before
 * the first run (#911): the challenger wins only when quality did not drop AND it is equal or
 * better on cost, wall time, first-pass approval and dispatches. A difference smaller than the
 * spread between repeats is a tie, except in the share of runs that reach the target, where any
 * difference counts. A metric without data is `inconclusive`, never a tie.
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

/**
 * What a side is compared by; null = it cannot be. A run without the value may be the one that would
 * change the answer, so one is enough. Not for the score of a FAILED run: a broken build has none,
 * and `reached` already counts that run against its side.
 */
function comparable(metric: Metric, rs: EvalResult[]): Stat | null {
  const missing = rs.filter((r) => METRICS[metric].of(r) === undefined);
  if (rs.length === 0 || missing.some((r) => metric !== "score" || r.outcome !== "fail"))
    return null;
  // An inconclusive run may have reached the target, so its pages can be neither counted nor left out.
  if (metric === "cost") return comparable("reached", rs) && costPerPage(rs);
  // The share, not a median: the median of 0/1 hides every failure up to half of the runs. No
  // spread, so one run fewer is worse and one more is better, by the same rule.
  if (metric === "reached") return { n: rs.length, median: passedOf(rs) / rs.length, spread: 0 };
  return statOf(metric, rs);
}

const passedOf = (rs: EvalResult[]) => rs.filter((r) => r.outcome === "pass").length;

/**
 * What ALL the runs cost, failed ones included, over the pages of the runs that passed. It is one
 * number per side; its spread is the spread of a run's cost, on the same scale. Infinite when no
 * page reached the target: that side paid and got nothing. Every cost must be known.
 */
function costPerPage(rs: EvalResult[]): Stat {
  const costs = rs.map((r) => r.metrics.costUsd ?? 0);
  const pages = rs.filter((r) => r.outcome === "pass").reduce((n, r) => n + r.pages, 0);
  if (pages === 0) return { n: rs.length, median: Number.POSITIVE_INFINITY, spread: 0 };
  return {
    n: rs.length,
    median: costs.reduce((n, c) => n + c, 0) / pages,
    spread: ((stat(costs)?.spread ?? 0) * rs.length) / pages,
  };
}

export type Comparison = "better" | "worse" | "tie" | "inconclusive";

/** Two repeats at least: the spread of one run is 0, and would turn any noise into a win. */
export function compareStat(base: Stat | null, chal: Stat | null, higher: boolean): Comparison {
  if (!base || !chal || base.n < 2 || chal.n < 2) return "inconclusive";
  const diff = chal.median - base.median;
  if (Number.isNaN(diff)) return "inconclusive"; // neither side has a cost per page
  // The floor is for sums of equal costs that differ in the last bit.
  if (Math.abs(diff) < Math.max(base.spread, chal.spread, 1e-9)) return "tie";
  return diff > 0 === higher ? "better" : "worse";
}

interface Row {
  task: string;
  side: string;
  runs: number;
  passed: number;
  failed: number;
  inconclusive: number;
  /** Scored a second time because the server answered 5xx, whatever the outcome. */
  retried: number;
  score: Stat | null;
  wallSeconds: Stat | null;
  /** Null when a run has no cost or is inconclusive, or when no page reached the target. */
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
  /** Lines of a commit that was scored again later; only the last one counts. */
  replaced: Array<{ run: EvalResult; metricsDiffer: boolean }>;
  comparisons: Array<{
    task: string;
    metrics: Record<string, Comparison>;
    /** Which runs had no value for a metric, for the reader of the decision. */
    missing: string[];
    note?: string;
  }>;
  decision: { result: "wins" | "does not win" | "tie" | "inconclusive"; why: string };
  unreadable: number;
}

function rowOf(task: string, side: string, rs: EvalResult[]): Row {
  const count = (o: EvalResult["outcome"]) => rs.filter((r) => r.outcome === o).length;
  const unpriced = rs.filter((r) => r.metrics.costUsd === undefined).length;
  const cost = costPerPage(rs).median;
  let costNote: string | undefined;
  if (unpriced > 0) costNote = `cost missing on ${unpriced} of ${rs.length} runs`;
  else if (count("inconclusive") > 0)
    costNote = `${count("inconclusive")} of ${rs.length} runs inconclusive`;
  else if (cost === Number.POSITIVE_INFINITY) costNote = "no page reached the target";
  return {
    task,
    side,
    runs: rs.length,
    passed: passedOf(rs),
    failed: count("fail"),
    inconclusive: count("inconclusive"),
    retried: rs.filter((r) => r.retry).length,
    score: statOf("score", rs),
    wallSeconds: statOf("wall time", rs),
    costPerPage: costNote ? null : cost,
    ...(costNote ? { costNote } : {}),
  };
}

/**
 * One agent run counts once. The results carry no run id, so a run is its task, side and commit, and
 * the last line in the file wins. Two agent runs can share a commit: both committed nothing, so both
 * are scored on the start. Merging them would hide a failure. Their metrics tell them apart, since one
 * run has one cost and one duration, and `decide` then refuses to answer.
 */
function onePerRun(lines: EvalResult[]): Pick<EvalReport, "replaced"> & { results: EvalResult[] } {
  const last = new Map<string, EvalResult>();
  const key = (r: EvalResult) => JSON.stringify([r.task, r.side, r.commit]);
  for (const r of lines) last.set(key(r), r);
  const replaced = lines.flatMap((run) => {
    const kept = last.get(key(run)) as EvalResult;
    const [a, b] = [JSON.stringify(run.metrics), JSON.stringify(kept.metrics)];
    const metricsDiffer = a !== b && a !== "{}" && b !== "{}"; // "{}": scored without --metrics
    return kept === run ? [] : [{ run, metricsDiffer }];
  });
  return { results: [...last.values()], replaced };
}

export function buildReport(
  { results: lines, unreadable }: { results: EvalResult[]; unreadable: number },
  sides: Sides,
): EvalReport {
  const { results, replaced } = onePerRun(lines);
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
    // One side run as two plugin commits is two contestants in one row. Per side: the two sides'
    // versions always differ. A line with no sideVersion (`eval score`) is a version nobody knows.
    const mixed = [base, chal].flatMap((rs) => {
      const versions = [...new Set(rs.map((r) => r.sideVersion ?? "unknown"))];
      return versions.length > 1 ? [`${rs[0]?.side} ran as ${versions.join(", ")}`] : [];
    });
    const metrics: Record<string, Comparison> = {};
    for (const m of Object.keys(METRICS) as Metric[])
      metrics[m] =
        rulers.size > 1 || mixed.length > 0
          ? "inconclusive"
          : compareStat(comparable(m, base), comparable(m, chal), METRICS[m].higher);
    const missing = (Object.keys(METRICS) as Metric[]).flatMap((m) =>
      [base, chal].flatMap((rs) => {
        const n = rs.filter((r) => METRICS[m].of(r) === undefined).length;
        return n > 0 ? [`${m} missing on ${n} of ${rs.length} ${rs[0]?.side} runs on ${task}`] : [];
      }),
    );
    const notes = [
      ...(rulers.size > 1
        ? [
            "scored with different parity versions, goldens or task files: score them again together",
          ]
        : []),
      ...(mixed.length > 0
        ? [`${mixed.join("; ")}: keep one version of a side per results file`]
        : []),
    ];
    return { task, metrics, missing, ...(notes.length ? { note: notes.join("; ") } : {}) };
  });

  return {
    rows: tasks.flatMap((t) =>
      names.filter((s) => of(t, s).length > 0).map((s) => rowOf(t, s, of(t, s))),
    ),
    notPassed: results.filter((r) => r.outcome !== "pass"),
    replaced,
    comparisons,
    decision: decide(comparisons, sides, unreadable, replaced),
    unreadable,
  };
}

/** Per task, not averaged: one task where the challenger is worse is enough not to win. */
function decide(
  comparisons: EvalReport["comparisons"],
  { baseline, challenger }: Sides,
  unreadable: number,
  replaced: EvalReport["replaced"],
): EvalReport["decision"] {
  const list = (v: Comparison) =>
    comparisons
      .flatMap((c) =>
        Object.keys(c.metrics)
          .filter((m) => c.metrics[m] === v)
          .map((m) => `${m} on ${c.task}`),
      )
      .join(", ");
  const missing = comparisons.flatMap((c) => c.missing).join(", ");
  const but = missing ? ` (${missing})` : "";
  if (unreadable > 0)
    return { result: "inconclusive", why: `${unreadable} unreadable line(s) in the results file` };
  const unclear = replaced
    .filter((x) => x.metricsDiffer && [baseline, challenger].includes(x.run.side))
    .map(({ run: r }) => `${r.task} ${r.side} ${r.commit.slice(0, 8)}`);
  if (unclear.length > 0)
    return {
      result: "inconclusive",
      why: `one commit with different metrics may be two agent runs: ${unclear.join(", ")}`,
    };
  if (comparisons.length === 0) return { result: "inconclusive", why: "no results" };
  if (list("worse"))
    return { result: "does not win", why: `${challenger} is worse: ${list("worse")}${but}` };
  if (list("inconclusive"))
    return {
      result: "inconclusive",
      why: `not enough comparable data: ${list("inconclusive")}${but}`,
    };
  if (!list("better"))
    return {
      result: "tie",
      why: `no difference larger than the spread, against ${baseline}${but}`,
    };
  return {
    result: "wins",
    why: `${challenger} is better: ${list("better")}; worse on nothing${but}`,
  };
}

const num = (n: number) => String(Math.round(n * 100) / 100);
const show = (s: Stat | null, unit = "") =>
  s
    ? `${num(s.median)}${unit} (spread ${s.n < 2 ? "unknown" : num(s.spread)}, n=${s.n})`
    : "not measured";

export function formatReport(r: EvalReport, sides: Sides): string {
  const cells = (c: Array<string | number>) => `| ${c.join(" | ")} |`;
  const counted = ["Runs", "Pass", "Fail", "Inconclusive", "Retried"];
  const head = ["Task", "Side", ...counted, "Score", "Wall time"];
  const out = [
    cells([...head, "Cost per page that reached the target"]),
    cells([...head, ""].map(() => "---")),
  ];
  for (const x of r.rows) {
    const cost = x.costPerPage === null ? `not known: ${x.costNote}` : `$${num(x.costPerPage)}`;
    const counts = [x.runs, x.passed, x.failed, x.inconclusive, x.retried];
    out.push(cells([x.task, x.side, ...counts, show(x.score), show(x.wallSeconds, "s"), cost]));
  }
  if (r.notPassed.length > 0) out.push("", "Runs that did not pass:");
  for (const n of r.notPassed)
    out.push(
      `- ${n.task} ${n.side} ${n.commit.slice(0, 8)}: ${n.outcome}: ${n.reasons.join("; ")}`,
    );
  if (r.replaced.length > 0) out.push("", "Scored again, so not counted:");
  for (const { run: n, metricsDiffer } of r.replaced)
    out.push(
      `- ${n.task} ${n.side} ${n.commit.slice(0, 8)} of ${n.ts}: ${n.outcome}, score ${n.score ?? "none"}${metricsDiffer ? " (its metrics differ)" : ""}`,
    );
  out.push("", `${sides.challenger} against ${sides.baseline}:`);
  for (const c of r.comparisons) {
    const m = Object.keys(c.metrics).map((k) => `${k} ${c.metrics[k]}`);
    out.push(`- ${c.task}: ${m.join(", ")}${c.note ? ` (${c.note})` : ""}`);
  }
  out.push("", `Decision: ${r.decision.result}: ${r.decision.why}`);
  return out.join("\n");
}
