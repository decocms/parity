/**
 * Spans: how long each piece of a migration took, on the one event log (#1072).
 *
 * Written two ways, both additive lines of events.jsonl:
 *  - `span-start` / `span-stop` sharing a `spanId`, when the code does not know yet how long it will take. A killed
 *    process leaves the start alone: that span reads "not closed", never as a step that ran until now.
 *  - one `span` line with `ms`, when the code already measured it (a wait it looped through).
 *
 * The duration is measured on the process's monotonic clock and written on the stop (`ms`): a wall clock that went
 * back (NTP, a VM restored, a laptop that slept) would otherwise give a negative or an inflated step. Only a stop
 * without `ms` falls back to the timestamps, and one that went back is said, not counted.
 *
 * Read with what the log already says, never written again: agents (`agent-start/stop`), page-loop steps
 * (`step-start/stop`), measurements (`measure`), halts (`halt-start/end`) and questions a person answers
 * (`question-parked/answered`) become spans in `readSpans`, so an old log without a single `span-*` line still
 * gives its agents, steps and waits, and says that its worker, checkout and install times were not recorded.
 */
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { MigrationEvent } from "../events.ts";
import { emitEvent } from "../events.ts";
import { pairRuns } from "./compute.ts";

/** Who and what a span is about. All optional: a field nobody knew stays absent, never guessed. */
export interface SpanAbout {
  /** The worker task (`WorkerTask.id`): an agent's dispatch id, a page-loop step's id. */
  task?: string;
  /** Which worker ran it, and its kind and size: what machine time is priced by (`cost.ts`). */
  worker?: string;
  workerKind?: string;
  memoryGB?: number;
  cpus?: number;
  card?: string;
  page?: string;
  phase?: string;
  /** The agent type, bare (`fixer`). */
  role?: string;
  attempt?: number;
  round?: number;
  /** What ran, when the kind alone does not say (a gate's step, a command's first word). */
  name?: string;
  /** The commit it worked on: the same build twice on one commit is work done again. */
  sha?: string;
  /** An install only: `tree` (the checkout already had its packages), `shared` (the download cache had some), `cold`. */
  cache?: "tree" | "shared" | "cold";
}

const clean = (o: object) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ""));

/** Open a span; call what it returns, once, with the result. A second call writes nothing. */
export function openSpan(
  dir: string,
  kind: string,
  about: SpanAbout = {},
): (result: string, more?: SpanAbout) => void {
  const spanId = randomBytes(6).toString("hex");
  const t0 = performance.now();
  emitEvent(dir, "span-start", { spanId, kind, ...clean(about) });
  let done = false;
  return (result, more = {}) => {
    if (done) return;
    done = true;
    emitEvent(dir, "span-stop", {
      spanId,
      kind,
      result,
      ms: Math.round(performance.now() - t0),
      ...clean(more),
    });
  };
}

/**
 * A span the code already measured: one line, closed by construction. `endedAt` (epoch ms) when it ended before
 * now: the line's `ts` is its end, as for every `span` line, so a reader places it there and nothing else changes.
 */
export function spanLine(
  dir: string,
  kind: string,
  ms: number,
  about: SpanAbout & { result?: string } = {},
  endedAt?: number,
): void {
  emitEvent(dir, "span", {
    kind,
    ms: Math.max(0, Math.round(ms)),
    ...clean(about),
    ...(endedAt === undefined ? {} : { ts: new Date(endedAt).toISOString() }),
  });
}

/** `f` inside a span. `resultOf` names the result of a value; a throw is `failed`, or `aborted` when `signal` was. */
export async function timed<T>(
  dir: string,
  kind: string,
  about: SpanAbout,
  f: () => Promise<T>,
  o: { resultOf?: (v: T) => string; signal?: AbortSignal } = {},
): Promise<T> {
  const close = openSpan(dir, kind, about);
  try {
    const v = await f();
    close(o.resultOf ? o.resultOf(v) : "ok");
    return v;
  } catch (e) {
    close(o.signal?.aborted ? "aborted" : "failed");
    throw e;
  }
}

// ---- reading --------------------------------------------------------------------------------------

export type SpanSource = "span" | "agent" | "step" | "measure" | "halt" | "question";

export interface Span extends SpanAbout {
  kind: string;
  source: SpanSource;
  startMs: number;
  /** Absent = not closed: its process may have been killed. Never added up as work. */
  stopMs?: number;
  /** The duration; absent when not closed or not knowable (a stop timestamped before its start). */
  ms?: number;
  result?: string;
  /** Closed, but its timestamps went backwards and it carried no monotonic duration. */
  clockBack?: true;
  /** The id that ties it to its children (`task` on the worker's spans): a step's or an agent's own id. */
  id?: string;
}

