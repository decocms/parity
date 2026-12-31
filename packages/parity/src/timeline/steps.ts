/**
 * `parity time --steps`, the pure part: spans in, per kind of step how many, how long (total, median, p90), the
 * longest ones, the work done again, and the share of the run that was waiting, by reason.
 *
 * Spans overlap: several agents run at once, and a page-loop step holds the worker's checkout and install. So two
 * totals are kept apart, and neither is passed off as the other: `wallMs` is the time anything ran (overlaps once),
 * `summedMs` is the work the machines did (each span once, a step's own pieces not again). A span that was never
 * closed is listed and counted as open, never added up.
 */
import type { MigrationEvent } from "../events.ts";
import { type Span, TASK, interval, isWait, readSpans, unionMs } from "./spans.ts";

export interface KindStats {
  kind: string;
  /** Closed spans with a duration: what the figures below are made of. */
  n: number;
  totalMs: number;
  medianMs: number;
  p90Ms: number;
  /** Closed with a result that is not a pass (failed, changes, lost, aborted…). */
  failed: number;
  /** Never closed: not in `n`, not in any figure. */
  open: number;
}

export interface SpanBrief {
  kind: string;
  ms: number;
  startedAt: string;
  result?: string;
  page?: string;
  card?: string;
  role?: string;
  worker?: string;
  name?: string;
}

export interface StepsReport {
  noData: false;
  /** First to last event of the log. */
  wallMs: number;
  /** Whether the log has `span-*` lines; false = an old log, said in `notes`. */
  emitted: boolean;
  notes: string[];
  work: { wallMs: number; summedMs: number };
  kinds: KindStats[];
  longest: SpanBrief[];
  redone: {
    /** The same build, install or gate on the same commit more than once: `extraMs` is every run past the first. */
    sameCommit: Array<{ kind: string; sha: string; n: number; extraMs: number }>;
    /** A step that failed and was done again: `lostMs` is the time of the failed attempts. */
    afterFailure: Array<{ kind: string; on: string; failed: number; lostMs: number }>;
    totalMs: number;
  };
  waiting: {
    wallMs: number;
    /** `wallMs` over the log's wall time; null when the log spans no time. */
    share: number | null;
    byReason: Array<{ reason: string; n: number; wallMs: number; summedMs: number; open: number }>;
  };
  open: { count: number; oldest: SpanBrief[] };
}

const PASS = new Set(["ok", "done", "answered", "passed", "identical", "approved", "inconclusive"]);
const failedResult = (r?: string) => r !== undefined && !PASS.has(r);

const nearestRank = (sorted: number[], p: number) =>
  sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? 0;
const median = (s: number[]) => {
  if (!s.length) return 0;
  const h = s.length >> 1;
  return s.length % 2 ? (s[h] ?? 0) : ((s[h - 1] ?? 0) + (s[h] ?? 0)) / 2;
};

const brief = (s: Span): SpanBrief =>
  Object.fromEntries(
    Object.entries({
      kind: s.kind,
      ms: s.ms ?? 0,
      startedAt: new Date(s.startMs).toISOString(),
      result: s.result,
      page: s.page,
      card: s.card,
      role: s.role,
      worker: s.worker,
      name: s.name,
    }).filter(([, v]) => v !== undefined),
  ) as unknown as SpanBrief;

/**
 * A worker's piece of a page-loop step (`task` is the step's id): the step's own time already holds it, so it is
 * not summed twice. An agent's pieces are not inside its span (the checkout comes before the dispatch starts).
 */
function nestedIn(spans: Span[]): (s: Span) => boolean {
  const steps = new Set(
    spans.filter((s) => s.source === "step" && s.id).map((s) => s.id as string),
  );
  return (s) => s.source === "span" && s.task !== undefined && steps.has(s.task);
}

