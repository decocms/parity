import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  type Prices,
  type Timeline,
  type Usage,
  computeTimeline,
  pairRuns,
  parseEvents,
  parseSince,
  selectEvents,
} from "../timeline/compute.ts";
import { type TranscriptUsage, mergeUsage, readTranscript } from "../timeline/transcript.ts";

/**
 * `parity timeline [--dir .parity]` — where did a migration's time and tokens go.
 * Reads `<dir>/events.jsonl` (agent-start / agent-stop / measure / phase-change /
 * paused / score …) and the Claude Code transcripts the agent events point at.
 * Exit 0 report printed, 2 nothing to report. Never prints an all-zero table.
 */
export interface TimelineOptions {
  dir: string;
  json?: boolean;
  since?: string;
  round?: string;
  transcripts?: string;
  prices?: string;
}

const expand = (p: string) => (p.startsWith("~") ? homedir() + p.slice(1) : p);

export function findSubagentTranscript(
  agentId: string,
  hint: string | undefined,
  sessionTranscript: string | undefined,
  dirs: string[],
): string | null {
  const cands: string[] = [];
  if (hint) cands.push(expand(hint));
  const roots = [...(sessionTranscript ? [dirname(expand(sessionTranscript))] : []), ...dirs];
  for (const r of roots) {
    if (sessionTranscript && r === dirname(expand(sessionTranscript))) {
      const s = expand(sessionTranscript);
      cands.push(join(dirname(s), basename(s, ".jsonl"), "subagents", `agent-${agentId}.jsonl`));
    }
    try {
      for (const d of readdirSync(r)) cands.push(join(r, d, "subagents", `agent-${agentId}.jsonl`));
    } catch {
      /* not a directory */
    }
  }
  return cands.find((c) => existsSync(c)) ?? null;
}

/** Each dispatch's transcript file (null = not found), and the session that dispatched it. */
export function runTranscriptFiles(
  events: ReturnType<typeof parseEvents>["events"],
  dirs: string[],
) {
  const { runs } = pairRuns(events);
  const sessionOf = new Map<string, string>();
  const hintOf = new Map<string, string>();
  for (const e of events) {
    if (e.type === "agent-start" && typeof e.id === "string" && typeof e.transcript === "string")
      sessionOf.set(e.id, e.transcript);
    if (
      e.type === "agent-stop" &&
      typeof e.agentId === "string" &&
      typeof e.agentTranscript === "string"
    )
      hintOf.set(e.agentId, e.agentTranscript);
  }
  const files = new Map<string, string | null>();
  for (const r of runs)
    files.set(
      r.key,
      r.agentId
        ? findSubagentTranscript(r.agentId, hintOf.get(r.agentId), sessionOf.get(r.key), dirs)
        : null,
    );
  return { runs, files, sessionOf };
}

export function loadUsage(
  events: ReturnType<typeof parseEvents>["events"],
  window: [number, number],
  dirs: string[],
): Usage {
  const { files, sessionOf } = runTranscriptFiles(events, dirs);
  const map = new Map<string, TranscriptUsage | null>();
  for (const [key, file] of files) map.set(key, file ? readTranscript(file) : null);
  const mains = new Set<string>([...sessionOf.values()].map(expand));
  for (const d of dirs) {
    try {
      for (const f of readdirSync(d)) if (f.endsWith(".jsonl")) mains.add(join(d, f));
    } catch {
      /* ignore */
    }
  }
  const parsed = [...mains]
    .map((f) => readTranscript(f))
    .filter((u): u is TranscriptUsage => u !== null);
  // undefined (not looked for) only when no transcript was recorded or named.
  const orchestrator = mains.size === 0 ? undefined : mergeUsage(parsed, window[0], window[1]);
  return { runs: map, orchestrator };
}

const dur = (ms: number) => {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h
    ? `${h}h${String(m).padStart(2, "0")}m`
    : m
      ? `${m}m${String(s % 60).padStart(2, "0")}s`
      : `${s}s`;
};
const pct = (x: number | null) => (x === null ? "n/a" : `${Math.round(x * 100)}%`);
const k = (n: number) =>
  n >= 1e6
    ? `${(n / 1e6).toFixed(2)}M`
    : n >= 1e3
      ? `${(n / 1e3).toFixed(1)}k`
      : String(Math.round(n));
