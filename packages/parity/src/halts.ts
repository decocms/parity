/**
 * Halts: why and for how long a migration was not moving — a `halt-start` /
 * `halt-end` pair in events.jsonl sharing a `haltId`. The log is the only store:
 * an open halt is a start with no end, so the hooks, `parity watch` and the hub
 * read one truth and cannot disagree about what is open.
 *
 * Mirrors hooks/lib/halts.mjs (hooks cannot import the package); a test pins the
 * progress-event list to the hooks' copy.
 *
 * Rules: never two open halts of one reason; opening a different reason closes
 * the previous one first (the run is not stopped for two reasons at once).
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MigrationEvent } from "./events.ts";

export type HaltReason =
  | "usage-limit"
  | "auth"
  | "machine-down"
  | "waiting-owner"
  | "ci"
  | "crash"
  | "stuck"
  | "unknown";

export interface OpenHalt {
  haltId: string;
  reason: string;
  startMs: number;
  /** Position of the `halt-start` in the log: "after it" is by order, never by timestamp (same ms). */
  idx: number;
  detail?: string;
  resetAt?: string;
}

/** Same list as PROGRESS_EVENTS in hooks/lib/loop.mjs: the events that mean the migration moved. */
export const PROGRESS_EVENTS = new Set([
  "commit",
  "phase-change",
  "score",
  "decision",
  "agent-stop",
  "plan-mutation",
  "question-answered",
  "resumed",
]);

/** Same as NOT_WORK_SIGNALS in hooks/lib/loop.mjs: a refused or never-launched dispatch closes its start but is not the run moving. */
const NOT_WORK_SIGNALS = new Set(["denied", "orphaned"]);
/** Closes an agent-start. `agent-orphaned` is the old spelling of an orphan stop; old logs keep it. */
export const isStop = (e: { type: string }): boolean =>
  e.type === "agent-stop" || e.type === "agent-orphaned";
/** An agent that died on an API error (`reason: "api-error"`) did no work either; same rule in hooks/lib/loop.mjs. */
export const isProgress = (e: {
  type: string;
  ok?: unknown;
  signal?: unknown;
  reason?: unknown;
}): boolean =>
  PROGRESS_EVENTS.has(e.type) &&
  !(
    e.type === "agent-stop" &&
    e.ok === false &&
    (NOT_WORK_SIGNALS.has(String(e.signal)) || e.reason === "api-error")
  );

// A stop that means "waiting for the owner". `blocked` is a work blocker the loop can still route around.
const OWNER_LOOP_STOPS = new Set(["parked-only", "fix-round-budget"]);
const OWNER_PARKED = new Set(["parked", "hard-stop"]);

const put = (dir: string, type: string, data: Record<string, unknown>) => {
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      join(dir, "events.jsonl"),
      `${JSON.stringify({ ts: new Date().toISOString(), type, ...data })}\n`,
    );
  } catch {
    /* a halt record must never break the command that wrote it */
  }
};

export function readEvents(dir: string): MigrationEvent[] {
  const out: MigrationEvent[] = [];
  let text = "";
  try {
    text = readFileSync(join(dir, "events.jsonl"), "utf8");
  } catch {
    return out;
  }
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l) as MigrationEvent);
    } catch {
      /* torn line */
    }
  }
  return out;
}

/** Halts with a start and no end, oldest first. `startMs` honours `since` (a halt found after the fact). */
export function openHalts(events: MigrationEvent[]): OpenHalt[] {
  const open = new Map<string, OpenHalt>();
  events.forEach((e, idx) => {
    if (e.type === "halt-start" && typeof e.haltId === "string") {
      open.set(e.haltId, {
        idx,
        haltId: e.haltId,
        reason: String(e.reason),
        startMs: Date.parse(String(e.since ?? e.ts)) || Date.now(),
        ...(typeof e.detail === "string" ? { detail: e.detail } : {}),
        ...(typeof e.resetAt === "string" ? { resetAt: e.resetAt } : {}),
      });
    } else if (e.type === "halt-end") open.delete(String(e.haltId));
  });
  return [...open.values()];
}

