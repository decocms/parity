// Halts: why and for how long a migration was not moving, as a start/end pair in
// events.jsonl. The log is the only store: an open halt is a `halt-start` with no
// `halt-end` carrying its haltId, so a hook, `parity watch` and the hub all read
// the same truth and none can disagree about what is open.
//
// Mirrors packages/parity/src/halts.ts (the CLI side). Hooks cannot import the
// package, so the few lines are duplicated; keep the two in step.
//
// Rules: never two open halts of one reason; opening a different reason closes
// the previous halt first (the run cannot be stopped for two reasons at once).

import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PROGRESS_EVENTS } from "./loop.mjs";

// What a stop means "waiting for the owner" rather than "finished" or "waiting
// for an agent". `blocked` is a work blocker the loop can still route around.
const OWNER_LOOP_STOPS = new Set(["parked-only", "fix-round-budget"]);
const OWNER_PARKED = new Set(["parked", "hard-stop"]);

const put = (dir, type, data) => {
  try {
    appendFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ ts: new Date().toISOString(), type, ...data })}\n`);
  } catch {
    /* a halt record must never break the hook that wrote it */
  }
};

export function readEvents(dir) {
  try {
    return readFileSync(join(dir, "events.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** Halts with a start and no end, oldest first. `startMs` honours `since` (a halt found after the fact). */
export function openHalts(events) {
  const open = new Map();
  events.forEach((e, idx) => {
    if (e.type === "halt-start" && e.haltId) {
      open.set(e.haltId, {
        idx,
        haltId: e.haltId,
        reason: e.reason,
        startMs: Date.parse(e.since ?? e.ts) || Date.now(),
        ...(e.detail ? { detail: e.detail } : {}),
        ...(e.resetAt ? { resetAt: e.resetAt } : {}),
      });
    } else if (e.type === "halt-end") open.delete(e.haltId);
  });
  return [...open.values()];
}

export function endHalt(dir, h, detail, atMs = Date.now()) {
  put(dir, "halt-end", {
    haltId: h.haltId,
    reason: h.reason,
    durationMs: Math.max(0, atMs - h.startMs),
    ...(detail ? { detail } : {}),
  });
}

/** Opens a halt, or returns the id of the one already open for this reason. */
export function startHalt(dir, reason, { detail, resetAt } = {}) {
  const open = openHalts(readEvents(dir));
  const same = open.find((h) => h.reason === reason);
  if (same) return same.haltId;
  for (const h of open) endHalt(dir, h, `superseded by ${reason}`);
  const haltId = `h-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  put(dir, "halt-start", {
    haltId,
    reason,
    ...(detail ? { detail } : {}),
    ...(resetAt ? { resetAt: new Date(resetAt).toISOString() } : {}),
  });
  return haltId;
}

export function closeHalt(dir, haltId, detail) {
  const h = openHalts(readEvents(dir)).find((x) => x.haltId === haltId);
  if (h) endHalt(dir, h, detail);
}

// Closing waits for the next progress event, measured to THAT event's timestamp:
// a hook that bypasses `emit` (agent-stop) is only noticed on the next Stop or
// watch pass, and the owner's wait must not grow by that delay.
export function settleWaitingOwner(dir, events = readEvents(dir)) {
  for (const h of openHalts(events).filter((x) => x.reason === "waiting-owner" || x.reason === "stuck")) {
    // By position, not timestamp: two events can share a millisecond.
    const p = events.slice(h.idx + 1).find((e) => PROGRESS_EVENTS.has(e.type));
    if (p) endHalt(dir, h, undefined, Date.parse(p.ts));
  }
}

/** Called by `emit` after every event: opens/closes the waiting-owner halt. Never throws. */
export function afterEmit(dir, type, data) {
  try {
    if (type.startsWith("halt-")) return;
    const owner =
      (type === "loop-stop" && OWNER_LOOP_STOPS.has(data.reason)) ||
      (type === "run-parked" && OWNER_PARKED.has(data.reason));
    if (owner) startHalt(dir, "waiting-owner", { detail: `${type}: ${data.reason}` });
    else if (PROGRESS_EVENTS.has(type)) settleWaitingOwner(dir);
  } catch {
    /* fail open */
  }
}