const mb = (b: number) => (b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${(b / 1e3).toFixed(0)} kB`);
const trunc = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function renderTimeline(t: Timeline): string {
  const L: string[] = [];
  const iso = (x: number) => new Date(x).toISOString().slice(0, 19).replace("T", " ");
  L.push(
    `parity timeline — ${t.events.used} event(s)${t.events.used < t.events.total ? ` of ${t.events.total}` : ""}, ${iso(t.window.from)} → ${iso(t.window.to)} (${dur(t.window.wallMs)})`,
  );
  for (const n of t.notes) L.push(`  note: ${n}`);
  if (t.phases.length) {
    L.push("", "Phases (wall-clock)");
    for (const p of t.phases)
      L.push(
        `  ${p.phase.padEnd(16)} ${dur(p.ms)}${p.open ? "  (last recorded phase, to end of log)" : ""}`,
      );
  }
  if (t.rounds.length) {
    L.push("", "Rounds (first to next round's first event)");
    for (const r of t.rounds) L.push(`  round ${String(r.round).padEnd(4)} ${dur(r.ms)}`);
  }
  const a = t.agents;
  if (a.total) {
    L.push("", `Agents (${a.finished} finished of ${a.total} started)`);
    L.push("  type               runs  done   total  median  share-of-wall");
    for (const b of a.byType)
      L.push(
        `  ${b.agent.padEnd(18)} ${String(b.count).padStart(4)} ${String(b.finished).padStart(5)} ${(b.finished ? dur(b.totalMs) : "-").padStart(7)} ${(b.finished ? dur(b.medianMs) : "-").padStart(7)}  ${b.finished ? pct(b.shareOfWall) : "-"}`,
      );
    L.push("  longest:");
    for (const r of a.longest)
      L.push(
        `    ${dur(r.durationMs as number).padStart(7)}  ${r.agent}  ${trunc(r.task, 70)}${r.page ? `  [${r.page}]` : ""}`,
      );
    if (a.minutesPerCard.length) {
      L.push("  minutes per card, by kind (cards with a finished run):");
      for (const k of a.minutesPerCard)
        L.push(
          `    ${k.kind.padEnd(14)} ${k.minutesPerCard.toFixed(1).padStart(6)} min  (${k.cards} card(s))`,
        );
    }
    if (a.unmatched.length) {
      L.push(`  still running or never reported (${a.unmatched.length}, not counted as zero):`);
      for (const r of a.unmatched)
        L.push(`    ${r.agent}  ${trunc(r.task, 70)}  started ${iso(r.startMs)}`);
    }
  }
  if (t.gaps.length) {
    L.push("", "Scripts agents wrote, and the gaps they declared (probeGap)");
    L.push("  type               scripts  runs-with-script-and-no-gap  runs measured");
    for (const g of t.gaps)
      L.push(
        `  ${g.agent.padEnd(18)} ${String(g.scripts).padStart(7)}  ${String(g.withoutGap).padStart(27)}  ${g.measured}/${g.runs}`,
      );
    for (const g of t.gaps)
      for (const d of g.declared) L.push(`    ${g.agent}: ${d.gap}  (${trunc(d.task, 50)})`);
  }
  if (t.concurrency) {
    const c = t.concurrency;
    L.push("", `Concurrency (agent window ${dur(c.windowMs)}, peak ${c.peak})`);
    L.push(
      `  0 agents ${dur(c.zeroMs)} | 1 ${dur(c.oneMs)} | 2 ${dur(c.twoMs)} | 3+ ${dur(c.threePlusMs)}`,
    );
  }
  const mk = Object.entries(t.measure);
  if (mk.length) {
    L.push("", "Measurement (parity run / gate)");
    for (const [cmd, m] of mk)
      L.push(`  ${cmd.padEnd(8)} ${m.count}x, ${m.seconds.toFixed(0)}s total`);
  }
  if (t.pauses.list.length || t.pauses.tokenSwitches) {
    L.push(
      "",
      `Pauses: ${t.pauses.list.length}, ${dur(t.pauses.totalMs)} paused-to-resumed; token switches: ${t.pauses.tokenSwitches}`,
    );
    for (const p of t.pauses.list)
      if (p.ms === undefined) L.push(`  paused ${iso(p.from)} — no resume recorded`);
  }
  if (t.score.series.length) {
    L.push("", "Score over time");
    for (const s of t.score.series)
      L.push(
        `  +${s.elapsedMin.toFixed(0).padStart(4)}m  ${String(s.score).padStart(5)}  ${s.page}`,
      );
    for (const p of t.score.perPage)
      L.push(
        `  ${p.page}: ${p.points >= 0 ? "+" : ""}${p.points} in ${p.minutes.toFixed(0)}m${p.minutesPerPoint === null ? " (no gain: no minutes-per-point)" : ` = ${p.minutesPerPoint.toFixed(1)} min/point`}`,
      );
  }
  const oc = t.orchestratorContext;
  L.push("", "Orchestrator context (main thread, input side entering each turn)");
  if (!oc.measured) L.push(`  not measured: ${oc.reason}`);
  else {
    const row = (label: string, x: { first: number; last: number; max: number; turns: number }) =>
      `  ${label.padEnd(14)} first ${k(x.first).padStart(8)}  last ${k(x.last).padStart(8)}  max ${k(x.max).padStart(8)}  ${x.turns} turn(s)`;
    L.push(row("overall", oc.overall));
    for (const r of oc.byRound)
      L.push(row(r.round === "(no round)" ? r.round : `round ${r.round}`, r));
    if (oc.compactions.derivable)
      L.push(
        `  compactions: ${oc.compactions.count} (at ${oc.compactions.list.map((c) => (c.contextTokens === null ? "?" : k(c.contextTokens))).join(", ")})`,
      );
    else L.push(`  compactions: ${oc.compactions.note}`);
  }
  if (oc.restarts.length) {
    L.push(`  context restarts: ${oc.restarts.length}`);
    for (const r of oc.restarts)
      L.push(
        `    ${iso(r.ts)}  round ${r.round ?? "?"}  context before ${r.contextTokens === null ? "unknown" : k(r.contextTokens)}  via ${r.via ?? "?"}`,
      );
  }
  for (const s of oc.restartsSkipped)
    L.push(`  restart skipped ${iso(s.ts)}  round ${s.round ?? "?"}: ${s.reason ?? "?"}`);
  const k2 = t.tokens;
  if (k2) {
    L.push(
      "",
      `Tokens — ${k2.coverage.runsMeasured} of ${k2.coverage.runsTotal} agent run(s) measured, orchestrator ${k2.coverage.orchestratorMeasured ? "measured" : "NOT measured"}`,
    );
    L.push(
      `  total ${k(k2.total.total)}  (agents ${k(k2.agents.total)}, orchestrator ${k2.orchestrator ? k(k2.orchestrator.total) : "not measured"})`,
    );
    const bk = k2.byKind;
    L.push(
      `  by kind: cache read ${k(bk.cacheRead.tokens)} (${pct(bk.cacheRead.share)}), cache creation ${k(bk.cacheCreation.tokens)} (${pct(bk.cacheCreation.share)}), fresh input ${k(bk.input.tokens)} (${pct(bk.input.share)}), output ${k(bk.output.tokens)} (${pct(bk.output.share)})`,
    );
    // Wall time sits next to tokens so a type that is cheap in tokens but slow (or the reverse)
    // reads off one line; it is the same total as the Agents table, finished runs only.
    L.push("  by agent type (tokens, share, wall time of finished runs):");
    const wallOf = new Map(t.agents.byType.map((b) => [b.agent, b]));
    for (const b of k2.byAgent) {
      const w = wallOf.get(b.agent);
      L.push(
        `    ${b.agent.padEnd(18)} ${k(b.tokens.total).padStart(8)}  ${pct(b.share).padStart(4)}  ${(w?.finished ? dur(w.totalMs) : "-").padStart(7)}  (${b.measured}/${b.runs} runs measured)`,
      );
    }
    L.push("  top runs:");
    for (const r of k2.topRuns)
      L.push(
        `    ${k(r.tokens.total).padStart(8)}  ${pct(r.share).padStart(4)}  ${r.agent}  ${trunc(r.task, 60)}${r.page ? `  [${r.page}]` : ""}`,
      );
    for (const [label, rows] of [
      ["phase", k2.byPhase],
      ["round", k2.byRound],
    ] as const) {
      L.push(`  by ${label} (agents / orchestrator):`);
      for (const r of rows)
        L.push(
          `    ${r.key.padEnd(28)} ${k(r.agents).padStart(8)} / ${k(r.orchestrator).padStart(8)}`,
        );
    }
    L.push("  context entering each run (first turn -> last turn, input side), largest last:");
    for (const r of k2.contextGrowth)
      L.push(
        `    ${k(r.firstInput).padStart(8)} -> ${k(r.lastInput).padStart(8)}  ${r.agent}  ${trunc(r.task, 50)}`,
      );
    L.push(
      "  tools — ESTIMATE of what entered context (result text length / 4), not billed tokens:",
    );
    for (const x of k2.tools.slice(0, 8))
      L.push(
        `    ${x.tool.padEnd(14)} ${String(x.calls).padStart(5)} calls  ${mb(x.resultBytes).padStart(9)}  ~${k(x.estTokens)} tokens`,
      );
    const o = k2.perOutcome;
    L.push(
      `  per outcome: ${o.commits} commit(s)${o.tokensPerCommit === null ? "" : `, ${k(o.tokensPerCommit)} tokens each`}`,
    );
    for (const p of o.perScorePoint)
      L.push(`    ${p.page}: ${k(p.tokensPerPoint)} tokens per score point (${p.points} point(s))`);
    L.push(`    findings closed: ${o.findingsClosed}`);
    if (k2.cost)
      L.push(
        `  cost (from --prices): ${k2.cost.total.toFixed(2)}${k2.cost.unpriced.length ? `, PARTIAL — no price for ${k2.cost.unpriced.join(", ")}` : ""}`,
      );
  }
  L.push(
    "",
    "Rework (commits re-touching the previous round's files) is not reported: the log records no file lists.",
  );
  return L.join("\n");
}

export function timelineCommand(opts: TimelineOptions, now = Date.now()): number {
  const file = join(resolve(opts.dir), "events.jsonl");
  const err = (m: string) => {
    console.error(`parity timeline: ${m}`);
    return 2;
  };
  if (!existsSync(file)) return err(`nothing recorded: ${file} does not exist`);
  const { events: all, skipped } = parseEvents(readFileSync(file, "utf8"));
  const since = opts.since === undefined ? undefined : parseSince(opts.since, now);
  if (since === null)
    return err(`--since "${opts.since}" is neither an ISO time nor a duration like 90m, 6h, 2d`);
  const round = opts.round === undefined ? undefined : Number(opts.round);
  if (round !== undefined && !Number.isInteger(round))
    return err(`--round "${opts.round}" is not an integer`);
  const picked = selectEvents(all, { since, round });
  if (!picked.length)
    return err(
      `nothing recorded${all.length ? " in that range" : ""} in ${file}${skipped ? ` (${skipped} unreadable line(s) skipped)` : ""}`,
    );

  let prices: Prices | undefined;
  if (opts.prices) {
    try {
      prices = JSON.parse(readFileSync(opts.prices, "utf8"));
    } catch {
      return err(`--prices ${opts.prices} is not readable JSON`);
    }
  }
  const window: [number, number] = [
    Date.parse(picked[0]?.ts ?? ""),
    Date.parse(picked.at(-1)?.ts ?? ""),
  ];
  const usage = loadUsage(picked, window, opts.transcripts ? [resolve(opts.transcripts)] : []);
  const t = computeTimeline(all, { since, round, prices }, usage);
  if (skipped) t.notes.push(`${skipped} unreadable line(s) in events.jsonl skipped`);
  if ((since !== undefined || round !== undefined) && t.tokens?.coverage.orchestratorMeasured)
    t.notes.push("orchestrator tool sizes are whole-session: tool results carry no timestamps");
  console.log(opts.json ? JSON.stringify(t) : renderTimeline(t));
  return 0;
}