export function stepsOf(
  spans: Span[],
  o: { top?: number; wallMs: number; emitted: boolean; notes: string[] },
): StepsReport {
  const top = Math.max(1, o.top ?? 10);
  const closed = spans.filter((s) => s.ms !== undefined);
  const nested = nestedIn(spans);

  const byKind = new Map<string, Span[]>();
  for (const s of spans) {
    if (s.kind === TASK) continue;
    const g = byKind.get(s.kind) ?? [];
    g.push(s);
    byKind.set(s.kind, g);
  }
  const kinds: KindStats[] = [...byKind].map(([kind, g]) => {
    const ms = g.flatMap((s) => (s.ms === undefined ? [] : [s.ms])).sort((a, b) => a - b);
    return {
      kind,
      n: ms.length,
      totalMs: ms.reduce((a, b) => a + b, 0),
      medianMs: median(ms),
      p90Ms: nearestRank(ms, 0.9),
      failed: g.filter((s) => s.ms !== undefined && failedResult(s.result)).length,
      open: g.filter((s) => s.stopMs === undefined).length,
    };
  });
  kinds.sort((a, b) => b.totalMs - a.totalMs || a.kind.localeCompare(b.kind));

  const work = closed.filter((s) => !isWait(s.kind));
  const ivs = (xs: Span[]) =>
    xs.flatMap((s) => {
      const iv = interval(s);
      return iv ? [iv] : [];
    });
  const workWall = unionMs(ivs(work));
  const workSummed = work
    .filter((s) => s.kind !== TASK && !nested(s))
    .reduce((a, s) => a + (s.ms ?? 0), 0);

  const longest = closed
    .filter((s) => s.kind !== TASK)
    .sort((a, b) => (b.ms ?? 0) - (a.ms ?? 0))
    .slice(0, top)
    .map(brief);

  // ---- work done again
  const redoable = work.filter((s) => s.kind !== TASK);
  const same = new Map<string, Span[]>();
  for (const s of redoable) {
    if (!s.sha || !/^(build|install|gate:|command)/.test(s.kind)) continue;
    const k = JSON.stringify([s.kind, s.name ?? "", s.sha]);
    same.set(k, [...(same.get(k) ?? []), s]);
  }
  const sameCommit = [...same.values()]
    .filter((g) => g.length > 1)
    .map((g) => {
      const sorted = [...g].sort((a, b) => a.startMs - b.startMs);
      return {
        kind: sorted[0]?.kind as string,
        sha: sorted[0]?.sha as string,
        n: g.length,
        extraMs: sorted.slice(1).reduce((a, s) => a + (s.ms ?? 0), 0),
      };
    })
    .sort((a, b) => b.extraMs - a.extraMs);
  const again = new Map<string, Span[]>();
  for (const s of redoable) {
    const on = s.card ?? s.page;
    if (!on) continue;
    const k = JSON.stringify([s.kind, s.name ?? s.role ?? "", on]);
    again.set(k, [...(again.get(k) ?? []), s]);
  }
  const afterFailure = [...again]
    .flatMap(([k, g]) => {
      const sorted = [...g].sort((a, b) => a.startMs - b.startMs);
      // A failure counts as work lost only when something came after it: the last failed attempt is the open problem.
      const lost = sorted.slice(0, -1).filter((s) => failedResult(s.result));
      const [kind, , on] = JSON.parse(k) as [string, string, string];
      return lost.length
        ? [{ kind, on, failed: lost.length, lostMs: lost.reduce((a, s) => a + (s.ms ?? 0), 0) }]
        : [];
    })
    .sort((a, b) => b.lostMs - a.lostMs);

  // ---- waiting, by reason: one reason's overlaps once (a halt and a question on the same person)
  const waits = spans.filter((s) => isWait(s.kind));
  const reasons = new Map<string, Span[]>();
  for (const s of waits) reasons.set(s.kind.slice(5), [...(reasons.get(s.kind.slice(5)) ?? []), s]);
  const byReason = [...reasons]
    .map(([reason, g]) => ({
      reason,
      n: g.filter((s) => s.ms !== undefined).length,
      wallMs: unionMs(ivs(g)),
      summedMs: g.reduce((a, s) => a + (s.ms ?? 0), 0),
      open: g.filter((s) => s.stopMs === undefined).length,
    }))
    .sort((a, b) => b.wallMs - a.wallMs);
  const waitWall = unionMs(ivs(waits));

  const open = spans.filter((s) => s.stopMs === undefined);
  return {
    noData: false,
    wallMs: o.wallMs,
    emitted: o.emitted,
    notes: o.notes,
    work: { wallMs: workWall, summedMs: workSummed },
    kinds,
    longest,
    redone: {
      sameCommit,
      afterFailure,
      totalMs:
        sameCommit.reduce((a, r) => a + r.extraMs, 0) +
        afterFailure.reduce((a, r) => a + r.lostMs, 0),
    },
    waiting: { wallMs: waitWall, share: o.wallMs > 0 ? waitWall / o.wallMs : null, byReason },
    open: {
      count: open.length,
      oldest: open.slice(0, top).map((s) => ({ ...brief(s), ms: 0 })),
    },
  };
}

export type StepsResult = StepsReport | { noData: true; reason: string };

export function computeSteps(events: MigrationEvent[], o: { top?: number } = {}): StepsResult {
  if (!events.length) return { noData: true, reason: "the log has no events" };
  const { spans, emitted, notes } = readSpans(events);
  const ts = events.map((e) => Date.parse(e.ts)).filter(Number.isFinite);
  const wallMs = ts.length ? Math.max(...ts) - Math.min(...ts) : 0;
  if (!spans.length)
    return {
      noData: true,
      reason: "nothing in the log has a duration: no agent, step, measurement, wait or span",
    };
  return stepsOf(spans, { top: o.top, wallMs, emitted, notes });
}

export interface StepsCompare {
  kinds: Array<{
    kind: string;
    a: Pick<KindStats, "n" | "totalMs" | "medianMs"> | null;
    b: Pick<KindStats, "n" | "totalMs" | "medianMs"> | null;
    /** b − a; null when one side never ran that kind: "not there" is not 0 ms. */
    deltaMs: number | null;
  }>;
}

/** Two migrations, or two rounds, kind by kind. A kind on one side only is said as missing on the other. */
export function compareSteps(a: StepsReport, b: StepsReport): StepsCompare {
  const pick = (k?: KindStats) => (k ? { n: k.n, totalMs: k.totalMs, medianMs: k.medianMs } : null);
  const names = [...new Set([...a.kinds, ...b.kinds].map((k) => k.kind))];
  const kinds = names.map((kind) => {
    const x = pick(a.kinds.find((k) => k.kind === kind));
    const y = pick(b.kinds.find((k) => k.kind === kind));
    return { kind, a: x, b: y, deltaMs: x && y ? y.totalMs - x.totalMs : null };
  });
  kinds.sort(
    (p, q) => Math.abs(q.deltaMs ?? 0) - Math.abs(p.deltaMs ?? 0) || p.kind.localeCompare(q.kind),
  );
  return { kinds };
}
