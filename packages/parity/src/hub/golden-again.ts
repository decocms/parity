/**
 * Production recorded again, on demand (#1236): when the recording in use is wrong (a cookie banner held over the
 * page, which the recorder now accepts) or the store changed under a long migration. The pattern is "Trazer mudanças
 * da origem" (`drift-now.ts`), and it holds the same way:
 *
 * - The ask is an event (`golden-again-ask`), so it outlives the hub. It is taken once: by the run loop at a round
 *   boundary while a run goes, or by the hub at once when none does (a paused run included: nothing reads the
 *   recording then). Either reads under `golden-again.lock` and looks for the ask's end again under it.
 * - At a round boundary no page's agent is at work, so none reads the recording while it is swapped: the run waits
 *   for the recording, which is the simpler of the two safe choices. A joined computer's task already holds its own
 *   read-only copy by identity (`golden-copy.ts`), and its next task fetches the new one.
 * - The new recording is made beside the old one (`runGolden` with `again`) and replaces it only when it is whole
 *   and holds at least as many of the plan's pages. Otherwise the old one stays, and the end says why.
 * - Nothing measured against the old recording stands for the new one. A recording that replaced it opens a round
 *   with no page (`goldenAgainOf().recorded`, taken by the router's `filedRound`): the round's verification measures
 *   every page of the milestone against the new one, sends back those below target, and leaves the rest closed. Until
 *   then each reading taken before it says so (`staleReadings`).
 */
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { emitEvent } from "../events.ts";
import { readEvents, readJson } from "./data.ts";
import { claimLock, newRec, releaseLock } from "./dir-lock.ts";
import { type GoldenOutcome, runGolden } from "./golden-step.ts";
import type { Json } from "./page-loop-record.ts";

type Ev = ReturnType<typeof readEvents>[number];
type Deps = Parameters<typeof runGolden>[1];

export type GoldenAgainRecord = { id: string } & GoldenOutcome;

/** The ids of the asks a round was opened for. */
const openedFor = (events: Ev[]) =>
  new Set(
    events.flatMap((e) => (e.type === "round-start" && Array.isArray(e.golden) ? e.golden : [])),
  );

/**
 * The asks on record, for the run router. `asked`: the oldest with no end (`tries`: its starts, each a try that was
 * killed). `recorded`: the asks whose recording replaced the old one and that no round was opened for yet.
 */
export function goldenAgainOf(events: Ev[]): {
  asked: string | null;
  tries: number;
  recorded: string[];
} {
  const ends = events.filter((e) => e.type === "golden-again-end");
  const ended = new Set(ends.map((e) => e.id));
  const asked = events.find((e) => e.type === "golden-again-ask" && !ended.has(e.id))?.id;
  const opened = openedFor(events);
  return {
    asked: typeof asked === "string" ? asked : null,
    tries: events.filter((e) => e.type === "golden-again-start" && e.id === asked).length,
    recorded: ends
      .filter((e) => e.status === "recorded" && !opened.has(e.id))
      .map((e) => String(e.id)),
  };
}

/** Records an ask, or gives back the one already waiting: a second click records nothing more. */
export function askGoldenAgain(
  dir: string,
  by: string,
  now = Date.now(),
): { id: string; fresh: boolean } {
  const waiting = goldenAgainOf(readEvents(dir)).asked;
  if (waiting) return { id: waiting, fresh: false };
  const id = `g-${now.toString(36)}`;
  emitEvent(dir, "golden-again-ask", { id, by });
  return { id, fresh: true };
}

/**
 * Records production again for the waiting ask (or `id`) and writes its end. Null: there is none to take, or it was
 * stopped midway, which writes no end, so the ask is taken again and never lost. A throw is a `failed` end.
 */
export async function runGoldenAgain(
  o: { dir: string; id?: string; signal?: AbortSignal },
  deps: Deps,
): Promise<GoldenAgainRecord | null> {
  const dir = resolve(o.dir);
  const signal = o.signal ?? new AbortController().signal;
  const lock = join(dir, "golden-again.lock");
  const rec = newRec();
  // The other consumer holds it for one recording at most: waited for, so a run's step never ends without a record.
  while (!claimLock(lock, Number.POSITIVE_INFINITY, rec)) {
    if (signal.aborted) return null;
    await delay(500);
  }
  try {
    const events = readEvents(dir);
    const id = o.id ?? goldenAgainOf(events).asked;
    if (!id) return null;
    const end = events.find((e) => e.type === "golden-again-end" && e.id === id);
    if (end) return end as unknown as GoldenAgainRecord;
    emitEvent(dir, "golden-again-start", { id });
    let out: GoldenOutcome;
    try {
      out = await runGolden({ dir, signal, again: true }, deps);
    } catch (e) {
      out = { status: "failed", reason: (e as Error).message };
    }
    if (signal.aborted) return null;
    const record: GoldenAgainRecord = { id, ...out };
    emitEvent(dir, "golden-again-end", { ...record });
    return record;
  } finally {
    releaseLock(lock, rec.token);
  }
}

/**
 * The last recording that replaced another, or the first one: when it ended and how long it took, from its start and
 * its end on the log. Null: none on record (a recording cut before these events, or installed by the CLI).
 */
export function lastRecording(events: Ev[]): { endedAt: string; ms: number } | null {
  let start: string | null = null;
  let last: { endedAt: string; ms: number } | null = null;
  for (const e of events) {
    if (e.type === "golden-start" || e.type === "golden-again-start") start = e.ts;
    else if ((e.type === "golden-end" || e.type === "golden-again-end") && start) {
      const ms = Date.parse(e.ts) - Date.parse(start);
      if (e.status === "recorded" && Number.isFinite(ms)) last = { endedAt: e.ts, ms };
      start = null;
    }
  }
  return last;
}

/**
 * When the recording in use replaced another one (`golden-replaced` with a `from`), in epoch ms; null = it is the
 * first, or none. A page's reading taken before it was measured against the old one.
 */
export function replacedAtMs(events: Ev[]): number | null {
  const e = events.filter((x) => x.type === "golden-replaced").at(-1);
  const at = e?.from ? Date.parse(e.ts) : Number.NaN;
  return Number.isFinite(at) ? at : null;
}

/** The last asks, newest first, for the screen. `running`: the one the hub records now; `run`: a run loop goes. */
export function goldenAgainView(
  dir: string,
  running: string | undefined,
  run: boolean,
  limit = 5,
): { asks: Json[]; recordedAt: string | null; last: { endedAt: string; ms: number } | null } {
  const events = readEvents(dir);
  const ends = new Map(events.filter((e) => e.type === "golden-again-end").map((e) => [e.id, e]));
  const opened = openedFor(events);
  const asks = events
    .filter((e) => e.type === "golden-again-ask")
    .slice(-limit)
    .reverse()
    .map(({ type: _t, ...ask }) => {
      const e = ends.get(ask.id);
      if (!e)
        return { ...ask, state: ask.id === running ? "running" : run ? "waiting" : "pending" };
      return {
        ...ask,
        ...{
          state: "ended",
          outcome: e.status === "recorded" ? "recorded" : "kept",
          endedAt: e.ts,
        },
        reason: e.reason,
        ...(e.status === "recorded"
          ? { recordedAt: e.recordedAt, pages: e.pages, roundOpened: opened.has(ask.id) }
          : {}),
      };
    });
  const state = readJson<Json>(join(dir, "migration.json"));
  return {
    asks,
    recordedAt: typeof state?.golden?.recordedAt === "string" ? state.golden.recordedAt : null,
    last: lastRecording(events),
  };
}