/** The kinds that are waiting, not work. Everything under `wait:` is one; the reason is after the colon. */
export const isWait = (kind: string) => kind.startsWith("wait:");
/** The span that holds a worker's whole task: machine time, and the parent of its pieces. */
export const TASK = "task";

const REVIEW_STEPS = new Set(["reviewer", "review", "security", "qa", "merge"]);
const HALT_KIND: Record<string, string> = {
  "usage-limit": "wait:usage-limit",
  "waiting-owner": "wait:person",
};

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const at = (e: MigrationEvent) => Date.parse(e.ts);
const bare = (a: string) => a.replace(/^parity:/, "");

function aboutOf(e: MigrationEvent): SpanAbout {
  return clean({
    task: str(e.task),
    worker: str(e.worker),
    workerKind: str(e.workerKind),
    memoryGB: num(e.memoryGB),
    cpus: num(e.cpus),
    card: str(e.card),
    page: str(e.page),
    phase: str(e.phase),
    role: str(e.role),
    attempt: num(e.attempt),
    round: num(e.round),
    name: str(e.name),
    sha: str(e.sha),
    cache: str(e.cache),
  }) as SpanAbout;
}

/** A start and its stop: by the monotonic `ms` when the stop has it, else by the timestamps if they go forward. */
function closeWith(s: Span, stopTs: number, ms?: number): void {
  s.stopMs = stopTs;
  if (ms !== undefined && ms >= 0) s.ms = ms;
  else if (stopTs >= s.startMs) s.ms = stopTs - s.startMs;
  else s.clockBack = true;
}

export interface SpanRead {
  spans: Span[];
  /** Whether any `span-*` line exists: without one, worker, checkout and install times were never recorded. */
  emitted: boolean;
  /** What the log could not say, in words. */
  notes: string[];
}