/** Every halt as an interval (open ones run to `nowMs`), to ask "does a halt already explain this gap". */
export function haltIntervals(
  events: MigrationEvent[],
  nowMs: number,
): { reason: string; startMs: number; endMs: number }[] {
  const starts = new Map<string, { reason: string; startMs: number }>();
  const out: { reason: string; startMs: number; endMs: number }[] = [];
  for (const e of events) {
    if (e.type === "halt-start" && typeof e.haltId === "string")
      starts.set(e.haltId, {
        reason: String(e.reason),
        startMs: Date.parse(String(e.since ?? e.ts)) || nowMs,
      });
    else if (e.type === "halt-end" && starts.has(String(e.haltId))) {
      const s = starts.get(String(e.haltId)) as { reason: string; startMs: number };
      out.push({ ...s, endMs: s.startMs + Number(e.durationMs ?? 0) });
      starts.delete(String(e.haltId));
    }
  }
  for (const s of starts.values()) out.push({ ...s, endMs: nowMs });
  return out;
}

export function endHalt(dir: string, h: OpenHalt, detail?: string, atMs = Date.now()): void {
  put(dir, "halt-end", {
    haltId: h.haltId,
    reason: h.reason,
    durationMs: Math.max(0, atMs - h.startMs),
    ...(detail ? { detail } : {}),
  });
}

export interface StartHaltOptions {
  detail?: string;
  resetAt?: number;
  /** A halt found after the fact: it began at this instant, not now. */
  since?: number;
}

/** Opens a halt, or returns the id of the one already open for this reason. */
export function startHalt(dir: string, reason: HaltReason, opts: StartHaltOptions = {}): string {
  const open = openHalts(readEvents(dir));
  const same = open.find((h) => h.reason === reason);
  if (same) return same.haltId;
  for (const h of open) endHalt(dir, h, `superseded by ${reason}`);
  const haltId = `h-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  put(dir, "halt-start", {
    haltId,
    reason,
    ...(opts.since ? { since: new Date(opts.since).toISOString() } : {}),
    ...(opts.detail ? { detail: opts.detail } : {}),
    ...(opts.resetAt ? { resetAt: new Date(opts.resetAt).toISOString() } : {}),
  });
  return haltId;
}

/** A halt found after it was over (a gap, a reboot): start and end written together. */
export function recordClosedHalt(
  dir: string,
  reason: HaltReason,
  sinceMs: number,
  durationMs: number,
  detail?: string,
): void {
  const haltId = `h-${sinceMs.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const since = new Date(sinceMs).toISOString();
  put(dir, "halt-start", { haltId, reason, since, ...(detail ? { detail } : {}) });
  put(dir, "halt-end", { haltId, reason, durationMs, ...(detail ? { detail } : {}) });
}

/** Ends every open halt whose reason is in `reasons`; returns the reasons it closed. */
export function closeReasons(dir: string, reasons: string[], detail?: string): string[] {
  const closed: string[] = [];
  for (const h of openHalts(readEvents(dir)))
    if (reasons.includes(h.reason)) {
      endHalt(dir, h, detail);
      closed.push(h.reason);
    }
  return closed;
}

/**
 * Closing waits for the next progress event, measured to THAT event's timestamp. `stuck` (agents in
 * flight, nothing moving; opened by `parity watch`) closes the same way: only evidence of movement ends it.
 */
export function settleWaitingOwner(dir: string, events = readEvents(dir)): void {
  for (const h of openHalts(events).filter(
    (x) => x.reason === "waiting-owner" || x.reason === "stuck",
  )) {
    const p = events.slice(h.idx + 1).find(isProgress);
    if (p) endHalt(dir, h, undefined, Date.parse(p.ts));
  }
}

/** Called by `emitEvent` after every event: opens/closes the waiting-owner halt. Never throws. */
export function afterEmit(dir: string, type: string, data: Record<string, unknown>): void {
  try {
    if (type.startsWith("halt-")) return;
    const owner =
      (type === "loop-stop" && OWNER_LOOP_STOPS.has(String(data.reason))) ||
      (type === "run-parked" && OWNER_PARKED.has(String(data.reason)));
    if (owner) startHalt(dir, "waiting-owner", { detail: `${type}: ${data.reason}` });
    else if (isProgress({ type, ...data })) settleWaitingOwner(dir);
  } catch {
    /* fail open */
  }
}
