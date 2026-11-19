/**
 * How long is the rest of a milestone: remaining work x what THIS migration measured for that kind
 * of work, over the slots the machine can run at once, plus the orchestrator's own per-round
 * overhead. Pure: events and plan in, a range (or an honest "no data") out.
 *
 * ponytail: the ceiling is a single migration's own history. Medians are weighted means of the
 * per-(agent, outcome) medians `parity time` reports, rounds are `ceil(units / slots)`, and a
 * kind with too few runs borrows the pooled figure. Upgrade path: raw durations from several
 * migrations, so the range comes from a distribution instead of two points.
 */

/** Below this many timed agent runs the migration has not measured anything we may extrapolate from. */
export const MIN_TIMED_RUNS = 10;
/** An agent type needs this many runs of its own to be used alone; below it, it borrows the pool. */
const MIN_OWN_RUNS = 3;

export interface WorkCell {
  agent: string;
  n: number;
  medianMs: number;
  p90Ms: number;
}
export interface RoundTime {
  activeMs: number;
  agentWallMs: number;
}
/** Remaining units of work in a milestone, by the agent that does them. */
export interface RemainingWork {
  /** Components not started: a porter. */
  port: number;
  /** Components that differ from prod, and open cards without a component: a fixer. */
  fix: number;
  /** Components ported but never measured: qa. */
  verify: number;
}

export type Estimate =
  | { status: "none"; reason: string; timedRuns: number }
  | { status: "done" }
  | { status: "range"; lowMs: number; highMs: number; slots: number; batches: number; timedRuns: number; pooled: string[] };

const base = (agent: string) => agent.replace(/^parity:/, "");

function stats(work: WorkCell[]) {
  const by = new Map<string, { n: number; med: number; p90: number }>();
  const add = (k: string, c: WorkCell) => {
    const a = by.get(k) ?? { n: 0, med: 0, p90: 0 };
    a.n += c.n;
    a.med += c.medianMs * c.n;
    a.p90 += c.p90Ms * c.n;
    by.set(k, a);
  };
  for (const c of work) {
    add(base(c.agent), c);
    add("*", c);
  }
  const fin = (k: string) => {
    const a = by.get(k);
    return a?.n ? { n: a.n, med: a.med / a.n, p90: a.p90 / a.n } : null;
  };
  return { fin, timedRuns: by.get("*")?.n ?? 0 };
}

export function estimateMilestone(o: {
  remaining: RemainingWork;
  work: WorkCell[];
  rounds: RoundTime[];
  /** Agents the machine can run at once right now (`decideCapacity().slots`, capped by `budget.maxParallel`). */
  slots: number;
}): Estimate {
  const { fin, timedRuns } = stats(o.work);
  if (timedRuns < MIN_TIMED_RUNS)
    return {
      status: "none",
      reason: `sem dados suficientes: ${timedRuns} de ${MIN_TIMED_RUNS} execuções de agente medidas nesta migração`,
      timedRuns,
    };
  const units = [
    ["porter", o.remaining.port],
    ["fixer", o.remaining.fix],
    ["qa", o.remaining.verify],
  ] as const;
  const total = units.reduce((a, [, n]) => a + n, 0);
  if (total <= 0) return { status: "done" };

  const pool = fin("*");
  if (!pool) return { status: "none", reason: "sem dados suficientes", timedRuns };
  const pooled: string[] = [];
  let med = 0;
  let p90 = 0;
  for (const [agent, n] of units) {
    if (!n) continue;
    const own = fin(agent);
    const useOwn = own !== null && own.n >= MIN_OWN_RUNS;
    const s = useOwn ? own : pool;
    if (!useOwn) pooled.push(agent);
    med += n * s.med;
    p90 += n * s.p90;
  }
  med /= total;
  p90 /= total;

  const slots = Math.max(1, Math.floor(o.slots));
  // Each batch dispatches up to `slots` agents at once and costs one agent run of wall time.
  const batches = Math.ceil(total / slots);
  // A round with no agent in it (discovery, a pure wait) says nothing about the cost of dispatching one.
  const overheads = o.rounds.filter((r) => r.agentWallMs > 0).map((r) => Math.max(0, r.activeMs - r.agentWallMs)).sort((a, b) => a - b);
  const overhead = overheads.length ? (overheads[overheads.length >> 1] as number) : 0;
  const lowMs = batches * (med + overhead);
  const highMs = Math.max(lowMs, batches * (p90 + overhead));
  return { status: "range", lowMs, highMs, slots, batches, timedRuns, pooled };
}
