/**
 * `parity time`, the pure part: events.jsonl in, "how long did it take, how much
 * of that was work, and why did it stop" out. No I/O.
 *
 * The one rule that shapes everything: time is ACTIVE only when nothing says
 * otherwise is wrong. A stop we cannot name is `unknown`, never active — a
 * migration that sat "Not logged in" for hours with no event must not read as
 * hours of work. Stops come from three layers, strongest first, painted so no
 * millisecond is counted twice:
 *   1. `halt-start` / `halt-end` (paired by `haltId`) — a named reason;
 *   2. legacy `paused` / `resumed` — always a usage limit;
 *   3. a silence of more than GAP_MS between two events — `unknown`, except the
 *      part covered by a finished agent run (an agent working for an hour writes
 *      nothing to the orchestrator's log) or by a run-loop step between its
 *      `run-step-start` and its end (a capture of the routes writes nothing for
 *      its 30 minutes either).
 * Between those, the hub's run loop says when it stood: from a `run-loop-end` to the next `run-loop-start` the run
 * did nothing (it ended on a question, a pause, a stop), minus any agent run that worked meanwhile. A run that
 * waited 20 minutes for an answer, three times, is under the silence above and read as an hour of work.
 */
import type { MigrationEvent } from "../events.ts";
import { type Run, pairRuns, roundSpans, stat } from "./compute.ts";
import {
  type Tokens,
  type TranscriptUsage,
  addTokens,
  inputSide,
  zeroTokens,
} from "./transcript.ts";

export const GAP_MS = 30 * 60_000;
export const REASONS = [
  "usage-limit",
  "auth",
  "machine-down",
  "waiting-owner",
  "ci",
  "crash",
  "stuck",
  "unknown",
] as const;
export type Reason = (typeof REASONS)[number];
type Iv = { from: number; to: number; reason: Reason };

const ms = (e: MigrationEvent) => Date.parse(e.ts);
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const reasonOf = (v: unknown): Reason =>
  (REASONS as readonly string[]).includes(v as string) ? (v as Reason) : "unknown";

/** Events that say "still stopped" rather than "work resumed": an open stop runs past them. */
const QUIET = new Set([
  "halt-start",
  "halt-end",
  "heartbeat",
  "machine-up",
  "paused",
  "resumed",
  "resume-skipped",
  "resume-gave-up",
  "resume-failed",
  "token-switched",
  "loop-stop",
]);

function subtract(iv: { from: number; to: number }, taken: Array<{ from: number; to: number }>) {
  let pieces = [{ from: iv.from, to: iv.to }];
  for (const t of taken)
    pieces = pieces.flatMap((p) =>
      t.to <= p.from || t.from >= p.to
        ? [p]
        : [
            ...(t.from > p.from ? [{ from: p.from, to: t.from }] : []),
            ...(t.to < p.to ? [{ from: t.to, to: p.to }] : []),
          ],
    );
  return pieces.filter((p) => p.to > p.from);
}

/**
 * A run-loop step from its `run-step-start` to its `<step>-end` (STEP_ENDS in hub/run-router.ts names every end so).
 * A step with no end closes at the next start or end of a run loop (the loop that ran it is gone) or at the last
 * event: nothing after a crash is painted as work.
 */
function stepSpans(events: MigrationEvent[], end: number): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  events.forEach((e, i) => {
    const step = e.type === "run-step-start" ? str(e.step) : undefined;
    if (!step) return;
    const stop = events
      .slice(i + 1)
      .find((x) => x.type === `${step}-end` || x.type === "run-loop-start" || x.type === "run-loop-end");
    out.push({ from: ms(e), to: stop ? ms(stop) : end });
  });
  return out;
}

function closeAt(events: MigrationEvent[], from: number, end: number): number {
  const next = events.find((e) => ms(e) > from && !QUIET.has(e.type));
  return next ? ms(next) : end;
}

