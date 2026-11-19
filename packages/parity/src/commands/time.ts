import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseEvents } from "../timeline/compute.ts";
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
