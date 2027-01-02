import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { loadCoverage } from "../migrate/coverage.ts";
import { isExpired, loadPlan } from "../migrate/plan.ts";
import { scoreOfRecord } from "../migrate/score.ts";
import { measureComponents, planRows } from "../migrate/progress.ts";
import { siteIndexSummary } from "../migrate/site-index.ts";
import { eventWindow } from "./event-window.ts";
import { foldLoop } from "./loop.ts";
import { deriveLane, parseQueue, prNumbers } from "./queue.ts";
import { queueOf } from "./queue-overlay.ts";
import { mergedSeen, peekPr, prCtx } from "./pr-state.ts";
import { type MigrationEvent, emitEvent } from "../events.ts";
import { openHalts } from "../halts.ts";
import { belongsTo, unpublishedRead } from "./unpublished.ts";
import {
  ApprovalCall,
  type Question,
  answerQuestion as answerQuestionLine,
  isApproval,
  isYes,
  readQuestions,
} from "../questions.ts";
import { type ApprovalSeal, approvalContent } from "./approval-seal.ts";
import { discoverRuns, loadRunDir } from "../storage/fs.ts";
import { writeStateAtomic } from "../migrate/state-file.ts";
import { type TaskContext, appendBudgetRequest } from "../task/inbox.ts";
import { withWriteLock } from "./dir-lock.ts";
import { type Run, pairRuns, parseEventLines, parseEvents } from "../timeline/compute.ts";

/**
 * What the hub shows, read straight from `.parity/`.
 *
 * Nothing here is derived from anything but the files the loop already writes
 * (`migration.json`, `events.jsonl`, `rounds/`, `hunt/`, `qa/`,
 * `questions.jsonl`, `inbox.jsonl`). The hub never guesses a state the log does
 * not carry: a task nobody has acknowledged is `sent`, not `queued`.
 *
 * Writes are exactly two appends — the owner's inbox and an answer to a parked
 * question — in the formats the hook and `/parity:decide` already read.
 */


/**
 * Event types that say the run stopped on its own. After one of these the next
 * thing the loop does is a restart, so it is the last meaningful event that
 * decides — see `runState`.
 */
const STOP_TYPES = new Set(["loop-stop", "run-parked", "paused", "stale-background", "stalled"]);

/** Bookkeeping that follows a stop without meaning the run came back. */
const TAIL_TYPES = new Set(["agent-stop", "agent-backgrounded", "span-stop", "span"]);

/** Hidden from the live feed by default: hundreds a round, none of them a decision. */
export const NOISE_TYPES = new Set([
  "work",
  "measure",
  "build",
  "test",
  "check",
  "run",
  "parity",
  "setup",
  "agent-backgrounded",
  // `parity watch` writes one a minute for as long as the session lives: over a day it buries
  // every decision under the feed's and the Sessions view's caps.
  "heartbeat",
  // A worker's timing lines (#1072): several per task, read by `parity time --steps` and `parity cost`.
  "span",
  "span-start",
  "span-stop",
]);

const readText = (p: string): string | null => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};

export function readJson<T = Record<string, unknown>>(p: string): T | null {
  const t = readText(p);
  if (t === null) return null;
  try {
    return JSON.parse(t) as T;
  } catch {
    return null;
  }
}

/** Valid JSONL lines only; a torn last line (a writer mid-append) is dropped, not fatal. */
export function readJsonl<T = Record<string, unknown>>(p: string): T[] {
  const out: T[] = [];
  for (const line of (readText(p) ?? "").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      /* torn line */
    }
  }
  return out;
}

export function readEvents(dir: string): MigrationEvent[] {
  try {
    return cachedEvents(dir);
  } catch {
    return [];
  }
}

/**
 * The log's text; throws when it exists and cannot be read: "no agent ever ran" or "nothing new" would be a
 * lie. A log nobody has written yet is not that; it is empty.
 */
