import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseEvents } from "../timeline/compute.ts";
import {
  type StepsCompare,
  type StepsReport,
  type StepsResult,
  compareSteps,
  computeSteps,
} from "../timeline/steps.ts";
import { type TimeReport, computeTime } from "../timeline/time.ts";
import { loadUsage } from "./timeline.ts";

/**
 * `parity time [--dir .parity]` — how long a migration took, how much of it was
 * work, and why it stopped. Exit 0 report, 2 "no data" (missing/empty log, or a
 * round that has no events): an empty log is never printed as "0h active".
 */
export interface TimeOptions {
  dir: string;
  json?: boolean;
  round?: string;
  transcripts?: string;
  /** `--steps`: per kind of step instead of per phase (#1072). */
  steps?: boolean;
  top?: string;
  /** Another migration's (or round's copy of) `.parity`, compared kind by kind. */
  compare?: string;
}

/** What `parity time --steps --json` prints. */
export function stepsReport(dir: string, o: { top?: number } = {}): StepsResult {
  const file = join(resolve(dir), "events.jsonl");
  if (!existsSync(file)) return { noData: true, reason: `${file} does not exist` };
  return computeSteps(parseEvents(readFileSync(file, "utf8")).events, o);
}

const pct = (x: number | null) => (x === null ? "unknown" : `${Math.round(x * 100)}%`);
const sec = (ms: number) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : h(ms));

export function renderSteps(t: StepsReport, cmp?: { other: string; result: StepsCompare }): string {
  const L = [
    `parity time --steps — ${h(t.wallMs)} wall; work ${h(t.work.wallMs)} wall, ${h(t.work.summedMs)} summed (spans overlap: several at once); waiting ${h(t.waiting.wallMs)} (${pct(t.waiting.share)} of the wall time)`,
  ];
  for (const n of t.notes) L.push(`  note: ${n}`);
  L.push("", "By kind (n, total, median, p90; failed; not closed)");
  for (const k of t.kinds)
    L.push(
      `  ${k.kind.padEnd(24)} n=${String(k.n).padStart(4)} ${sec(k.totalMs).padStart(8)} ${sec(k.medianMs).padStart(7)} ${sec(k.p90Ms).padStart(7)}${k.failed ? `  failed ${k.failed}` : ""}${k.open ? `  not closed ${k.open}` : ""}`,
    );
  L.push("", "Longest");
  for (const s of t.longest)
    L.push(
      `  ${sec(s.ms).padStart(7)}  ${s.kind}${s.role ? ` ${s.role}` : ""}${s.name && !s.kind.endsWith(s.name) ? ` ${s.name}` : ""}${s.card ? ` card ${s.card}` : s.page ? ` page ${s.page}` : ""}${s.result ? ` → ${s.result}` : ""}  (${s.startedAt})`,
    );
  const r = t.redone;
  L.push("", `Done again: ${h(r.totalMs)}`);
  for (const x of r.sameCommit)
    L.push(`  ${x.kind} ×${x.n} on ${x.sha.slice(0, 10)}: ${sec(x.extraMs)} past the first`);
  for (const x of r.afterFailure)
    L.push(`  ${x.kind} on ${x.on}: ${x.failed} failed attempt(s), ${sec(x.lostMs)}`);
  if (!r.sameCommit.length && !r.afterFailure.length) L.push("  none seen");
  L.push("", "Waiting by reason (wall / summed; not closed)");
  for (const w of t.waiting.byReason)
    L.push(
      `  ${w.reason.padEnd(16)} ${h(w.wallMs).padStart(8)} ${h(w.summedMs).padStart(8)}  n=${w.n}${w.open ? `  not closed ${w.open}` : ""}`,
    );
  if (!t.waiting.byReason.length) L.push("  none recorded");
  if (t.open.count) {
    L.push(
      "",
      `Not closed: ${t.open.count} (a killed process, or still running; never counted as work)`,
    );
    for (const s of t.open.oldest)
      L.push(`  ${s.kind}${s.role ? ` ${s.role}` : ""} since ${s.startedAt}`);
  }
  if (cmp) {
    L.push("", `Compared with ${cmp.other} (total this − other)`);
    for (const k of cmp.result.kinds)
      L.push(
        `  ${k.kind.padEnd(24)} ${k.b ? h(k.b.totalMs) : "—"}`.padEnd(36) +
          ` vs ${k.a ? h(k.a.totalMs) : "—"}`.padEnd(12) +
          (k.deltaMs === null
            ? " only on one side"
            : ` ${k.deltaMs >= 0 ? "+" : "-"}${h(Math.abs(k.deltaMs))}`),
      );
  }
  return L.join("\n");
}

function stepsCommand(opts: TimeOptions): number {
  const top = opts.top === undefined ? undefined : Number(opts.top);
  if (top !== undefined && !(Number.isInteger(top) && top > 0)) {
    console.error(`parity time: --top "${opts.top}" is not a positive integer`);
    return 2;
  }
  const t = stepsReport(opts.dir, { top });
  if (t.noData) {
    console.error(`parity time: no data — ${t.reason}`);
    return 2;
  }
  let cmp: { other: string; result: StepsCompare } | undefined;
  if (opts.compare) {
    const o = stepsReport(opts.compare, { top });
    if (o.noData) {
      console.error(`parity time: --compare ${opts.compare}: no data — ${o.reason}`);
      return 2;
    }
    // `a` is the other one, `b` this one: the delta reads as "this run took that much more".
    cmp = { other: opts.compare, result: compareSteps(o, t) };
  }
  console.log(
    opts.json ? JSON.stringify(cmp ? { ...t, compare: cmp.result } : t) : renderSteps(t, cmp),
  );
  return 0;
}

