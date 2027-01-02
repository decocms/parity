/**
 * `parity timeline`, the pure part: events.jsonl lines in, a timing and token
 * report out. No I/O, so the honesty rules are testable on fixture logs:
 *  - an agent-start with no stop is "unmatched", never a zero-length run;
 *  - a run whose transcript could not be read has `usage: null`, "not measured",
 *    never 0, and every token total says how many runs it covers;
 *  - rework (commits touching files of the previous round) is not derived: the
 *    log records no file lists, so there is nothing honest to compute.
 */
import type { MigrationEvent } from "../events.ts";
import { type Tokens, type TranscriptUsage, addTokens, inputSide, zeroTokens } from "./transcript.ts";

export interface Run {
  key: string;
  agent: string;
  id?: string;
  agentId?: string;
  task: string;
  page?: string;
  /** The card the dispatch named (`target: component=…`); absent when the agent has no single target. */
  component?: string;
  /** The Claude Code session that dispatched it, when the hook recorded one. */
  session?: string;
  phase?: string;
  /** state.round when it was dispatched; absent on logs from before the hook recorded it. */
  round?: number;
  /** The card the dispatch named on a `card: <id>` line; absent, never guessed. */
  card?: string;
  /** The worktree the dispatch named (or the dispatcher's cwd); absent on older logs. */
  worktree?: string;
  startMs: number;
  stopMs?: number;
  durationMs?: number;
  ok?: boolean;
  signal?: string;
  toolUses?: number;
  /** The `probeGap` the agent declared in its PARITY_RESULT. */
  probeGap?: string;
}

export interface Usage {
  /** key -> usage; null = a transcript was looked for and could not be read. Absent = never looked. */
  runs: Map<string, TranscriptUsage | null>;
  /** The main session's own usage (null = not readable, undefined = not looked for). */
  orchestrator?: TranscriptUsage | null;
}

export interface Prices {
  [model: string]: { input: number; output: number; cacheRead: number; cacheCreation: number };
}

const ms = (e: MigrationEvent) => Date.parse(e.ts);
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const h = s.length >> 1;
  return s.length % 2 ? (s[h] ?? 0) : ((s[h - 1] ?? 0) + (s[h] ?? 0)) / 2;
};

export function parseEvents(text: string): { events: MigrationEvent[]; skipped: number } {
  const { events, skipped } = parseEventLines(text);
  events.sort((a, b) => ms(a) - ms(b));
  return { events, skipped };
}

/**
 * `parseEvents` in file order, numbering from `seq0`: the hub's read cache (hub/data.ts) parses only
 * the bytes appended since its last read and has to give those lines the numbers a whole read would.
 * `lines` counts what took a number, so the next chunk starts where this one ended.
 */
export function parseEventLines(text: string, seq0 = 0): { events: MigrationEvent[]; skipped: number; lines: number } {
  const events: MigrationEvent[] = [];
  let skipped = 0;
  let seq = seq0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    // `seq` is the line's position, counted before parsing so a torn line still takes its number:
    // the SSE stream (server/event-stream.ts) numbers lines the same way, and a client resuming
    // from a backfill's last seq must land on the same line the stream would call seq+1.
    seq++;
    try {
      const e = JSON.parse(line);
      if (e && typeof e.type === "string" && Number.isFinite(Date.parse(e.ts))) events.push({ ...e, seq });
      else skipped++;
    } catch {
      skipped++;
    }
  }
  return { events, skipped, lines: seq - seq0 };
}