function logText(dir: string): string {
  try {
    // ponytail: reads the whole log per call, as every overview poll does; seek to a remembered offset if logs reach tens of MB.
    return readFileSync(join(dir, "events.jsonl"), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" || !dirExists(dir)) throw e;
    return "";
  }
}

/** `readEvents` for a screen that says "nothing ran" of an empty log: it must not say so of an unreadable one. */
export const readEventsOrThrow = (dir: string): MigrationEvent[] => {
  try {
    return cachedEvents(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" || !dirExists(dir)) throw e;
    return [];
  }
};

/**
 * What a read of `events.jsonl` already parsed, per file. The hub and the loops read the whole log on
 * every request and every decision, a dozen times each; at 20k events (5 MB) the JSON parse alone was
 * ~40 ms a read, and most of a decision's time (#872). The log is append-only, so a read parses only
 * the bytes written since the last one.
 *
 * `end` is the byte after the last newline: a line still being written (a writer mid-append, or a
 * file whose last line has no newline) is parsed on every read and never cached, so it is counted
 * once it is whole and, until then, counts exactly as a whole read would count it.
 *
 * Appending never changes what is before `end`, so a file that is not just longer is read again from
 * the start: another inode (rotated, renamed over), shorter than `end` (truncated), or its first or
 * last cached bytes differ (rewritten in place, as `writeFileSync` does). Same size with a new mtime
 * is read again too: append-only logs do not do that, a rewrite does. What it cannot see is a rewrite
 * that keeps the size and the first and last 4 KB and changes only the middle: nothing writes that.
 */
interface LogCache {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  end: number;
  head: Buffer;
  tail: Buffer;
  lines: number;
  /** The whole lines, sorted the way `parseEvents` sorts them. */
  sorted: MigrationEvent[];
  /** The unterminated line, when it parses, for `size`. */
  open: MigrationEvent[];
}
const LOG_CACHE = new Map<string, LogCache>();
/** The hub serves many migrations; the loops read one. The oldest read goes first. */
const LOG_CACHE_MAX = 16;
const WINDOW = 4096;
const evMs = (e: MigrationEvent) => Date.parse(e.ts);

function readAt(fd: number, from: number, to: number): Buffer {
  const buf = Buffer.alloc(Math.max(0, to - from));
  let got = 0;
  while (got < buf.length) {
    const n = readSync(fd, buf, got, buf.length - got, from + got);
    if (n === 0) break;
    got += n;
  }
  return got === buf.length ? buf : buf.subarray(0, got);
}

/** Throws what the read threw (ENOENT included); the callers decide what an absent log means. */
function cachedEvents(dir: string): MigrationEvent[] {
  const path = resolve(dir, "events.jsonl");
  const fd = openSync(path, "r");
  try {
    const st = fstatSync(fd);
    let c = LOG_CACHE.get(path);
    const same = c && c.dev === st.dev && c.ino === st.ino;
    // The tail is compared on a hit too: a rewrite to the same size inside one mtime tick (a coarse
    // filesystem clock, two writes in one millisecond) keeps size and mtime and changes the bytes.
    if (c && same && c.size === st.size && c.mtimeMs === st.mtimeMs && readAt(fd, c.end - c.tail.length, c.end).equals(c.tail)) {
      // Most recently used goes last, so eviction takes the oldest.
      LOG_CACHE.delete(path);
      LOG_CACHE.set(path, c);
      return c.open.length ? [...c.sorted, ...c.open].sort((a, b) => evMs(a) - evMs(b)) : c.sorted.slice();
    }
    const appended =
      c !== undefined &&
      same &&
      st.size > c.size &&
      readAt(fd, 0, c.head.length).equals(c.head) &&
      readAt(fd, c.end - c.tail.length, c.end).equals(c.tail);
    if (!appended) c = undefined;
    const from = c?.end ?? 0;
    const chunk = readAt(fd, from, st.size);
    // A byte offset just past a newline never splits a UTF-8 character.
    const cut = chunk.lastIndexOf(0x0a) + 1;
    const whole = parseEventLines(chunk.subarray(0, cut).toString("utf8"), c?.lines ?? 0);
    const end = from + cut;
    let sorted = c?.sorted ?? [];
    if (whole.events.length) {
      const last = sorted.at(-1);
      const inOrder = whole.events.every((e, i, a) => evMs(e) >= evMs(i ? (a[i - 1] as MigrationEvent) : (last ?? e)));
      // Stable: sorting the sorted prefix plus the new lines in file order is the order a whole read sorts to.
      sorted = inOrder ? sorted.concat(whole.events) : sorted.concat(whole.events).sort((a, b) => evMs(a) - evMs(b));
    }
    const lines = (c?.lines ?? 0) + whole.lines;
    const open = parseEventLines(chunk.subarray(cut).toString("utf8"), lines).events;
    const head = c && c.head.length >= WINDOW ? c.head : readAt(fd, 0, Math.min(WINDOW, end));
    const next: LogCache = {
      ...{ dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, end, lines, sorted, open, head },
      tail: readAt(fd, Math.max(0, end - WINDOW), end),
    };
    LOG_CACHE.delete(path);
    LOG_CACHE.set(path, next);
    if (LOG_CACHE.size > LOG_CACHE_MAX) LOG_CACHE.delete(LOG_CACHE.keys().next().value as string);
    return open.length ? [...sorted, ...open].sort((a, b) => evMs(a) - evMs(b)) : sorted.slice();
  } finally {
    closeSync(fd);
  }
}

/** How many of the newest events, bookkeeping included, a client starts from: the live board folds its state from them. */
const BACKFILL = 3000;

export interface NewSince {
  items: MigrationEvent[];
  /** The cursor to send as `since` next time: the last line read, whether or not it was an event. */
  next: number;
  /** Fingerprint of line `next`; send it back with the cursor. Null = no line read yet. */
  mark: string | null;
  /** The cursor is not in this log any more (truncated, rotated): `items` start over and replace what the caller holds. */
  reset: boolean;
  /** Lines are left after `next`: ask again at once. */
  more: boolean;
  /** Lines read for this answer that are not events (torn, corrupt). They keep their number. */
  skipped: number;
}

/**
 * What is new in `events.jsonl` after the cursor, for a client that cannot hold the SSE stream open.
 * The cursor is the stream's: `seq`, the line number (`parseEvents`, server/event-stream.ts).
 *
 * With no `since` it is the backfill (what `GET /api/events` answers) plus the cursor to go on from,
 * out of ONE read: two reads would lose what lands between them.
 *
 * A line number alone cannot tell that a log was replaced and grew past it again: the caller would skip
 * the new log's first lines in silence. `mark`, the fingerprint of the line at the cursor, does.
 *
 * Throws when the log exists and cannot be read (`logText`).
 */
export function newSince(dir: string, opts: { since?: number; mark?: string; limit?: number } = {}): NewSince {
  const text = logText(dir);
  // What follows the last newline is a line still being written: it has no number until it is whole.
  const lines = text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter((l) => l.trim());
  const markOf = (n: number) =>
    n > 0 ? createHash("sha256").update(lines[n - 1] as string).digest("hex").slice(0, 16) : null;
  if (opts.since === undefined) {
    const { events, skipped } = parseEvents(lines.join("\n"));
    return { items: eventWindow(events, BACKFILL), next: lines.length, mark: markOf(lines.length), reset: false, more: false, skipped };
  }
  const reset = opts.since > lines.length || (opts.since > 0 && opts.mark !== undefined && opts.mark !== markOf(opts.since));
  const from = reset ? 0 : opts.since;
  const next = Math.min(lines.length, from + Math.min(Math.max(opts.limit ?? 500, 1), 1000));
  const { events, skipped } = parseEvents(lines.slice(from, next).join("\n"));
  return {
    // File order, like the stream: parseEvents sorts by time, and a page must not end on a line that is not its last.
    items: events.map((e) => ({ ...e, seq: from + (e.seq as number) })).sort((a, b) => a.seq - b.seq),
    next,
    mark: markOf(next),
    reset,
    more: next < lines.length,
    skipped,
  };
}

export function eventsTail(dir: string, opts: { limit?: number; all?: boolean } = {}) {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const all = readEvents(dir);
  const shown = opts.all ? all : all.filter((e) => !NOISE_TYPES.has(e.type));
  return { total: all.length, hidden: all.length - shown.length, events: shown.slice(-limit) };
}

export interface RunState {
  /**
   * `running`: real activity lately. `waiting`: the orchestrator ended its turn on purpose until a
   * background agent reports — neutral, not an alert. `paused`: a usage limit, resumes by itself.
   * `stopped`: needs a person (or a restart). `no-events`: the log is empty.
   */
  status: "running" | "waiting" | "paused" | "stopped" | "no-events";
  lastEventAt: string | null;
  ageMin: number | null;
  /** Plain words for why the run is not simply running; never a raw timestamp. Null while running. */
  reason: string | null;
  /** For `waiting`: the agent the turn is waiting on. */
  waitingFor?: { agent: string; task: string; ageMin: number };
  /** Halts still open (`halt-start` with no `halt-end`), in plain words. Absent when none. */
  halts?: { reason: string; sinceMin: number; sentence: string; resetAt?: string }[];
}

const HALT_SENTENCES: Record<string, string> = {
  "usage-limit": "stopped on the account's usage limit",
  auth: "the session is logged out",
  "machine-down": "the machine was down",
  "waiting-owner": "waiting for the owner",
  ci: "waiting for CI",
  crash: "no session is running",
  stuck: "stuck: an agent never finishes and nothing moves",
  unknown: "stopped for a reason nobody recorded",
};

/** Quiet this long with no stop marker still reads as running (an agent can think a while). */
const ACTIVE_MINUTES = 20;

const STOP_REASONS: Record<string, string> = {
  "background-work": "waiting for a background agent",
  stalled: "no progress in several turns",
  "no-progress": "no progress in several turns",
  "fix-round-budget": "round budget spent",
  "token-budget": "token budget spent — only the owner raises it",
  "parked-only": "only parked questions are left — it needs you",
  "not-autonomous": "the run contract was never confirmed",
  "foreign-reentry": "stopped by a session it did not start",
  "resume-gave-up": "gave up waiting for the usage limit to clear",
  "stale-background": "a background agent went silent",
};

/** One plain sentence for a stop-like event (`loop-stop {reason}`, `stalled`, `run-parked {reason}` …). */
function stopSentence(e: MigrationEvent): string {
  const raw = typeof e.reason === "string" ? e.reason : "";
  if (e.type === "loop-stop") return STOP_REASONS[raw] ?? (raw ? `stopped: ${raw}` : "the loop stopped");
  if (e.type === "run-parked") return `parked${raw ? `: ${raw}` : ""} — it needs you`;
  if (e.type === "resume-gave-up") return `${STOP_REASONS["resume-gave-up"]}${raw ? ` (${raw})` : ""}`;
  return STOP_REASONS[e.type] ?? (raw || e.type);
}

/**
 * Where the run really is, read from the log the way the orchestrator writes it. A `loop-stop`
 * with `background-work` is the orchestrator ending its turn to WAIT for an agent, so a log that
 * continues past it (work, agent-stop…) is a run that is fine; only a stop that is still the last
 * relevant thing, with nothing alive behind it, is an alert.
 */
export function runState(events: MigrationEvent[], now = Date.now()): RunState {
  const state = runStateBase(events, now);
  const halts = openHalts(events).map((h) => ({
    reason: h.reason,
    sinceMin: Math.max(0, Math.round((now - h.startMs) / 60000)),
    sentence: `${HALT_SENTENCES[h.reason] ?? h.reason}${h.resetAt ? ` until ${h.resetAt}` : ""}`,
    ...(h.resetAt ? { resetAt: h.resetAt } : {}),
  }));
  return halts.length ? { ...state, halts } : state;
}

function runStateBase(events: MigrationEvent[], now: number): RunState {
  const last = events[events.length - 1];
  if (!last)
    return {
      status: "no-events",
      lastEventAt: null,
      ageMin: null,
      reason: "events.jsonl is empty or missing",
    };
  const at = (e: MigrationEvent) => Date.parse(e.ts);
  const min = (ms: number) => Math.max(0, Math.round(ms / 60000));
  const base = { lastEventAt: last.ts, ageMin: min(now - at(last)) };

  const lastIdx = (f: (e: MigrationEvent) => boolean) => {
    for (let i = events.length - 1; i >= 0; i--) if (f(events[i] as MigrationEvent)) return i;
    return -1;
  };
  const isStop = (e: MigrationEvent) => STOP_TYPES.has(e.type) || e.type === "resume-gave-up";
  const isWait = (e: MigrationEvent) => e.type === "loop-stop" && e.reason === "background-work";
  const stopIdx = lastIdx((e) => isStop(e) && e.type !== "paused");

  // PAUSED: a `paused` nothing has answered (`resumed`) or worked past.
  const pausedIdx = lastIdx((e) => e.type === "paused");
  if (pausedIdx >= 0 && pausedIdx > lastIdx((e) => e.type === "resumed")) {
    const after = events.slice(pausedIdx + 1);
    if (!after.some((e) => !TAIL_TYPES.has(e.type) && !isStop(e))) {
      const p = events[pausedIdx] as MigrationEvent;
      const until = [p.resetAt, p.resetsAt, p.until, p.reset].find((v) => typeof v === "string") as string | undefined;
      return {
        status: "paused",
        ...base,
        reason: `paused on the account's usage limit${until ? ` until ${until}` : "; it resumes by itself when the limit clears"}`,
      };
    }
  }

  // Activity = anything that is not a stop marker. After a hard stop the agent bookkeeping that
  // trails it is not the run coming back; after a background-work wait it IS (the agent reporting).
  const stop = stopIdx >= 0 ? (events[stopIdx] as MigrationEvent) : null;
  const waiting = stop ? isWait(stop) : false;
  const isActivity = (e: MigrationEvent) =>
    !isStop(e) && e.type !== "paused" && (waiting || !TAIL_TYPES.has(e.type));
  const actIdx = lastIdx(isActivity);
  const act = actIdx >= 0 ? (events[actIdx] as MigrationEvent) : null;

  if (stop && stopIdx > actIdx) {
    if (waiting) {
      const open = runningAgents(events, now).running;
      const on = open[open.length - 1];
      if (on) {
        return {
          status: "waiting",
          ...base,
          reason: `waiting for ${on.agent}${on.task ? ` (${on.task.slice(0, 80)})` : ""} · ${on.ageMin} min`,
          waitingFor: { agent: on.agent, task: on.task, ageMin: on.ageMin },
        };
      }
      // Waiting on nobody: the wake-up never comes. Give it the grace window, then call it.
      if (act && now - at(act) <= ACTIVE_MINUTES * 60000) return { status: "running", ...base, reason: null };
      return { status: "stopped", ...base, reason: "waited for a background agent that is no longer running" };
    }
    return { status: "stopped", ...base, reason: stopSentence(stop) };
  }

  if (act && now - at(act) <= ACTIVE_MINUTES * 60000) return { status: "running", ...base, reason: null };
  if (now - at(last) > ACTIVE_MINUTES * 2 * 60000) {
    return { status: "stopped", ...base, reason: `no activity for ${base.ageMin} min` };
  }
  return { status: "running", ...base, reason: null };
}

/**
 * An unmatched `agent-start` with no stop is only a running agent if its session is the one that is
 * live NOW and it is younger than this. Anything else is a ghost: its session died (a usage limit,
 * a crash) and the stop was never written. Same numbers and rule as the Stop hook
 * (`hooks/lib/loop.mjs`: `AGENT_STALE_MS`, `liveAgent`), restated here because the published CLI
 * cannot import the plugin's hooks; the two must agree or the hub says "running" about agents the
 * loop already ignores.
 */
export const AGENT_STALE_MS = 3 * 60 * 60 * 1000;

/** Written on a joined computer and taken back (`joined-workers.ts` stamps each line with who ran it). */
const awayFrom = (e: MigrationEvent) => e.workerKind === "joined";

/** The rule above as a predicate over unmatched runs; the Sessions view applies the same one. */
export function liveRule(events: MigrationEvent[], now = Date.now()) {
  // The live session is whoever wrote the newest event that names one. Not an agent lent to a joined computer
  // (`awayFrom`): it has a session of its own there, runs beside the hub's, and never replaces it.
  const named = events.filter((e) => typeof e.session === "string" && e.session);
  const current = named.filter((e) => !awayFrom(e)).at(-1)?.session as string | undefined;
  const lent = new Set(named.flatMap((e) => (awayFrom(e) ? [e.session as string] : [])));
  return (r: Run) =>
    r.stopMs === undefined &&
    (!current || !r.session || r.session === current || lent.has(r.session)) &&
    now - r.startMs <= AGENT_STALE_MS;
}

/** Why an agent whose session died is not running: the halt the log recorded, and when it ended. */
export interface LostCause {
  reason: string;
  since: string;
  detail?: string;
  /** Still open: when the limit lifts, if the message said. */
  resetAt?: string;
  /** The halt closed: the loop is moving again. */
  resumedAt?: string;
}

/**
 * The earliest `halt-start` the log put after the agent's start and before its session was replaced
 * (by position, the rule `halts.ts` uses: same-millisecond events keep their order), and within
 * `AGENT_STALE_MS`. A halt written after another session had already taken over, or weeks later,
 * explains nothing about this agent. No halt: undefined, and the screen keeps saying "perdido"
 * because nothing recorded why.
 */
export function lostCause(events: MigrationEvent[], r: { id?: string; startMs: number; session?: string }): LostCause | undefined {
  const start = events.findIndex((e) => (r.id ? e.type === "agent-start" && e.id === r.id : Date.parse(e.ts) >= r.startMs));
  if (start < 0) return undefined;
  const replaced = r.session ? events.findIndex((e, i) => i > start && !awayFrom(e) && typeof e.session === "string" && e.session !== "" && e.session !== r.session) : -1;
  const end = replaced < 0 ? events.length : replaced;
  let found: { haltId: string; cause: LostCause; at: number } | undefined;
  for (let i = start + 1; i < end; i++) {
    const e = events[i] as MigrationEvent;
    if (e.type !== "halt-start" || typeof e.haltId !== "string") continue;
    const at = Date.parse(String(e.since ?? e.ts));
    if (at > r.startMs + AGENT_STALE_MS) continue;
    found = {
      haltId: e.haltId,
      at,
      cause: {
        reason: String(e.reason),
        since: new Date(at).toISOString(),
        ...(typeof e.detail === "string" ? { detail: e.detail } : {}),
        ...(typeof e.resetAt === "string" ? { resetAt: e.resetAt } : {}),
      },
    };
    break;
  }
  if (!found) return undefined;
  const h = found.haltId;
  const closed = events.find((e, i) => i > start && e.type === "halt-end" && e.haltId === h);
  return closed ? { ...found.cause, resumedAt: closed.ts } : found.cause;
}

/**
 * The log as the screens read it: an agent on a joined computer writes its own events there, and they come back with its
 * result, so until then the hub only knows it handed the task over (`worker-task-start`). That line stands in for the
 * `agent-start`, and the task's end for a stop nobody wrote (that computer was lost). Readers that decide what runs next
 * count their own records, never this.
 */
export function withJoined(events: MigrationEvent[]): MigrationEvent[] {
  const handed = events.filter((e) => e.type === "worker-task-start" && typeof e.agent === "string");
  if (!handed.length) return events;
  const known = new Set(events.flatMap((e) => (e.type === "agent-start" ? [e.id] : [])));
  // A task handed over twice (its computer was lost) is one agent, from the last time.
  const last = new Map(handed.map((e) => [e.id, e]));
  return events.flatMap((e) => {
    if (known.has(e.id) || !last.has(e.id)) return [e];
    if (e === last.get(e.id)) return [{ ...e, type: "agent-start" }];
    if (e.type === "worker-task" && events.indexOf(e) > events.indexOf(last.get(e.id) as MigrationEvent))
      return [{ ...e, type: "agent-stop", ok: e.status === "done" }];
    return [e];
  });
}

export function runningAgents(log: MigrationEvent[], now = Date.now()) {
  const events = withJoined(log);
  const open = pairRuns(events).runs.filter((r) => r.stopMs === undefined);
  const live = liveRule(events, now);
  const shape = (r: (typeof open)[number]) => ({
    agent: r.agent,
    card: r.card,
    worktree: r.worktree,
    task: r.task.slice(0, 160),
    page: r.page?.slice(0, 80),
    component: r.component?.slice(0, 120),
    startedAt: new Date(r.startMs).toISOString(),
    ageMin: Math.round((now - r.startMs) / 60000),
  });
  return {
    running: open.filter(live).map(shape),
    /** Starts from a session that ended (or older than the bound): never listed as running. */
    lost: open.filter((r) => !live(r)).map((r) => ({ ...shape(r), halt: lostCause(events, r) })),
  };
}

// --- questions ------------------------------------------------------------

export { type Question, forAgent, readQuestions } from "../questions.ts";

const openQuestions = (dir: string) => readQuestions(dir).filter((q) => q.status === "open");

/**
 * The hub's answer: the same validated line `parity question answer` writes, `via: "hub"`.
 * `seal`: people sign in. An approval is then answered only by one of them (`by`; the role was checked
 * before this), and the answer carries the hub's seal: what a dispatch the hub runs takes as a yes.
 */
export function answerQuestion(
  dir: string,
  id: string,
  answer: string,
  opts: { by?: string; revision?: string; seal?: ApprovalSeal } = {},
): { ok: true } | { ok: false; error: string } {
  if (!id || !answer.trim()) return { ok: false, error: "id and answer are required" };
  const { seal, by } = opts;
  const sealing = seal && isApproval(id);
  if (sealing && !by)
    return {
      ok: false,
      error: "with sign-in, an approval is answered by a signed-in admin on the hub's Approvals screen",
    };
  const r = answerQuestionLine(dir, id, answer.trim(), {
    via: "hub",
    by,
    ...(sealing && by
      ? {
          seal: (q: Question, a: string) => {
            // A request that does not say what it runs has nothing to bind a yes to: it gets none.
            const call = ApprovalCall.safeParse(q.approval).data;
            return call
              ? seal.sign({
                  dir,
                  id,
                  content: approvalContent(call),
                  decision: isYes(a) ? "approve" : "deny",
                  by,
                })
              : undefined;
          },
        }
      : {}),
    // An approval runs something: whoever answers one says which content they read. "" matches none.
    revision: opts.revision || (isApproval(id) ? "" : undefined),
  });
  return r.ok ? { ok: true } : r;
}

// --- owner tasks ------------------------------------------------------------

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** `t-<ulid>`: 48-bit ms timestamp + 80 random bits, Crockford base32, sortable. */
function newTaskId(now = Date.now()): string {
  let t = "";
  let n = now;
  for (let i = 0; i < 10; i++) {
    t = CROCKFORD[n % 32] + t;
    n = Math.floor(n / 32);
  }
  const rand = randomBytes(10);
  let bits = "";
  for (const b of rand) bits += b.toString(2).padStart(8, "0");
  let r = "";
  for (let i = 0; i < 16; i++) r += CROCKFORD[Number.parseInt(bits.slice(i * 5, i * 5 + 5), 2)];
  return `t-${t}${r}`;
}

export interface Task extends TaskContext {
  id: string;
  ts: string;
  text: string;
  via?: string;
  status: string;
  round?: number;
  reason?: string;
  pr?: number;
  agent?: string;
}

export function addTask(
  dir: string,
  text: string,
  via: "web" | "mcp" | "cli",
  context: TaskContext = {},
) {
  const t = text.trim();
  if (!t) return { ok: false as const, error: "text is required" };
  if (t.length > 8000) return { ok: false as const, error: "text is longer than 8000 characters" };
  // The hook hands this path to an agent that reads it: it must point at a hub shot, nowhere else.
  const shot = context.screenshot;
  if (shot && !/^hub-shots\/[\w.-]+\.png$/.test(shot)) {
    return { ok: false as const, error: "screenshot must be hub-shots/<name>.png" };
  }
  // Context is optional and additive; only non-empty strings are kept, as `appendTask` does.
  const given = Object.fromEntries(
    Object.entries(context).filter(([, v]) => typeof v === "string" && v),
  );
  const entry = { id: newTaskId(), ts: new Date().toISOString(), text: t, from: "owner", via, ...given };
  appendFileSync(join(dir, "inbox.jsonl"), `${JSON.stringify(entry)}\n`);
  return { ok: true as const, id: entry.id };
}

/**
 * Raise the fix-round budget: owner-only, reached solely through the hub's admin-gated route. The
 * new total must exceed the current one, or "raise" would be a no-op or a cut. Written at once, so a
 * run nobody but the hub conducts goes on with it; the inbox line and `budget-request` stay, for the
 * plugin's orchestrator (which finds it applied) and for the screens. What waits only for this is answered.
 */
export function requestBudget(dir: string, fixRounds: unknown, reason: unknown, via = "hub") {
  const why = typeof reason === "string" ? reason.trim().slice(0, 500) : "";
  const r = withWriteLock(dir, () => {
    const state = readJson<Record<string, unknown> & { budget?: { fixRounds?: number; used?: number } }>(join(dir, "migration.json"));
    const cur = state?.budget;
    if (!state || typeof cur?.fixRounds !== "number") return { ok: false as const, error: "this migration has no round budget" };
    if (!Number.isInteger(fixRounds) || (fixRounds as number) <= cur.fixRounds || (fixRounds as number) <= (cur.used ?? 0)) {
      return { ok: false as const, error: `the new total must be a whole number above the current ${cur.fixRounds}` };
    }
    writeStateAtomic(dir, { ...state, budget: { ...cur, fixRounds: fixRounds as number } });
    const item = appendBudgetRequest(dir, fixRounds as number, why || undefined, via);
    emitEvent(dir, "budget-request", { fixRounds, from: "owner", via });
    emitEvent(dir, "state-set", { key: "budget", by: "owner" });
    return { ok: true as const, id: item.id, fixRounds: fixRounds as number };
  });
  // After the lock, which answering takes too.
  if (r.ok) settleBudget(dir, r.fixRounds);
  return r;
}

/** Answers the open questions that a page (`router.ts`) or a round's verification (`round-verify.ts`) asked for want of fix rounds. */
function settleBudget(dir: string, fixRounds: number): void {
  const spent = new Set(
    readEvents(dir).flatMap((e) =>
      e.type === "verify-end" && e.status !== "inconclusive" && (e.budget as { left?: unknown } | undefined)?.left === false
        ? [`run: verification r${e.round}`]
        : [],
    ),
  );
  for (const q of readQuestions(dir)) {
    const n = /^page .+: budget\.fixRounds (\d+)$/.exec(q.blocks ?? "")?.[1];
    if (q.status === "open" && ((n && Number(n) < fixRounds) || spent.has(q.blocks ?? "")))
      answerQuestionLine(dir, q.id, "resumed", { by: "budget", note: `the fix-round budget was raised to ${fixRounds} in the hub` });
  }
}

/** The newest budget request and whether the run has taken it: `applied` once `budget.fixRounds` reaches it. */
function budgetRequestStatus(events: MigrationEvent[], fixRounds: number | undefined) {
  const e = [...events].reverse().find((x) => x.type === "budget-request");
  if (!e || typeof e.fixRounds !== "number") return null;
  return { fixRounds: e.fixRounds, ts: e.ts, status: typeof fixRounds === "number" && fixRounds >= e.fixRounds ? ("applied" as const) : ("requested" as const) };
}

/** Status comes from `task-status` events only; before the first one a task is `sent`. */
export function listTasks(dir: string, events = readEvents(dir)): Task[] {
  const status = new Map<string, MigrationEvent>();
  for (const e of events) {
    if (e.type === "task-status" && typeof e.task === "string") status.set(e.task, e);
  }
  return readJsonl<{ id: string; ts: string; text: string; via?: string } & TaskContext>(join(dir, "inbox.jsonl"))
    // A chat message to a session is not a task: it is relayed, never queued as a card.
    .filter((t) => typeof t.id === "string" && typeof t.text === "string" && t.kind !== "message")
    .map((t) => {
      const s = status.get(t.id);
      return {
        id: t.id,
        ts: t.ts,
        text: t.text,
        via: t.via,
        status: typeof s?.status === "string" ? s.status : "sent",
        round: typeof s?.round === "number" ? s.round : undefined,
        reason: typeof s?.reason === "string" ? s.reason : undefined,
        pr: typeof s?.pr === "number" ? s.pr : undefined,
        agent: typeof s?.agent === "string" ? s.agent : undefined,
        kind: t.kind,
        component: t.component,
        page: t.page,
        selector: t.selector,
        side: t.side,
        viewport: t.viewport,
        screenshot: t.screenshot,
      };
    })
    .reverse();
}

// --- rounds, hunt, cards --------------------------------------------------

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const byMtimeDesc = (dir: string, names: string[]) =>
  names
    .map((n) => ({ n, m: statSync(join(dir, n)).mtimeMs }))
    .sort((a, b) => b.m - a.m)
    .map((x) => x.n);

export function listDir(p: string, ext: string): string[] {
  try {
    return readdirSync(p).filter((f) => f.endsWith(ext) && SAFE_NAME.test(f));
  } catch {
    return [];
  }
}

export function roundsList(dir: string) {
  const d = join(dir, "rounds");
  return byMtimeDesc(d, listDir(d, ".md")).map((name) => ({
    name,
    modified: new Date(statSync(join(d, name)).mtimeMs).toISOString(),
  }));
}

export function roundText(dir: string, name: string): string | null {
  if (!SAFE_NAME.test(name) || !name.endsWith(".md")) return null;
  return readText(join(dir, "rounds", basename(name)));
}

interface HuntFile {
  round?: number;
  mode?: string;
  findings?: Array<Record<string, unknown>>;
  notReached?: unknown;
  unmapped?: unknown;
  tested?: unknown;
}

export function huntSummary(dir: string, round?: string) {
  const d = join(dir, "hunt");
  const files = listDir(d, ".json").filter((f) => /^round-\d+\.json$/.test(f));
  const num = (f: string) => Number.parseInt(f.replace(/\D/g, ""), 10);
  files.sort((a, b) => num(b) - num(a));
  const rounds = files.map(num);
  // The newest round is often an empty one (the hunt ran, found nothing yet): list every round's count,
  // so a panel can say "round 9: 0 findings" and still offer round 8's.
  const byRound = files.map((f) => ({
    round: num(f),
    found: readJson<HuntFile>(join(d, f))?.findings?.length ?? 0,
  }));
  const pick = round ? files.find((f) => num(f) === Number(round)) : files[0];
  const data = pick ? readJson<HuntFile>(join(d, pick)) : null;
  if (!pick || !data) return { rounds, byRound, round: null, findings: [] as unknown[] };
  const count = (v: unknown) =>
    Array.isArray(v) ? v.length : typeof v === "number" ? v : undefined;
  return {
    rounds,
    byRound,
    round: num(pick),
    mode: data.mode,
    tested: data.tested,
    notReached: count(data.notReached),
    unmapped: count(data.unmapped),
    findings: (data.findings ?? []).map((f) => ({
      id: f.id,
      severity: f.severity,
      title: f.title,
      class: f.class,
      disposition: f.disposition,
      filed: f.filed,
    })),
  };
}

export function cards(dir: string) {
  const state = readJson<{ queue?: Array<Record<string, unknown>> }>(join(dir, "migration.json"));
  const q = join(dir, "qa");
  const qa = byMtimeDesc(q, listDir(q, ".json"))
    .slice(0, 3)
    .map((file) => {
      const issues =
        readJson<{ issues?: Array<Record<string, unknown>> }>(join(q, file))?.issues ?? [];
      return {
        file,
        total: issues.length,
        issues: issues.slice(0, 40).map((i) => ({
          id: i.id,
          severity: i.severity,
          summary: i.summary ?? i.title,
          page: i.page,
        })),
      };
    });
  // The PR badge colour comes from GitHub, cached: a cold cache answers `unknown` and fills in on the next poll.
  const ctx = prCtx(dir);
  // A merge the hook saw is evidence even while `gh` is unreachable.
  const seenMerged = mergedSeen(dir);
  const queue = parseQueue(queueOf(dir, state)).map((c) => {
    const ns = prNumbers(c.pr, ctx.repo);
    if (!ns.length) return c;
    const ps = ns.map((n) => {
      const p = peekPr(ctx, n);
      return p.state === "unknown" && seenMerged.has(n) ? { ...p, state: "merged" as const } : p;
    });
    // The lane follows the PRs; the queue's own word stays visible as `queueStatus` when it lags.
    const d = deriveLane(c, ps);
    const first = ps.find((p) => p.url);
    return {
      ...c,
      status: d.status,
      queueStatus: d.status !== c.status ? c.status : undefined,
      note: d.note,
      prState: d.prState,
      prUrl: first?.url,
      prAt: d.mergedAt,
    };
  });
  return { queue, qa };
}

// --- overview ------------------------------------------------------------


/**
 * Where a migration's `parity run` reports are. The CLI writes `./parity-output` from the target
 * repo's root — next to `.parity/`, not inside it — and the hub defaulted to `<.parity>/parity-output`,
 * so on a real run readiness said "nada comparado" over a folder full of reports. Inside `.parity`
 * is kept as a fallback for a layout that put it there.
 */
export function defaultOutput(dir: string): string {
  const beside = join(dirname(resolve(dir)), "parity-output");
  const inside = join(dir, "parity-output");
  return existsSync(beside) || !existsSync(inside) ? beside : inside;
}

export function overview(dir: string, output = defaultOutput(dir), now = Date.now()) {
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  const state = readJson<Record<string, any>>(join(dir, "migration.json"));
  // biome-ignore lint/suspicious/noExplicitAny: read for two ids only; the contract validates it
  const intake = readJson<Record<string, any>>(join(dir, "intake.json"));
  const events = readEvents(dir);
  const scores = events
    .filter((e) => e.type === "score")
    .slice(-6)
    .map((e) => ({ ts: e.ts, page: e.page, score: e.score, trend: e.trend, note: e.note }));
  let verdict: { runId: string; timestamp: string; status: string; score: number } | null = null;
  // The newest run that parses with a verdict, wherever it was written: most runs of a migration
  // live under .parity/runs, and a sweep report or a torn one is skipped, not read as "no verdict".
  for (const { id, reportPath } of discoverRuns(dir, output).slice(0, 20)) {
    try {
      const r = loadRunDir(dirname(reportPath), id);
      verdict = { runId: id, timestamp: r.timestamp, ...r.verdict };
      break;
    } catch {
      /* not a paired run report */
    }
  }
  // The score only means something next to what it was measured over (#770): the latest score
  // rides with the coverage counts, so no surface can show one without the other. Rows are left
  // out — `parity coverage --json` has them; the overview is polled.
  const cov = loadCoverage(dir, output);
  // The one score every surface shows (#816), never "the newest run" nor "the last score event":
  // either can be a diagnostic run or a reference comparison against the old site.
  const sor = scoreOfRecord(dir, output);
  const coverage = {
    inconclusive: cov.inconclusive,
    runs: cov.runs,
    pages: { total: cov.pages.total, covered: cov.pages.covered, partial: cov.pages.partial, unseen: cov.pages.unseen, waived: cov.pages.waived },
    routes: cov.routes && { total: cov.routes.total, covered: cov.routes.covered, partial: cov.routes.partial, unseen: cov.routes.unseen },
    components: cov.components,
    // Null when not measured, or when the run of record has no verdict or an inconclusive one.
    score: sor.measured ? sor.score : null,
    scoreRun: sor.measured ? sor.runId : null,
  };
  const agents = runningAgents(events, now);
  const unpub = unpublishedRead(dir);
  const tasks = listTasks(dir, events);
  const byStatus: Record<string, number> = {};
  for (const t of tasks) byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;
  const queue = parseQueue(queueOf(dir, state));
  // Open cards by severity. Null when the queue has never held a card: "nothing filed yet" is not
  // "zero open findings", and a tile must not read the empty queue as green.
  let findings: Record<string, number> | null = null;
  if (queue.length) {
    findings = {};
    for (const c of queue) {
      if (c.status === "done") continue;
      const k = c.severity ?? "unrated";
      findings[k] = (findings[k] ?? 0) + 1;
    }
  }
  // Counts are of QUEUE CARDS, not of the round report's issues (`verdict.high/medium`): the two are
  // different units. `deferred` cards are inside `findings` (still open work); this says how many.
  const deferred = queue.filter((c) => c.status === "deferred").length;
  return {
    hasState: state !== null,
    state: state && {
      phase: state.phase,
      stage: state.stage,
      round: state.round,
      budget: state.budget,
      currentPage:
        typeof state.currentPage === "string" ? state.currentPage.slice(0, 200) : state.currentPage,
      // Every page a loop holds now, by its lease: `currentPage` is one path, and pages are worked side by side.
      currentPages: (loadPlan(dir)?.pages ?? []).flatMap((p) => (p.claim && !isExpired(p.claim, now) ? [p.path] : [])),
      target: state.target?.name,
      // What the first screen names the migration by ("VTEX IO → FastStore v4"): the record's, else the form's,
      // read before discovery wrote anything. Ids, never words: the cockpit owns the words.
      stack: state.source?.stack ?? intake?.source?.stack ?? (intake?.source?.design ? "figma" : undefined),
      platform: state.target?.platform ?? intake?.target?.id,
      autonomy: state.autonomy?.mode,
      pagesClosed: Array.isArray(state.pagesClosed) ? state.pagesClosed.length : undefined,
    },
    runState: runState(events, now),
    scores,
    verdict,
    scoreOfRecord: sor,
    coverage,
    agents: agents.running,
    lostAgents: agents.lost.length,
    /** Additive: each lost agent with the halt that explains it, when the log has one. */
    lost: agents.lost,
    /** Worktrees with commits no remote has or uncommitted changes, minus those a running agent is still working in. */
    unpublished: unpub.items.filter((w) => !agents.running.some((a) => belongsTo(w, a))),
    /** null = not read yet: an empty `unpublished` then means unknown, not none. */
    unpublishedReadAt: unpub.readAt,
    counts: {
      queue: queue.length,
      findings,
      deferred,
      openQuestions: openQuestions(dir).length,
      tasks: byStatus,
    },
    ui: "ui://parity/hub",
  };
}

export const dirExists = (dir: string) => existsSync(dir) && statSync(dir).isDirectory();

// --- the run's position: phase stepper, round stepper, round summaries ---------------------

/**
 * The migration spine, in the orchestrator's order (SKILL.md "phase router"). A step can stand
 * for several phases that are one stretch of work to a reader: `transpile` is part of the port.
 */
export const PHASE_STEPS: Array<{ id: string; label: string; members: string[] }> = [
  { id: "discovery", label: "discovery", members: ["discovery"] },
  { id: "reconcile", label: "reconcile", members: ["reconcile", "client-notes"] },
  { id: "repo-setup", label: "repo-setup", members: ["repo-setup"] },
  { id: "template-bootstrap", label: "template", members: ["template-bootstrap"] },
  { id: "workflows", label: "workflows", members: ["workflows"] },
  // framework-upgrade (deco blocks v7 to v8) is the port step of an in-place upgrade: without it here
  // the phase fell off the end of the setup stepper and the loop view showed no current step.
  {
    id: "porting",
    label: "port",
    members: ["transpile", "migrate-script", "porting", "framework-upgrade", "content", "catalog"],
  },
  { id: "build-green", label: "build-green", members: ["build-green"] },
  { id: "nav-strategy", label: "nav-strategy", members: ["nav-strategy"] },
  // An optimize run's phases (#1069) are its triage, fix and measure: the baseline finds what costs most, the
  // optimization changes it, the final measurement says what is left of it.
  { id: "triage", label: "triage", members: ["triage", "baseline"] },
  { id: "fix", label: "fix", members: ["fix", "stack-review", "optimization"] },
  // The verification: its sources are not phases any more, but a run saved by an older plugin
  // still carries those phase names, so they fold into this step.
  {
    id: "parity",
    label: "parity",
    members: ["parity", "performance", "benchmark", "qa-sweep", "source-drift", "final-measure"],
  },
  { id: "go-live", label: "go-live", members: ["go-live"] },
  { id: "done", label: "done", members: ["done"] },
];

export interface PhaseStep {
  id: string;
  label: string;
  /** `current`; `done` = a phase-change event entered it; `skipped` = passed over; else `upcoming`. */
  state: "done" | "current" | "skipped" | "upcoming";
}

/**
 * `phase-change` events are sparse (one per transition the orchestrator remembered to emit), so
 * "done" means "an event entered it" and a step before the furthest one reached with no event is
 * `skipped`, not assumed done: the stepper says what the log says.
 */
export function phaseSteps(events: MigrationEvent[], current: string | undefined): PhaseStep[] {
  const steps = PHASE_STEPS.map((s) => ({ ...s }));
  const idxOf = (phase: string) => steps.findIndex((s) => s.members.includes(phase));
  const visited = new Set<number>();
  for (const e of events) {
    if (e.type !== "phase-change" || typeof e.phase !== "string") continue;
    const i = idxOf(e.phase);
    if (i >= 0) visited.add(i);
  }
  let cur = current ? idxOf(current) : -1;
  const out = steps.map((s) => ({ id: s.id, label: s.label }));
  if (current && cur < 0) {
    out.push({ id: current, label: current });
    cur = out.length - 1;
  }
  const furthest = Math.max(cur, ...visited);
  return out.map((s, i) => ({
    ...s,
    state:
      i === cur ? "current" : visited.has(i) ? "done" : i < furthest ? "skipped" : "upcoming",
  }));
}

export interface RoundStep {
  id: "triage" | "fix" | "measure" | "hunt" | "handover";
  label: string;
  state: "done" | "current" | "upcoming";
}

const ROUND_STEPS: Array<[RoundStep["id"], string]> = [
  ["triage", "triage"],
  ["fix", "fix"],
  ["measure", "closing measurement"],
  ["hunt", "hunt"],
  ["handover", "handover / next round"],
];

/**
 * Where inside a triage → fix → measure → hunt → handover round the run is, from the phase and
 * the running agents. Null outside the loop (no fix round to show a stepper for). The hunt has no
 * phase of its own, so it is read from a running agent named for it; `handover` from the
 * orchestrator parking between rounds.
 */
export function roundSteps(
  phase: string | undefined,
  agents: Array<{ agent: string }>,
  stopped: boolean,
): { steps: RoundStep[]; current: RoundStep["id"] } | null {
  let cur: RoundStep["id"] | null = null;
  if (phase === "triage") cur = "triage";
  else if (phase === "fix" || phase === "stack-review") cur = "fix";
  else if (phase === "parity" || phase === "performance" || phase === "benchmark") cur = "measure";
  else if (phase === "qa-sweep") cur = "hunt";
  if (!cur) return null;
  if (agents.some((a) => /hunt/i.test(a.agent))) cur = "hunt";
  else if (stopped && cur === "measure") cur = "handover";
  const at = ROUND_STEPS.findIndex(([id]) => id === cur);
  return {
    current: cur,
    steps: ROUND_STEPS.map(([id, label], i) => ({
      id,
      label,
      state: i < at ? "done" : i === at ? "current" : "upcoming",
    })),
  };
}

export interface RoundSummary {
  round: number;
  /** `event` = the orchestrator's `round-summary`; `file` = only rounds/<n>.md exists. */
  from: "event" | "file";
  ts?: string;
  score?: number;
  scoreDelta?: number;
  golden?: string;
  prs?: Array<{ n: number; title?: string }>;
  cardsClosed?: number;
  cardsOpened?: number;
  hunt?: { tested?: number; found?: number; filed?: number };
  /** Which finding sources the round's verification ran and what each found (additive; absent on older logs). */
  sources?: Array<{ id: string; ran: boolean; found?: number }>;
  /** Commits the round let in with/without a recorded gate baseline (`parity time --round`); additive. */
  gate?: { commits?: number; gated?: number; ungated?: number; noBaselineRuns?: number };
  decisions?: Array<{ surface: string; decision: string }>;
  deferred?: Array<{ item: string; reason: string }>;
  next?: string[];
  text?: string;
  /** rounds/ file that holds the full text. */
  file?: string;
  /**
   * An optimize run's round (#1069), from its `perf-opt-end`: the cause it tried, how it ended, and each page and
   * viewport before and after, from one run. Additive; `score` / `scoreDelta` are the mean after and change.
   */
  optimize?: {
    cause: string | null;
    causeTitle?: string;
    pr?: number;
    status: string;
    kept: boolean;
    reason: string;
    /** `heap`: the JS heap's median in MB after a forced GC on each side (#1069); absent when memory was not read. */
    pages: Array<{
      at: string;
      before: number | null;
      after: number | null;
      heap?: { before: number | null; after: number | null };
    }>;
  };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const strs = <T>(v: unknown, pick: (x: Record<string, unknown>) => T | null): T[] =>
  Array.isArray(v)
    ? v
        .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
        .map(pick)
        .filter((x): x is T => x !== null)
    : [];

/** One card per round, newest first: the event when there is one, else the round's markdown. */
export function roundSummaries(dir: string, events = readEvents(dir)): RoundSummary[] {
  const files = new Set(listDir(join(dir, "rounds"), ".md"));
  const byRound = new Map<number, RoundSummary>();
  for (const e of events) {
    if (e.type !== "round-summary") continue;
    const round = num(e.round);
    if (round === undefined) continue;
    const hunt = e.hunt && typeof e.hunt === "object" ? (e.hunt as Record<string, unknown>) : null;
    byRound.set(round, {
      round,
      from: "event",
      ts: e.ts,
      sources: Array.isArray(e.sources)
        ? strs(e.sources, (x) =>
            typeof x.id === "string"
              ? { id: x.id, ran: x.ran !== false, found: num(x.found) }
              : null,
          )
        : undefined,
      gate:
        e.gate && typeof e.gate === "object"
          ? {
              commits: num((e.gate as Record<string, unknown>).commits),
              gated: num((e.gate as Record<string, unknown>).gated),
              ungated: num((e.gate as Record<string, unknown>).ungated),
              noBaselineRuns: num((e.gate as Record<string, unknown>).noBaselineRuns),
            }
          : undefined,
      score: num(e.score),
      scoreDelta: num(e.scoreDelta),
      golden: typeof e.golden === "string" ? e.golden : undefined,
      prs: strs(e.prs, (p) =>
        num(p.n) === undefined
          ? null
          : { n: p.n as number, title: typeof p.title === "string" ? p.title : undefined },
      ),
      cardsClosed: num(e.cardsClosed),
      cardsOpened: num(e.cardsOpened),
      hunt: hunt
        ? { tested: num(hunt.tested), found: num(hunt.found), filed: num(hunt.filed) }
        : undefined,
      decisions: strs(e.decisions, (d) =>
        typeof d.decision === "string"
          ? { surface: typeof d.surface === "string" ? d.surface : "", decision: d.decision }
          : null,
      ),
      deferred: strs(e.deferred, (d) =>
        typeof d.item === "string"
          ? { item: d.item, reason: typeof d.reason === "string" ? d.reason : "" }
          : null,
      ),
      next: Array.isArray(e.next) ? e.next.filter((x): x is string => typeof x === "string") : [],
      text: typeof e.text === "string" ? e.text : undefined,
      file: files.has(`${round}.md`) ? `${round}.md` : undefined,
    });
  }
  // An optimize run's rounds write no summary: their `perf-opt-end` (only those carry `round`) is the round.
  for (const e of events) {
    const round = num(e.round);
    if (e.type !== "perf-opt-end" || round === undefined || e.status === "inconclusive") continue;
    const cause =
      e.cause && typeof e.cause === "object" ? (e.cause as Record<string, unknown>) : null;
    const after = e.after && typeof e.after === "object" ? (e.after as Record<string, unknown>) : {};
    // biome-ignore lint/suspicious/noExplicitAny: a free-form event record
    const memory = (after.memory as Record<string, Record<string, any>> | undefined) ?? {};
    // biome-ignore lint/suspicious/noExplicitAny: a free-form event record
    const mb = (r: any) => {
      const v = num(r?.settled?.heap?.median);
      return v === undefined ? null : Math.round(v / 104857.6) / 10;
    };
    const pages = Object.entries((after.pages as Record<string, Record<string, unknown>>) ?? {}).map(
      ([at, x]) => ({
        ...{ at, before: num(x?.before) ?? null, after: num(x?.after) ?? null },
        ...(memory[at] ? { heap: { before: mb(memory[at].before), after: mb(memory[at].after) } } : {}),
      }),
    );
    const both = pages.filter((x) => x.before !== null && x.after !== null);
    const mean = (f: (x: (typeof both)[number]) => number) =>
      both.length ? Math.round((both.reduce((n, x) => n + f(x), 0) / both.length) * 10) / 10 : undefined;
    const title = typeof cause?.title === "string" ? cause.title : undefined;
    byRound.set(round, {
      ...{ round, from: "event", ts: e.ts },
      score: mean((x) => x.after as number),
      scoreDelta: mean((x) => (x.after as number) - (x.before as number)),
      // Not `prs`, which the card says were merged: a round's PR is opened, and merged only when it is kept.
      optimize: {
        ...(num(e.pr) === undefined ? {} : { pr: e.pr as number }),
        cause: typeof cause?.id === "string" ? cause.id : null,
        ...(title ? { causeTitle: title } : {}),
        ...{ status: String(e.status), kept: e.kept === true, reason: String(e.reason ?? "") },
        pages,
      },
    });
  }
  for (const f of files) {
    const m = /^(\d+)\.md$/.exec(f);
    const round = m ? Number(m[1]) : undefined;
    if (round === undefined || byRound.has(round)) continue;
    const text = (roundText(dir, f) ?? "").replace(/^#.*\n/, "").trim();
    byRound.set(round, { round, from: "file", text: text.slice(0, 700), file: f });
  }
  return [...byRound.values()].sort((a, b) => b.round - a.round);
}

/** Everything the Overview screen draws, in one read. */
export function hubOverview(dir: string, output = defaultOutput(dir), now = Date.now()) {
  const base = overview(dir, output, now);
  const events = readEvents(dir);
  const phase = typeof base.state?.phase === "string" ? base.state.phase : undefined;
  const lastPhaseChange = [...events].reverse().find((e) => e.type === "phase-change");
  const state = readJson<Record<string, unknown>>(join(dir, "migration.json"));
  const summaries = roundSummaries(dir, events);
  const phases = phaseSteps(events, phase);
  const plan = loadPlan(dir);
  return {
    ...base,
    // The same numbers the cockpit tile and lens print (migrate/progress.ts); null = no plan.
    components: plan ? measureComponents(planRows(plan)) : null,
    // The background crawl: null = never started. Progress and the legacy candidates once complete.
    siteIndex: siteIndexSummary(dir),
    budgetRequest: budgetRequestStatus(events, base.state?.budget?.fixRounds),
    phases,
    loop: foldLoop({
      dir,
      events,
      state,
      queue: parseQueue(queueOf(dir, state)),
      agents: base.agents,
      summaries,
      setupSteps: phases,
    }),
    round: roundSteps(phase, base.agents, base.runState.status === "stopped"),
    // How long the current step has been running: since the last phase-change.
    stepSince: lastPhaseChange?.ts ?? null,
    summaries,
    // Why an optimize run's rounds ended, with its numbers (`OptimizeStop`); absent while they go on, or in any
    // other run.
    optimizeStop: [...events].reverse().find((e) => e.type === "phase-change" && e.stop)?.stop as
      | { kind: string; reason: string; numbers: Record<string, number | string | null> }
      | undefined,
  };
}