/** The same JSON the command prints — shared with the MCP tool and the hub route. */
export function timeReport(
  dir: string,
  o: { round?: number; transcripts?: string } = {},
): TimeReport {
  const file = join(resolve(dir), "events.jsonl");
  if (!existsSync(file)) return { noData: true, reason: `${file} does not exist` };
  const { events } = parseEvents(readFileSync(file, "utf8"));
  const first = Date.parse(events[0]?.ts ?? "");
  const last = Date.parse(events.at(-1)?.ts ?? "");
  const usage = events.length
    ? loadUsage(events, [first, last], o.transcripts ? [resolve(o.transcripts)] : [])
    : undefined;
  return computeTime(events, { round: o.round }, usage);
}

const h = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
};
const k = (n: number) =>
  n >= 1e6
    ? `${(n / 1e6).toFixed(2)}M`
    : n >= 1e3
      ? `${(n / 1e3).toFixed(1)}k`
      : String(Math.round(n));
const reasons = (b: Record<string, number | undefined>) =>
  Object.entries(b)
    .sort((x, y) => (y[1] ?? 0) - (x[1] ?? 0))
    .map(([r, v]) => `${r} ${h(v ?? 0)}`)
    .join(", ") || "none";

export function renderTime(t: Extract<TimeReport, { noData: false }>): string {
  const L = [
    `parity time — ${t.scope}: ${h(t.wallMs)} wall, ${h(t.activeMs)} active, ${h(t.haltMs.totalMs)} stopped (${reasons(t.haltMs.byReason)})`,
  ];
  for (const n of t.notes) L.push(`  note: ${n}`);
  L.push("", "Phases (wall / active / stopped)");
  for (const p of t.phases)
    L.push(
      `  ${p.phase.padEnd(28)} ${h(p.wallMs).padStart(8)} ${h(p.activeMs).padStart(8)} ${h(p.haltMs.totalMs).padStart(8)}`,
    );
  if (t.rounds.length) {
    L.push("", "Rounds (wall / active / stopped)");
    for (const r of t.rounds)
      L.push(
        `  round ${String(r.round).padEnd(4)} ${h(r.wallMs).padStart(8)} ${h(r.activeMs).padStart(8)} ${h(r.haltMs.totalMs).padStart(8)}  ${reasons(r.haltMs.byReason)}`,
      );
  }
  const g = t.gate;
  L.push(
    "",
    g.commits
      ? `Gated commits: ${g.gated} of ${g.commits} (${g.ungated} before any recorded gate baseline)`
      : "Gated commits: none seen in this window",
  );
  if (g.noBaselineRuns)
    L.push(`  gate ran with NO baseline ${g.noBaselineRuns} time(s): it compared nothing`);
  if (t.work.length) {
    L.push("", "Work time by agent x outcome (n, median, p90)");
    for (const w of t.work)
      L.push(
        `  ${w.agent.padEnd(18)} ${w.outcome.padEnd(10)} n=${String(w.n).padStart(3)}  ${h(w.medianMs).padStart(7)}  ${h(w.p90Ms).padStart(7)}`,
      );
    if (t.agentsUnfinished)
      L.push(
        `  ${t.agentsUnfinished} run(s) never reported a stop: not timed, not counted as zero`,
      );
  }
  if (t.tokens) {
    L.push(
      "",
      `Tokens (${t.tokens.coverage.runsMeasured}/${t.tokens.coverage.runsTotal} runs measured)`,
    );
    for (const a of t.tokens.byAgent)
      L.push(`  ${a.agent.padEnd(18)} ${k(a.tokens.total).padStart(8)}  (${a.measured}/${a.runs})`);
    const o = t.tokens.orchestrator;
    L.push(
      o
        ? `  ${"orchestrator".padEnd(18)} ${k(o.tokens.total).padStart(8)}  (${o.turns} turns, peak context ${k(o.peakInput)}, cache-read ${k(o.tokens.cacheRead)}; ${Object.keys(o.byModel).join(", ")})`
        : `  ${"orchestrator".padEnd(18)} not measured (no main-thread transcript in the window)`,
    );
    L.push("  by account label:");
    for (const a of t.tokens.byLabel)
      L.push(`    ${a.label.padEnd(18)} ${k(a.tokens.total).padStart(8)}`);
  }
  return L.join("\n");
}

export function timeCommand(opts: TimeOptions): number {
  if (opts.steps) return stepsCommand(opts);
  if (opts.compare || opts.top) {
    console.error("parity time: --top and --compare go with --steps");
    return 2;
  }
  const round = opts.round === undefined ? undefined : Number(opts.round);
  if (round !== undefined && !Number.isInteger(round)) {
    console.error(`parity time: --round "${opts.round}" is not an integer`);
    return 2;
  }
  const t = timeReport(opts.dir, { round, transcripts: opts.transcripts });
  if (t.noData) {
    console.error(`parity time: no data — ${t.reason}`);
    return 2;
  }
  console.log(opts.json ? JSON.stringify(t) : renderTime(t));
  return 0;
}
