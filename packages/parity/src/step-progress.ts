/**
 * What a running step of the hub's setup does now ("page 3 of 24"), for the first screen of a migration. A snapshot,
 * overwritten in place, and not an event: a capture of hundreds of pages must not fill `events.jsonl`.
 *
 * The step runs in the hub (`inStep`) or in a `parity` command the hub started, which finds the file in
 * `PARITY_STEP_PROGRESS`. Outside both, `stepProgress` does nothing, so a command calls it without asking who ran it.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { alive } from "./hub/dir-lock.ts";

export const PROGRESS_ENV = "PARITY_STEP_PROGRESS";

/** The cockpit has the words for each (`STEP` in its strings.ts). */
const DOING = [
  "theme",
  "sitemap",
  "page",
  "ab-test",
  "flow",
  "capture",
  "checks",
  "varies",
  "command",
] as const;
export interface StepProgress {
  what: (typeof DOING)[number];
  /** A page, a file, a command. Text of a third-party site: it is cleaned and cut here, and drawn as plain text. */
  label?: string;
  /** Both, or neither: a count with no known total is not said. */
  done?: number;
  total?: number;
}

/** What a reader gets besides: when it was written, and, for a count, when it began (`since`) and at what `from`. */
export type StepProgressRead = StepProgress & { at: string; since?: string; from?: number };

const LABEL_MAX = 160;
/** Control and bidirectional marks too: a page's path must not reorder the line it is drawn in. */
const clean = (s: string) =>
  s
    .replace(/[\p{C}\s]+/gu, " ")
    .trim()
    .slice(0, LABEL_MAX);

const folder = (dir: string) => join(resolve(dir), "step-progress");
export const progressFile = (dir: string, step: string) => join(folder(dir), `${step}.json`);

export function progressTo(file: string, everyMs = 1000) {
  let last = Number.NEGATIVE_INFINITY;
  let timer: NodeJS.Timeout | undefined;
  let next: StepProgress | undefined;
  // Where this count began (`since`, with `from` done then): the pace of "n of m" is read from it, not from the step's
  // start. A recording walks its flows for minutes before it counts a page, and starts a new count per pass.
  let count: { what: string; total: number; since: string; from: number } | undefined;
  const write = () => {
    timer = undefined;
    last = performance.now();
    if (!next) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      const label = next.label && clean(next.label);
      const at = new Date().toISOString();
      const { done, total } = next;
      if (done === undefined || total === undefined) count = undefined;
      else if (!count || count.what !== next.what || count.total !== total || done < count.from)
        count = { what: next.what, total, since: at, from: done };
      writeFileSync(
        `${file}.tmp`,
        JSON.stringify({
          ...next,
          label,
          pid: process.pid,
          at,
          ...(count ? { since: count.since, from: count.from } : {}),
        }),
      );
      renameSync(`${file}.tmp`, file);
    } catch {
      /* a screen's detail: never the command's failure */
    }
  };
  return {
    file,
    /** The last one said within a second is still written when it ends: it may be the one that takes minutes. */
    say(p: StepProgress) {
      const turned = next !== undefined && next.what !== p.what;
      next = p;
      // Another kind of work is written at once: the checks of a large store hold the thread for minutes from their
      // first line, so a write left to the timer came after them, and the screen stood at the last photo.
      if (turned) {
        clearTimeout(timer);
        return write();
      }
      if (timer) return;
      const wait = last + everyMs - performance.now();
      if (wait <= 0) write();
      else timer = setTimeout(write, wait).unref();
    },
    clear() {
      clearTimeout(timer);
      timer = undefined;
      try {
        for (const f of [file, `${file}.tmp`]) rmSync(f, { force: true });
      } catch {
        /* `liveProgress` drops it by its process or its time */
      }
    },
  };
}
type Writer = ReturnType<typeof progressTo>;

const current = new AsyncLocalStorage<Writer>();
let ofCommand: Writer | undefined;

/** Runs a step of the hub with its progress file, gone before it starts and when it ends. */
export async function inStep<T>(dir: string, step: string, f: () => Promise<T>): Promise<T> {
  const w = progressTo(progressFile(dir, step));
  w.clear();
  try {
    return await current.run(w, f);
  } finally {
    w.clear();
  }
}

/** The file of the step this code runs in, for a command it starts. */
export const stepFile = (): string | undefined => current.getStore()?.file;

export function stepProgress(p: StepProgress): void {
  const file = process.env[PROGRESS_ENV];
  if (!ofCommand && file) ofCommand = progressTo(file);
  (current.getStore() ?? ofCommand)?.say(p);
}

/**
 * Each step's progress, by step, from a process that still lives. Its pid alone is checked (this is polled, and a
 * start time costs a `ps`): a pid used again is caught by `at`, older than the step's start (the cockpit's `stepLine`).
 */
export function liveProgress(dir: string): Record<string, StepProgressRead> {
  const out: Record<string, StepProgressRead> = {};
  let files: string[];
  try {
    files = readdirSync(folder(dir)).filter((f) => f.endsWith(".json"));
  } catch {
    return out;
  }
  for (const f of files)
    try {
      const r = JSON.parse(readFileSync(join(folder(dir), f), "utf8"));
      if (!DOING.includes(r.what) || typeof r.at !== "string") continue;
      if (!Number.isInteger(r.pid) || r.pid <= 0 || !alive(r.pid)) continue;
      const counted =
        Number.isInteger(r.done) && Number.isInteger(r.total) && r.done >= 0 && r.done <= r.total;
      out[f.slice(0, -5)] = {
        what: r.what,
        at: r.at,
        ...(typeof r.label === "string" && r.label ? { label: clean(r.label) } : {}),
        ...(counted && r.total > 0 ? { done: r.done, total: r.total } : {}),
        ...(counted &&
        r.total > 0 &&
        typeof r.since === "string" &&
        Number.isInteger(r.from) &&
        r.from <= r.done
          ? { since: r.since, from: r.from }
          : {}),
      };
    } catch {
      /* removed between the listing and the read, or not ours */
    }
  return out;
}