/** `--since`: an ISO timestamp, or a duration like 90m / 6h / 2d counted back from `now`. */
export function parseSince(v: string, now: number): number | null {
  const d = v.match(/^(\d+)([smhd])$/);
  if (d) return now - Number(d[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[d[2] as "s"];
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** Rounds are identified by the numeric `round` field events already carry (emit-activity stamps state.round). */
export function roundSpans(events: MigrationEvent[]) {
  const first = new Map<number, number>();
  const last = new Map<number, number>();
  for (const e of events) {
    const r = num(e.round);
    if (r === undefined) continue;
    if (!first.has(r)) first.set(r, ms(e));
    last.set(r, ms(e));
  }
  return [...first.keys()]
    .sort((a, b) => a - b)
    .map((round) => ({ round, from: first.get(round) as number, to: last.get(round) as number }));
}

export function selectEvents(
  events: MigrationEvent[],
  o: { since?: number; round?: number },
): MigrationEvent[] {
  let out = events;
  if (o.round !== undefined) {
    const spans = roundSpans(events);
    const i = spans.findIndex((s) => s.round === o.round);
    const sp = spans[i];
    if (!sp) return [];
    const to = spans[i + 1]?.from ?? Number.POSITIVE_INFINITY;
    out = out.filter((e) => ms(e) >= sp.from && ms(e) < to);
  }
  if (o.since !== undefined) out = out.filter((e) => ms(e) >= (o.since as number));
  return out;
}

/**
 * Pair starts with stops. A foreground stop carries the dispatching tool_use_id;
 * a background agent's stop (SubagentStop) knows only agentId, joined through
 * `agent-backgrounded` or a foreground stop that recorded both. Several stops
 * for one run (PostToolUse and SubagentStop both fire for a foreground agent)
 * collapse to the earliest, with the fields merged.
 */
export function pairRuns(events: MigrationEvent[]): { runs: Run[]; orphanStops: number } {
  const byAgentId = new Map<string, string>();
  for (const e of events) {
    const id = str(e.id);
    const aid = str(e.agentId);
    if (id && aid && (e.type === "agent-backgrounded" || e.type === "agent-stop"))
      byAgentId.set(aid, id);
  }
  const runs: Run[] = [];
  const byKey = new Map<string, Run>();
  let anon = 0;
  for (const e of events) {
    if (e.type !== "agent-start") continue;
    const id = str(e.id);
    const run: Run = {
      key: id ?? `anon-${anon++}`,
      agent: str(e.agent) ?? "unknown",
      id,
      agentId: id ? [...byAgentId].find(([, v]) => v === id)?.[0] : undefined,
      task: str(e.task) ?? "",
      page: str(e.page),
      component: str(e.component),
      session: str(e.session),
      phase: str(e.phase),
      round: num(e.round),
      card: str(e.card),
      worktree: str(e.worktree),
      startMs: ms(e),
    };
    runs.push(run);
    if (id) byKey.set(id, run);
  }
  let orphanStops = 0;
  for (const e of events) {
    // `agent-orphaned`: the dispatch never became an agent (hooks/lib/orphans.mjs); it closes the run.
    if (e.type !== "agent-stop" && e.type !== "agent-orphaned") continue;
    const key = str(e.id) ?? (str(e.agentId) ? byAgentId.get(e.agentId as string) : undefined);
    const run = key ? byKey.get(key) : undefined;
    if (!run || ms(e) < run.startMs) {
      orphanStops++;
      continue;
    }
    if (run.stopMs === undefined) {
      run.stopMs = ms(e);
      run.durationMs = run.stopMs - run.startMs;
    }
    run.ok ??= typeof e.ok === "boolean" ? e.ok : undefined;
    run.signal ??= str(e.signal);
    run.toolUses ??= num(e.toolUses);
    run.probeGap ??= str(e.probeGap);
  }
  return { runs, orphanStops };
}

function union(iv: Array<[number, number]>): number {
  const s = [...iv].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let end = Number.NEGATIVE_INFINITY;
  for (const [a, b] of s) {
    if (b <= end) continue;
    total += b - Math.max(a, end);
    end = b;
  }
  return total;
}

const at = (spans: Array<{ from: number }>, t: number) => {
  let hit = -1;
  for (let i = 0; i < spans.length; i++)
    if ((spans[i]?.from ?? Number.POSITIVE_INFINITY) <= t) hit = i;
  return hit;
};

/** first/last/max/turns of a context series; a loop for max, a spread of a long run's turns overflows the stack. */
export const stat = (xs: number[]) => ({
  first: xs[0] as number,
  last: xs.at(-1) as number,
  max: xs.reduce((a, b) => Math.max(a, b), 0),
  turns: xs.length,
});

/**
 * The orchestrator's own context size entering each of its turns. Kept apart
 * from the per-run `contextGrowth` table (subagents): the main thread is the one
 * that re-reads everything every turn, and a restart is judged against it.
 * Never zeros: no main transcript says so and carries no numbers.
 */
function orchestratorContext(
  orch: TranscriptUsage | null | undefined,
  events: MigrationEvent[],
  roundOf: (t: number) => string,
) {
  const restarts = events
    .filter((e) => e.type === "context-restart")
    .map((e) => ({
      ts: ms(e),
      round: num(e.round),
      contextTokens: num(e.contextTokens) ?? null,
      via: str(e.via),
      sessionBefore: str(e.sessionBefore),
    }));
  const skipped = events
    .filter((e) => e.type === "context-restart-skipped")
    .map((e) => ({ ts: ms(e), round: num(e.round), reason: str(e.reason) }));
  if (!orch)
    return {
      measured: false as const,
      reason:
        orch === undefined
          ? "no main transcript found: no agent event recorded one and --transcripts was not given"
          : "main transcript missing, unreadable or empty in this window",
      restarts,
      restartsSkipped: skipped,
    };
  const by = new Map<string, number[]>();
  for (const m of orch.messages) {
    const k = roundOf(m.ts);
    by.set(k, [...(by.get(k) ?? []), inputSide(m.tokens)]);
  }
  return {
    measured: true as const,
    overall: stat(orch.messages.map((m) => inputSide(m.tokens))),
    byRound: [...by].map(([round, xs]) => ({ round, ...stat(xs) })),
    compactions: orch.compactions.length
      ? {
          derivable: true as const,
          count: orch.compactions.length,
          list: orch.compactions.map((c) => ({ ts: c.ts, contextTokens: c.preTokens ?? null })),
        }
      : {
          derivable: false as const,
          count: null,
          note: "not derivable: the main transcript has no compaction marker (that is not proof of none)",
        },
    restarts,
    restartsSkipped: skipped,
  };
}

const share = (a: number, b: number) => (b > 0 ? a / b : null);

/**
 * Per agent type: scripts the agents wrote (from their transcripts) next to the
 * gaps they declared. A script with no declared gap is the finding: the agent
 * hit a limit of the CLI and did not say so. A run whose transcript was not
 * read is `unmeasured`, never counted as 0 scripts.
 */
function computeGaps(runs: Run[], usage: Usage) {
  const byType = [...new Set(runs.map((r) => r.agent))].map((agent) => {
    const rs = runs.filter((r) => r.agent === agent);
    const measured = rs.filter((r) => usage.runs.get(r.key));
    const scripts = measured.reduce((n, r) => n + (usage.runs.get(r.key)?.scripts ?? 0), 0);
    return {
      agent,
      runs: rs.length,
      measured: measured.length,
      scripts,
      withoutGap: measured.filter(
        (r) => (usage.runs.get(r.key)?.scripts ?? 0) > 0 && !r.probeGap,
      ).length,
      declared: rs.filter((r) => r.probeGap).map((r) => ({ task: r.task, gap: r.probeGap as string })),
    };
  });
  return byType.filter((b) => b.scripts > 0 || b.declared.length > 0);
}

export function computeTimeline(
  all: MigrationEvent[],
  o: { since?: number; round?: number; prices?: Prices } = {},
  usage: Usage = { runs: new Map() },
) {
  const events = selectEvents(all, o);
  const notes: string[] = [];
  const firstEv = events[0];
  const lastEv = events.at(-1);
  const t0 = firstEv ? ms(firstEv) : 0;
  const t1 = lastEv ? ms(lastEv) : 0;
  const wallMs = t1 - t0;
  const { runs, orphanStops } = pairRuns(events);

  // Phases: from each phase-change to the next; the last one runs to the end of the log.
  const pc = events.filter((e) => e.type === "phase-change" && str(e.phase));
  const phases = pc.map((e, i) => ({
    phase: e.phase as string,
    from: ms(e),
    ms: (pc[i + 1] ? ms(pc[i + 1] as MigrationEvent) : t1) - ms(e),
    open: i + 1 === pc.length,
  }));
  const rounds = roundSpans(events).map((r, i, a) => ({
    ...r,
    ms: (a[i + 1]?.from ?? r.to) - r.from,
  }));
  const phaseOf = (t: number) => phases[at(phases, t)]?.phase ?? "(before first phase-change)";
  const roundOf = (t: number) => {
    const i = at(rounds, t);
    return i < 0 ? "(no round)" : String(rounds[i]?.round);
  };

  // Agents.
  const starts = runs;
  const firstStart = starts.length ? Math.min(...starts.map((r) => r.startMs)) : undefined;
  if (firstStart === undefined) {
    notes.push("agent timing not recorded in this log (no agent-start events)");
  } else if (firstStart > t0) {
    notes.push(`agent timing not recorded before ${new Date(firstStart).toISOString()}`);
  }
  const aWall = firstStart === undefined ? 0 : t1 - firstStart;
  const finished = runs.filter((r) => r.durationMs !== undefined);
  const unmatched = runs.filter((r) => r.durationMs === undefined);
  const types = [...new Set(runs.map((r) => r.agent))];
  const byType = types
    .map((agent) => {
      const rs = runs.filter((r) => r.agent === agent);
      const fin = rs.filter((r) => r.durationMs !== undefined);
      return {
        agent,
        count: rs.length,
        finished: fin.length,
        unmatched: rs.length - fin.length,
        totalMs: fin.reduce((s, r) => s + (r.durationMs as number), 0),
        medianMs: median(fin.map((r) => r.durationMs as number)),
        shareOfWall: share(union(fin.map((r) => [r.startMs, r.stopMs as number])), aWall),
      };
    })
    .sort((a, b) => b.totalMs - a.totalMs);
  const longest = [...finished]
    .sort((a, b) => (b.durationMs as number) - (a.durationMs as number))
    .slice(0, 5)
    .map((r) => ({
      agent: r.agent,
      task: r.task,
      page: r.page,
      durationMs: r.durationMs,
      ok: r.ok,
    }));

  // Minutes per card by kind: what a route costs, so "style cards skip the agents" is measurable.
  // The kind is the last `card-route` event per card; a run belongs to a card through its
  // `component` (agent-start target) or the card id. Cards with no finished run are not
  // counted, never averaged in as 0 minutes.
  const cardKind = new Map<string, { kind: string; component?: string }>();
  for (const e of events)
    if (e.type === "card-route" && str(e.card) && str(e.kind))
      cardKind.set(e.card as string, { kind: e.kind as string, component: str(e.component) });
  const kindAcc = new Map<string, { cards: Set<string>; ms: number }>();
  for (const [card, k] of cardKind) {
    const mine = finished.filter(
      (r) => r.component === card || (k.component && r.component === k.component),
    );
    if (!mine.length) continue;
    const a = kindAcc.get(k.kind) ?? { cards: new Set<string>(), ms: 0 };
    a.cards.add(card);
    a.ms += mine.reduce((s, r) => s + (r.durationMs as number), 0);
    kindAcc.set(k.kind, a);
  }
  const minutesPerCard = [...kindAcc].map(([kind, a]) => ({
    kind,
    cards: a.cards.size,
    minutesPerCard: a.ms / 6e4 / a.cards.size,
  }));

  // Concurrency over matched runs only; unmatched ones have no end to draw.
  let concurrency = null as null | {
    zeroMs: number;
    oneMs: number;
    twoMs: number;
    threePlusMs: number;
    peak: number;
    windowMs: number;
  };
  if (finished.length) {
    const pts: Array<[number, number]> = [];
    for (const r of finished) pts.push([r.startMs, 1], [r.stopMs as number, -1]);
    pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const b = [0, 0, 0, 0];
    let cur = 0;
    let peak = 0;
    let prev = firstStart as number;
    for (const [t, d] of pts) {
      const bk = Math.min(cur, 3);
      b[bk] = (b[bk] ?? 0) + (t - prev);
      prev = t;
      cur += d;
      peak = Math.max(peak, cur);
    }
    b[0] = (b[0] ?? 0) + (t1 - prev);
    const [z0 = 0, z1 = 0, z2 = 0, z3 = 0] = b;
    concurrency = { zeroMs: z0, oneMs: z1, twoMs: z2, threePlusMs: z3, peak, windowMs: aWall };
    if (unmatched.length)
      notes.push(
        `${unmatched.length} unmatched agent-start(s) are excluded from concurrency; zero-agent time may be overstated`,
      );
  }

  // Measurement time recorded by `parity run` / `parity gate`.
  const measure: Record<string, { count: number; seconds: number }> = {};
  for (const e of events) {
    if (e.type !== "measure" || !str(e.command)) continue;
    measure[e.command as string] = measure[e.command as string] ?? { count: 0, seconds: 0 };
    const m = measure[e.command as string] as { count: number; seconds: number };
    m.count++;
    m.seconds += num(e.seconds) ?? 0;
  }

  // Pauses.
  const pauses: Array<{ from: number; to?: number; ms?: number }> = [];
  for (const e of events) {
    if (e.type === "paused") pauses.push({ from: ms(e) });
    else if (e.type === "resumed") {
      const open = [...pauses].reverse().find((p) => p.to === undefined);
      if (open) {
        open.to = ms(e);
        open.ms = open.to - open.from;
      }
    }
  }
  const tokenSwitches = events.filter((e) => e.type === "token-switched").length;

  // Score against elapsed time. Scores are per page, so a delta is only taken within one page.
  const scores = events
    .filter((e) => e.type === "score" && num(e.score) !== undefined)
    .map((e) => ({ ms: ms(e), page: str(e.page) ?? "(run)", score: e.score as number }));
  const pages = [...new Set(scores.map((s) => s.page))];
  const perPage = pages
    .filter((p) => scores.filter((s) => s.page === p).length >= 2)
    .flatMap((page) => {
      const s = scores.filter((x) => x.page === page);
      const a = s[0];
      const z = s.at(-1);
      if (!a || !z) return [];
      const points = z.score - a.score;
      const minutes = (z.ms - a.ms) / 6e4;
      return [
        {
          page,
          from: a.ms,
          to: z.ms,
          points,
          minutes,
          minutesPerPoint: points > 0 ? minutes / points : null,
        },
      ];
    });

  const tokens = computeTokens({
    runs,
    usage,
    phaseOf,
    roundOf,
    events,
    perPage,
    prices: o.prices,
    notes,
  });

  return {
    events: { used: events.length, total: all.length },
    window: { from: t0, to: t1, wallMs },
    phases,
    rounds,
    orchestratorContext: orchestratorContext(usage.orchestrator, events, roundOf),
    agents: {
      byType,
      longest,
      unmatched: unmatched.map((r) => ({
        agent: r.agent,
        task: r.task,
        page: r.page,
        startMs: r.startMs,
      })),
      orphanStops,
      total: runs.length,
      finished: finished.length,
      minutesPerCard,
    },
    gaps: computeGaps(runs, usage),
    concurrency,
    measure,
    pauses: { list: pauses, totalMs: pauses.reduce((s, p) => s + (p.ms ?? 0), 0), tokenSwitches },
    score: { series: scores.map((s) => ({ ...s, elapsedMin: (s.ms - t0) / 6e4 })), perPage },
    tokens,
    notes,
  };
}

function computeTokens(a: {
  runs: Run[];
  usage: Usage;
  phaseOf: (t: number) => string;
  roundOf: (t: number) => string;
  events: MigrationEvent[];
  perPage: Array<{ page: string; from: number; to: number; points: number }>;
  prices?: Prices;
  notes: string[];
}) {
  const { runs, usage } = a;
  const looked = runs.filter((r) => usage.runs.has(r.key));
  const measured = looked.filter((r) => usage.runs.get(r.key));
  const orch = usage.orchestrator;
  if (!looked.length && !orch) {
    if (runs.length)
      a.notes.push("tokens not measured: no transcript could be located (see --transcripts)");
    return null;
  }
  const notMeasured = runs.filter((r) => !usage.runs.get(r.key));
  if (notMeasured.length)
    a.notes.push(
      `tokens not measured for ${notMeasured.length} of ${runs.length} agent run(s): transcript missing or unreadable`,
    );
  if (orch === null)
    a.notes.push("orchestrator tokens not measured: main transcript missing or unreadable");

  const U = (r: Run) => usage.runs.get(r.key) ?? null;
  let agents = zeroTokens();
  for (const r of measured) agents = addTokens(agents, (U(r) as TranscriptUsage).tokens);
  const orchestrator = orch ? orch.tokens : null;
  const total = orchestrator ? addTokens(agents, orchestrator) : agents;
  const kind = (k: "input" | "output" | "cacheRead" | "cacheCreation") => ({ tokens: total[k], share: share(total[k], total.total) });

  const byAgent = [...new Set(runs.map((r) => r.agent))]
    .map((agent) => {
      const rs = runs.filter((r) => r.agent === agent);
      const m = rs.filter((r) => U(r));
      const t = m.reduce((s, r) => addTokens(s, (U(r) as TranscriptUsage).tokens), zeroTokens());
      return {
        agent,
        runs: rs.length,
        measured: m.length,
        tokens: t,
        share: share(t.total, total.total),
      };
    })
    .sort((x, y) => y.tokens.total - x.tokens.total);
  const topRuns = [...measured]
    .sort((x, y) => (U(y) as TranscriptUsage).tokens.total - (U(x) as TranscriptUsage).tokens.total)
    .slice(0, 5)
    .map((r) => {
      const u = U(r) as TranscriptUsage;
      return {
        agent: r.agent,
        task: r.task,
        page: r.page,
        tokens: u.tokens,
        share: share(u.tokens.total, total.total),
        turns: u.turns,
      };
    });
  const contextGrowth = [...measured]
    .map((r) => ({
      agent: r.agent,
      task: r.task,
      firstInput: (U(r) as TranscriptUsage).firstInput,
      lastInput: (U(r) as TranscriptUsage).lastInput,
    }))
    .sort((x, y) => y.lastInput - x.lastInput)
    .slice(0, 5);

  // Time-keyed split: an agent run lands in the phase/round it started in, the
  // orchestrator's messages in the one each message was written in.
  const split = (label: (t: number) => string) => {
    const m = new Map<string, { agents: number; orchestrator: number }>();
    const bump = (k: string, f: "agents" | "orchestrator", v: number) => {
      const x = m.get(k) ?? { agents: 0, orchestrator: 0 };
      x[f] += v;
      m.set(k, x);
    };
    for (const r of measured)
      bump(label(r.startMs), "agents", (U(r) as TranscriptUsage).tokens.total);
    for (const x of orch?.messages ?? []) bump(label(x.ts), "orchestrator", x.tokens.total);
    return [...m].map(([key, v]) => ({ key, ...v, total: v.agents + v.orchestrator }));
  };

  const tools: Record<string, { calls: number; resultBytes: number }> = {};
  for (const u of [...measured.map((r) => U(r) as TranscriptUsage), ...(orch ? [orch] : [])])
    for (const [name, t] of Object.entries(u.tools)) {
      tools[name] = tools[name] ?? { calls: 0, resultBytes: 0 };
      const x = tools[name] as { calls: number; resultBytes: number };
      x.calls += t.calls;
      x.resultBytes += t.resultBytes;
    }

  const commits = a.events.filter((e) => e.type === "commit").length;
  const inWindow = (from: number, to: number) =>
    measured
      .filter((r) => r.startMs >= from && r.startMs <= to)
      .reduce((s, r) => s + (U(r) as TranscriptUsage).tokens.total, 0) +
    (orch?.messages ?? [])
      .filter((x) => x.ts >= from && x.ts <= to)
      .reduce((s, x) => s + x.tokens.total, 0);

  let cost: undefined | { total: number; unpriced: string[] };
  if (a.prices) {
    const byModel: Record<string, Tokens> = {};
    for (const u of [...measured.map((r) => U(r) as TranscriptUsage), ...(orch ? [orch] : [])])
      for (const [k, t] of Object.entries(u.byModel))
        byModel[k] = addTokens(byModel[k] ?? zeroTokens(), t);
    let sum = 0;
    const unpriced: string[] = [];
    for (const [k, t] of Object.entries(byModel)) {
      const p = a.prices[k];
      if (!p) unpriced.push(k);
      else
        sum +=
          (t.input * p.input +
            t.output * p.output +
            t.cacheRead * p.cacheRead +
            t.cacheCreation * p.cacheCreation) /
          1e6;
    }
    cost = { total: sum, unpriced };
  }

  return {
    coverage: {
      runsMeasured: measured.length,
      runsTotal: runs.length,
      orchestratorMeasured: Boolean(orch),
    },
    total,
    orchestrator,
    agents,
    byKind: {
      input: kind("input"),
      output: kind("output"),
      cacheRead: kind("cacheRead"),
      cacheCreation: kind("cacheCreation"),
    },
    byAgent,
    topRuns,
    byPhase: split(a.phaseOf),
    byRound: split(a.roundOf),
    tools: Object.entries(tools)
      .map(([tool, t]) => ({
        tool,
        calls: t.calls,
        resultBytes: t.resultBytes,
        estTokens: Math.round(t.resultBytes / 4),
      }))
      .sort((x, y) => y.resultBytes - x.resultBytes),
    contextGrowth,
    perOutcome: {
      commits,
      tokensPerCommit: commits ? total.total / commits : null,
      perScorePoint: a.perPage
        .filter((p) => p.points > 0)
        .map((p) => ({
          page: p.page,
          points: p.points,
          tokens: inWindow(p.from, p.to),
          tokensPerPoint: inWindow(p.from, p.to) / p.points,
        })),
      findingsClosed: "not derivable: the event log records scores, not findings",
    },
    cost,
  };
}

export type Timeline = ReturnType<typeof computeTimeline>;