/** Stops from the three layers, clipped to [t0, t1] and disjoint. */
export function haltIntervals(events: MigrationEvent[], runs: Run[], t0: number, t1: number) {
  const layers: Iv[][] = [[], [], []];
  const open = new Map<string, MigrationEvent>();
  for (const e of events) {
    if (e.type === "halt-start") {
      const id = str(e.haltId) ?? `anon-${open.size}-${ms(e)}`;
      open.set(id, e);
    } else if (e.type === "halt-end") {
      const id = str(e.haltId);
      const s = id ? open.get(id) : undefined;
      if (id) open.delete(id);
      const dur = num(e.durationMs);
      const from = s
        ? dur === undefined
          ? ms(s)
          : Math.min(ms(s), ms(e) - dur)
        : dur === undefined
          ? undefined
          : ms(e) - dur;
      if (from !== undefined)
        layers[0]?.push({ from, to: ms(e), reason: reasonOf(e.reason ?? s?.reason) });
    }
  }
  for (const s of open.values())
    layers[0]?.push({ from: ms(s), to: closeAt(events, ms(s), t1), reason: reasonOf(s.reason) });

  let paused: MigrationEvent | undefined;
  for (const e of events) {
    if (e.type === "paused") paused ??= e;
    else if (e.type === "resumed" && paused) {
      layers[1]?.push({ from: ms(paused), to: ms(e), reason: "usage-limit" });
      paused = undefined;
    }
  }
  if (paused)
    layers[1]?.push({
      from: ms(paused),
      to: closeAt(events, ms(paused), t1),
      reason: "usage-limit",
    });

  const worked = runs
    .filter((r) => r.stopMs !== undefined)
    .map((r) => ({ from: r.startMs, to: r.stopMs as number }));
  events.forEach((e, i) => {
    if (e.type !== "run-loop-end" || (e.end === "stop" && e.why === "done")) return;
    const next = events.slice(i + 1).find((x) => x.type === "run-loop-start");
    const reason: Reason = e.end === "stuck" ? "stuck" : e.end === "failed" ? "crash" : "waiting-owner";
    for (const p of subtract({ from: ms(e), to: next ? ms(next) : t1 }, worked))
      layers[2]?.push({ ...p, reason });
  });

  const taken: Iv[] = [];
  const out: Iv[] = [];
  for (const layer of layers)
    for (const iv of layer)
      for (const p of subtract({ from: Math.max(iv.from, t0), to: Math.min(iv.to, t1) }, taken)) {
        out.push({ ...p, reason: iv.reason });
        taken.push({ ...p, reason: iv.reason });
      }
  const work = [
    ...runs.filter((r) => r.stopMs !== undefined).map((r) => ({ from: r.startMs, to: r.stopMs as number })),
    ...stepSpans(events, t1),
  ];
  for (let i = 1; i < events.length; i++) {
    const a = ms(events[i - 1] as MigrationEvent);
    const b = ms(events[i] as MigrationEvent);
    if (b - a <= GAP_MS) continue;
    for (const p of subtract({ from: a, to: b }, [...work, ...taken])) {
      out.push({ ...p, reason: "unknown" });
      taken.push({ ...p, reason: "unknown" });
    }
  }
  return out.sort((x, y) => x.from - y.from);
}

const clip = (halts: Iv[], from: number, to: number) => {
  const byReason: Partial<Record<Reason, number>> = {};
  let total = 0;
  for (const h of halts) {
    const d = Math.min(h.to, to) - Math.max(h.from, from);
    if (d <= 0) continue;
    byReason[h.reason] = (byReason[h.reason] ?? 0) + d;
    total += d;
  }
  return { totalMs: total, byReason };
};

const slice = (halts: Iv[], from: number, to: number) => {
  const wallMs = Math.max(0, to - from);
  const haltMs = clip(halts, from, to);
  return { wallMs, activeMs: Math.max(0, wallMs - haltMs.totalMs), haltMs };
};

const median = (s: number[]) => {
  const h = s.length >> 1;
  return s.length % 2 ? (s[h] as number) : ((s[h - 1] as number) + (s[h] as number)) / 2;
};
const p90 = (s: number[]) => s[Math.max(0, Math.ceil(s.length * 0.9) - 1)] as number;

/** Length of the union of the runs' [start, end] intervals inside [from, to]; unfinished runs have no end and count 0. */
function unionMs(runs: Run[], from: number, to: number): number {
  const ivs = runs
    .filter((r) => r.durationMs !== undefined)
    .map((r) => [Math.max(from, r.startMs), Math.min(to, r.startMs + (r.durationMs as number))] as const)
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let total = 0;
  let end = Number.NEGATIVE_INFINITY;
  for (const [a, b] of ivs) {
    total += Math.max(0, b - Math.max(a, end));
    end = Math.max(end, b);
  }
  return total;
}

export interface TimeUsage {
  runs: Map<string, TranscriptUsage | null>;
  orchestrator?: TranscriptUsage | null;
}

