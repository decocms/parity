/**
 * The source's changes brought in on demand, mid-run (#907): what `/parity:reconcile` did in the plugin. An admin
 * asks in the hub; the answer is cards that the next round's page loops port, as any other card.
 *
 * - One reading, the go-live's (`readDrift`): the same mapping of a changed file to the plan component built from
 *   it, the same question for the files no component is built from, and the same rule for `source.reconciledTo`
 *   (moved only when every changed file is accounted for; `source.snapshot` is never written). Each starts where the
 *   other left off, so the reading before go-live files none of these commits again.
 * - The ask is an event (`drift-ask`), so it outlives the hub. It is consumed once: by the run loop at a round
 *   boundary while a run goes (the run is the one writer of cards and state then), or by the hub at once when none
 *   does. Either consumer reads under `drift-now.lock` and looks for the ask's end again under it, so the two never
 *   read one ask twice.
 * - A try that was killed after filing leaves its findings in its own folder: the next try puts those open cards back
 *   on its record, or the round for them would never open (the re-read finds them filed, and files nothing).
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { emitEvent } from "../events.ts";
import { loadPlan } from "../migrate/plan.ts";
import { readQuestions } from "../questions.ts";
import { readEvents, readJson } from "./data.ts";
import { claimLock, newRec, releaseLock } from "./dir-lock.ts";
import {
  type GoLiveSourcesDeps,
  type SourceReading,
  fileFindings,
  readDrift,
} from "./go-live-sources.ts";
import type { Json } from "./page-loop-record.ts";
import { candidateOf } from "./page-loop-steps.ts";

type Ev = ReturnType<typeof readEvents>[number];

export interface DriftNowRecord {
  id: string;
  round: number;
  reading: SourceReading;
}

const folderOf = (id: string) => `drift-now-${id}`;

/** A live-only source has no commits: nothing to compare, so the hub does not offer the ask. */
export const liveOnly = (state: Json | null) => state?.source?.kind === "live-only";

/**
 * The asks on record, for the run router. `asked`: the oldest with no end (`tries`: its starts, each a try that was
 * killed). `filed`: every reading that filed cards for which no round was opened yet (`round-start`'s `drift`).
 */
export function driftNowOf(events: Ev[]): {
  asked: string | null;
  tries: number;
  filed: { ids: string[]; cards: string[]; pages: string[] } | null;
} {
  const ended = new Set(events.filter((e) => e.type === "drift-now-end").map((e) => e.id));
  const asked = events.find((e) => e.type === "drift-ask" && !ended.has(e.id))?.id ?? null;
  const opened = openedFor(events);
  const left = (
    events.filter((e) => e.type === "drift-now-end") as Array<Ev & DriftNowRecord>
  ).filter((e) => e.reading?.cardPages?.length && !opened.has(e.id));
  const all = (f: (r: SourceReading) => string[]) => [
    ...new Set(left.flatMap((e) => f(e.reading))),
  ];
  return {
    asked: typeof asked === "string" ? asked : null,
    tries: events.filter((e) => e.type === "drift-now-start" && e.id === asked).length,
    filed: left.length
      ? {
          ids: left.map((e) => e.id),
          cards: all((r) => r.cards),
          pages: all((r) => r.cardPages).sort(),
        }
      : null,
  };
}

/** The asks a round was opened for. */
const openedFor = (events: Ev[]) =>
  new Set(
    events.flatMap((e) => (e.type === "round-start" && Array.isArray(e.drift) ? e.drift : [])),
  );

/** Records an ask, or gives back the one already waiting: one ask at a time, so a second click files nothing more. */
export function askDrift(
  dir: string,
  by: string,
  now = Date.now(),
): { id: string; fresh: boolean } {
  const waiting = driftNowOf(readEvents(dir)).asked;
  if (waiting) return { id: waiting, fresh: false };
  const id = `d-${now.toString(36)}`;
  emitEvent(dir, "drift-ask", { id, by });
  return { id, fresh: true };
}

/**
 * Reads the waiting ask (or `id`) and records its end. Null: there is none to read. Throws nothing: what fails is an
 * `inconclusive` reading with why. Stopped midway it writes no end, so the ask is read again, never lost.
 */