export function readSpans(events: MigrationEvent[]): SpanRead {
  const spans: Span[] = [];
  const notes: string[] = [];
  let emitted = false;
  let orphanStops = 0;

  // ---- written spans
  const open = new Map<string, Span>();
  for (const e of events) {
    if (e.type === "span") {
      emitted = true;
      const ms = num(e.ms);
      const stop = at(e);
      if (ms === undefined || !str(e.kind)) continue;
      spans.push({
        ...aboutOf(e),
        kind: String(e.kind),
        source: "span",
        startMs: stop - ms,
        stopMs: stop,
        ms,
        result: str(e.result),
      });
    } else if (e.type === "span-start" && str(e.spanId)) {
      emitted = true;
      const s: Span = {
        ...aboutOf(e),
        kind: str(e.kind) ?? "unknown",
        source: "span",
        startMs: at(e),
      };
      open.set(String(e.spanId), s);
      spans.push(s);
    }
  }
  for (const e of events) {
    if (e.type !== "span-stop") continue;
    const s = open.get(String(e.spanId));
    if (!s || s.stopMs !== undefined) {
      orphanStops++;
      continue;
    }
    Object.assign(s, aboutOf(e));
    s.result = str(e.result);
    closeWith(s, at(e), num(e.ms));
  }

  // ---- agents: what `agent-start/stop` already say
  const attempts = new Map<string, number>();
  const stopped = new Set<string>();
  for (const e of events) {
    if (e.type === "agent-start" && str(e.id) && num(e.attempt) !== undefined)
      attempts.set(String(e.id), e.attempt as number);
    if ((e.type === "agent-stop" || e.type === "agent-orphaned") && str(e.id))
      stopped.add(String(e.id));
  }
  for (const r of pairRuns(events).runs) {
    const s: Span = clean({
      kind: "agent",
      source: "agent",
      id: r.id,
      task: r.id,
      startMs: r.startMs,
      role: bare(r.agent),
      card: r.card ?? r.component,
      page: r.page,
      phase: r.phase,
      round: r.round,
      attempt: r.id ? attempts.get(r.id) : undefined,
    }) as unknown as Span;
    if (r.stopMs !== undefined) {
      s.stopMs = r.stopMs;
      s.ms = r.durationMs;
      s.result =
        r.ok === true
          ? "ok"
          : r.signal
            ? (r.signal.split(":")[0] as string)
            : r.ok === false
              ? "failed"
              : undefined;
    } else if (r.id && stopped.has(r.id)) {
      // `pairRuns` drops a stop timestamped before its start: it was closed, the clock is what went back.
      s.clockBack = true;
      s.stopMs = r.startMs;
    }
    spans.push(s);
  }

  // ---- page-loop steps
  const steps = new Map<string, Span>();
  for (const e of events) {
    if (e.type === "step-start" && str(e.id)) {
      const name = str(e.step) ?? "unknown";
      const cards = Array.isArray(e.cards)
        ? (e.cards as unknown[]).filter((c) => typeof c === "string").join("+")
        : undefined;
      const s: Span = clean({
        kind: name === "build" ? "build" : `gate:${name}`,
        source: "step",
        id: String(e.id),
        task: String(e.id),
        name,
        startMs: at(e),
        page: str(e.page),
        card: cards,
        round: num(e.round),
        sha: str(e.sha),
      }) as unknown as Span;
      steps.set(String(e.id), s);
      spans.push(s);
    } else if (e.type === "step-stop") {
      const s = steps.get(String(e.id));
      if (s && s.stopMs === undefined) {
        s.result = str(e.outcome);
        closeWith(s, at(e));
      }
    }
  }

  // ---- measurements that already carry their own duration
  for (const e of events) {
    if (e.type !== "measure") continue;
    const sec = num(e.seconds);
    if (sec === undefined) continue;
    const ms = Math.round(sec * 1000);
    spans.push({
      kind: e.command === "gate" ? "gate:parity-gate" : "capture",
      source: "measure",
      name: str(e.command),
      startMs: at(e) - ms,
      stopMs: at(e),
      ms,
      result: e.exit === 0 ? "ok" : `exit ${String(e.exit)}`,
    });
  }

  // ---- waits: halts, and the questions a person answers
  const halts = new Map<string, Span>();
  for (const e of events) {
    if (e.type === "halt-start" && str(e.haltId)) {
      const reason = str(e.reason) ?? "unknown";
      const s: Span = {
        kind: HALT_KIND[reason] ?? `wait:${reason}`,
        source: "halt",
        name: reason,
        startMs: at(e),
      };
      halts.set(String(e.haltId), s);
      spans.push(s);
    } else if (e.type === "halt-end") {
      const s = halts.get(String(e.haltId));
      if (s && s.stopMs === undefined) closeWith(s, at(e));
    }
  }
  const asked = new Map<string, Span>();
  for (const e of events) {
    if (e.type === "question-parked" && str(e.id)) {
      const step = str(e.step);
      const s: Span = clean({
        kind: step && REVIEW_STEPS.has(step) ? "wait:review" : "wait:person",
        source: "question",
        name: step ?? str(e.kind),
        page: str(e.page),
        startMs: at(e),
      }) as unknown as Span;
      asked.set(String(e.id), s);
      spans.push(s);
    } else if (e.type === "question-answered") {
      const s = asked.get(String(e.id));
      if (s && s.stopMs === undefined) {
        s.result = "answered";
        closeWith(s, at(e));
      }
    }
  }

  // ---- the phase each span started in, from the log's own phase changes
  const phases = events
    .filter((e) => e.type === "phase-change" && str(e.phase))
    .map((e) => ({ t: at(e), phase: String(e.phase) }))
    .sort((a, b) => a.t - b.t);
  for (const s of spans) {
    if (s.phase) continue;
    let p: string | undefined;
    for (const c of phases) {
      if (c.t > s.startMs) break;
      p = c.phase;
    }
    if (p) s.phase = p;
  }

  if (!emitted)
    notes.push(
      "no span-* line in this log (written before #1072, or by a CLI-only run): worker, slot, checkout and install times were not recorded; agents, steps, measurements and waits come from their own events",
    );
  const back = spans.filter((s) => s.clockBack).length;
  if (back)
    notes.push(
      `${back} span(s) closed with a timestamp before their start (the clock went back): their duration is unknown, not counted`,
    );
  if (orphanStops) notes.push(`${orphanStops} span-stop line(s) without a matching start: ignored`);
  spans.sort((a, b) => a.startMs - b.startMs);
  return { spans, emitted, notes };
}

/** Wall time covered by the intervals: overlaps counted once. */
export function unionMs(iv: Array<[number, number]>): number {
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

/** A closed span's interval, with the monotonic duration as its length. */
export const interval = (s: Span): [number, number] | null =>
  s.ms === undefined || s.stopMs === undefined ? null : [s.stopMs - s.ms, s.stopMs];