export type TimeReport = ReturnType<typeof computeTime>;

export function computeTime(
  events: MigrationEvent[],
  o: { round?: number } = {},
  usage?: TimeUsage,
) {
  const first = events[0];
  const last = events.at(-1);
  if (!first || !last || ms(last) === ms(first))
    return {
      noData: true as const,
      reason: events.length
        ? "only one instant recorded: no duration to measure"
        : "no events recorded",
    };
  const t0 = ms(first);
  const t1 = ms(last);
  const notes: string[] = [];
  const { runs } = pairRuns(events);
  const halts = haltIntervals(events, runs, t0, t1);
  const named = events.some((e) => e.type === "halt-start" || e.type === "halt-end");
  if (!named)
    notes.push(
      "no halt-* events in this log: stops are rebuilt from paused/resumed and silences over 30 min, which are `unknown` — their cause was not recorded",
    );

  const spans = roundSpans(events).map((r, i, a) => ({
    round: r.round,
    from: r.from,
    to: a[i + 1]?.from ?? t1,
  }));
  const roundAt = (t: number) => [...spans].reverse().find((s) => s.from <= t)?.round;
  const pc = events.filter((e) => e.type === "phase-change" && str(e.phase));
  const phases = [
    ...(pc[0] && ms(pc[0]) > t0
      ? [{ phase: "(before first phase-change)", from: t0, to: ms(pc[0]) }]
      : []),
    ...pc.map((e, i) => ({
      phase: e.phase as string,
      from: ms(e),
      to: pc[i + 1] ? ms(pc[i + 1] as MigrationEvent) : t1,
    })),
  ];
  // The same phase can recur (parity -> fix -> parity); one row per phase name, summed.
  const byPhase = new Map<
    string,
    { wall: number; halt: Partial<Record<Reason, number>>; halted: number }
  >();
  for (const p of phases) {
    const s = slice(halts, p.from, p.to);
    const a = byPhase.get(p.phase) ?? { wall: 0, halt: {}, halted: 0 };
    a.wall += s.wallMs;
    a.halted += s.haltMs.totalMs;
    for (const [k, v] of Object.entries(s.haltMs.byReason))
      a.halt[k as Reason] = (a.halt[k as Reason] ?? 0) + v;
    byPhase.set(p.phase, a);
  }

  const sel = o.round === undefined ? undefined : spans.find((s) => s.round === o.round);
  if (o.round !== undefined && !sel)
    return { noData: true as const, reason: `no events carry round ${o.round}` };
  const from = sel?.from ?? t0;
  const to = sel?.to ?? t1;
  const mine = (r: Run) => (sel ? (r.round ?? roundAt(r.startMs)) === o.round : true);
  const scoped = runs.filter(mine);

  // Work time by agent type x outcome. Unfinished runs are counted, never timed as 0.
  const work: Array<{
    agent: string;
    outcome: string;
    n: number;
    medianMs: number;
    p90Ms: number;
    totalMs: number;
  }> = [];
  const cells = new Map<string, number[]>();
  for (const r of scoped) {
    if (r.durationMs === undefined) continue;
    const k = `${r.agent}\u0000${r.ok === true ? "ok" : r.ok === false ? "failed" : "unreported"}`;
    cells.set(k, [...(cells.get(k) ?? []), r.durationMs]);
  }
  for (const [k, xs] of cells) {
    const s = [...xs].sort((a, b) => a - b);
    const [agent, outcome] = k.split("\u0000") as [string, string];
    work.push({
      agent,
      outcome,
      n: s.length,
      medianMs: median(s),
      p90Ms: p90(s),
      totalMs: s.reduce((a, b) => a + b, 0),
    });
  }
  work.sort((a, b) => b.totalMs - a.totalMs);
  const unfinished = scoped.filter((r) => r.durationMs === undefined).length;

  // Tokens: by agent type, and by account — the label that was active when the run started
  // (replayed from `token-switched`; the first switch's `from` names the account before it).
  const sw = events.filter((e) => e.type === "token-switched" && str(e.to));
  const labelAt = (t: number) => {
    const prev = [...sw].reverse().find((e) => ms(e) <= t);
    return prev ? (prev.to as string) : (str(sw[0]?.from) ?? "(unlabelled)");
  };
  let tokens = null as null | {
    coverage: { runsMeasured: number; runsTotal: number; orchestratorMeasured: boolean };
    byAgent: Array<{ agent: string; runs: number; measured: number; tokens: Tokens }>;
    byLabel: Array<{ label: string; tokens: Tokens }>;
    /** The main thread: re-reads its whole conversation every turn, so `peakInput` x `turns` is its cost. Null = not measured. */
    orchestrator: null | {
      turns: number;
      tokens: Tokens;
      byModel: Record<string, Tokens>;
      peakInput: number;
    };
  };
  const measured = scoped.filter((r) => usage?.runs.get(r.key));
  const orch = usage?.orchestrator ?? null;
  if (usage && (measured.length || orch)) {
    const agentAcc = new Map<string, { runs: number; measured: number; tokens: Tokens }>();
    for (const r of scoped) {
      const a = agentAcc.get(r.agent) ?? { runs: 0, measured: 0, tokens: zeroTokens() };
      a.runs++;
      const u = usage.runs.get(r.key);
      if (u) {
        a.measured++;
        a.tokens = addTokens(a.tokens, u.tokens);
      }
      agentAcc.set(r.agent, a);
    }
    const labelAcc = new Map<string, Tokens>();
    const bump = (label: string, t: Tokens) =>
      labelAcc.set(label, addTokens(labelAcc.get(label) ?? zeroTokens(), t));
    for (const r of measured)
      bump(labelAt(r.startMs), (usage.runs.get(r.key) as TranscriptUsage).tokens);
    for (const m of orch?.messages ?? [])
      if (m.ts >= from && m.ts <= to) bump(labelAt(m.ts), m.tokens);
    tokens = {
      coverage: {
        runsMeasured: measured.length,
        runsTotal: scoped.length,
        orchestratorMeasured: Boolean(orch),
      },
      orchestrator: orch && {
        turns: orch.turns,
        tokens: orch.tokens,
        byModel: orch.byModel,
        peakInput: stat(orch.messages.map((m) => inputSide(m.tokens))).max,
      },
      byAgent: [...agentAcc]
        .map(([agent, v]) => ({ agent, ...v }))
        .sort((a, b) => b.tokens.total - a.tokens.total),
      byLabel: [...labelAcc]
        .map(([label, t]) => ({ label, tokens: t }))
        .sort((a, b) => b.tokens.total - a.tokens.total),
    };
    if (measured.length < scoped.length)
      notes.push(
        `tokens measured for ${measured.length} of ${scoped.length} agent run(s): the rest have no readable transcript`,
      );
  } else if (scoped.length)
    notes.push(
      "tokens not measured: no transcript could be located (see parity timeline --transcripts)",
    );

  // Commits the activity hook saw in the window, against the first recorded gate baseline. A commit
  // is `gated` when a baseline had been written before it. Coarse on purpose: the log links neither
  // a commit to the gate run that cleared it nor a baseline to its pages. Absent commits => 0 of 0,
  // which the report prints as "none seen", never as a pass.
  const baselineAt = events.find(
    (e) => e.type === "measure" && e.command === "gate" && e.baseline === "recorded",
  );
  const commits = events.filter((e) => e.type === "commit" && ms(e) >= from && ms(e) < to + 1);
  const gated = commits.filter((e) => baselineAt && ms(e) >= ms(baselineAt)).length;
  const gate = {
    commits: commits.length,
    gated,
    ungated: commits.length - gated,
    noBaselineRuns: events.filter(
      (e) => e.type === "gate-no-baseline" && ms(e) >= from && ms(e) < to + 1,
    ).length,
  };

  return {
    noData: false as const,
    gate,
    scope: o.round === undefined ? ("run" as const) : (`round ${o.round}` as const),
    window: { from, to },
    ...slice(halts, from, to),
    halts: halts
      .filter((h) => h.to > from && h.from < to)
      .map((h) => ({ from: h.from, to: h.to, ms: h.to - h.from, reason: h.reason })),
    phases: [...byPhase].map(([phase, v]) => ({
      phase,
      wallMs: v.wall,
      activeMs: v.wall - v.halted,
      haltMs: { totalMs: v.halted, byReason: v.halt },
    })),
    rounds: spans.map((s) => ({
      round: s.round,
      from: s.from,
      ...slice(halts, s.from, s.to),
      // Wall time with at least one agent running (union, clipped to the round): active minus this is
      // the orchestrator's own overhead, which the milestone estimate adds once per round.
      agentWallMs: unionMs(runs, s.from, s.to),
    })),
    work,
    agentsUnfinished: unfinished,
    tokens,
    notes,
  };
}