export async function runDriftNow(
  o: { dir: string; id?: string; signal?: AbortSignal },
  deps: GoLiveSourcesDeps,
): Promise<DriftNowRecord | null> {
  const dir = resolve(o.dir);
  const signal = o.signal ?? new AbortController().signal;
  const lock = join(dir, "drift-now.lock");
  const rec = newRec();
  // The other consumer holds it for one reading at most: waited for, so a run's step never ends without a record.
  while (!claimLock(lock, Number.POSITIVE_INFINITY, rec)) {
    if (signal.aborted) return null;
    await delay(500);
  }
  try {
    const events = readEvents(dir);
    const id = o.id ?? driftNowOf(events).asked;
    if (!id) return null;
    const end = events.find((e) => e.type === "drift-now-end" && e.id === id);
    if (end) return end as unknown as DriftNowRecord;
    const state = readJson<Json>(join(dir, "migration.json")) ?? {};
    const round = Number(state.round) || 0;
    const plan = loadPlan(dir);
    const cand = candidateOf(state);
    const findings = join(dir, "qa", folderOf(id), "findings.json");
    // Read before this try writes the same file: what a killed try filed.
    const before = existsSync(findings)
      ? ((readJson<Json>(findings)?.issues ?? []) as Array<{ id: string; page?: string }>)
      : [];
    emitEvent(dir, "drift-now-start", { id });
    let reading: SourceReading;
    const no = (reason: string): SourceReading => ({
      ...{ source: "drift", status: "inconclusive", reason },
      ...{ cards: [], cardPages: [], unfiled: [] },
    });
    try {
      reading = !plan
        ? no("there is no migration-plan.json")
        : !cand
          ? no("no candidate URL is recorded, and a card is filed against it")
          : await readDrift(
              { dir, state, plan, events, questions: readQuestions(dir), signal, as: "run" },
              deps,
              (issues) =>
                fileFindings(
                  { dir, round, source: "drift", folder: folderOf(id), issues, cand, state },
                  deps,
                  signal,
                ),
            );
    } catch (e) {
      reading = no((e as Error).message);
    }
    if (signal.aborted) return null;
    const queue: Json[] = readJson<Json>(join(dir, "migration.json"))?.queue ?? [];
    for (const i of before) {
      const card = queue.find(
        (c) => (c?.id === i.id || String(c?.id).startsWith(`${i.id}@r`)) && c.status !== "done",
      );
      if (!card || reading.cards.includes(card.id)) continue;
      reading.cards.push(card.id);
      if (i.page && !reading.cardPages.includes(i.page)) reading.cardPages.push(i.page);
    }
    const out: DriftNowRecord = { id, round, reading };
    emitEvent(dir, "drift-now-end", { ...out });
    return out;
  } finally {
    releaseLock(lock, rec.token);
  }
}

/** The last asks, newest first, for the screen. `running`: the one the hub reads now; `run`: a run loop goes. */
export function driftView(
  dir: string,
  running: string | undefined,
  run: boolean,
  limit = 5,
): Json[] {
  const events = readEvents(dir);
  const ends = new Map(events.filter((e) => e.type === "drift-now-end").map((e) => [e.id, e]));
  const opened = openedFor(events);
  return events
    .filter((e) => e.type === "drift-ask")
    .slice(-limit)
    .reverse()
    .map(({ type: _t, ...ask }) => {
      const e = ends.get(ask.id);
      if (!e) {
        const state = ask.id === running ? "running" : run ? "waiting" : "pending";
        return { ...ask, state };
      }
      const r = e.reading as SourceReading;
      const outcome =
        r.status === "excluded"
          ? "live-only"
          : r.status === "inconclusive"
            ? "inconclusive"
            : r.cards.length
              ? "cards"
              : r.question
                ? "question"
                : r.status === "clean"
                  ? "clean"
                  : "inconclusive";
      return {
        ...ask,
        ...{ state: "ended", outcome, endedAt: e.ts },
        // Changes found, and neither a card nor a question came of them: said, never "nothing changed".
        reason: r.reason ?? `${r.found ?? 0} change(s) found, and no new card or question`,
        ...{ cards: r.cards.length, pages: r.cardPages, question: r.question },
        ...(outcome === "cards" ? { roundOpened: opened.has(ask.id) } : {}),
      };
    });
}
