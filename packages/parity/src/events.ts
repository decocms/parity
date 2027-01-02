/**
 * The migration event log — the single, sanctioned way anything (a command, a
 * hook, the orchestrator) records that something happened, so the cockpit's
 * activity feed reflects the real process.
 *
 * Append-only JSONL at `<dir>/events.jsonl`. The hub server tails that file
 * and fans it out over SSE, so an emitter never needs to know a server exists —
 * it just appends. This is deliberately the same shape `parity plan set-status`
 * has: a thin, deterministic write, not a prose convention.
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEmit } from "./halts.ts";
import { notifyEvent } from "./notify.ts";
import { appendLines } from "./util/append-line.ts";

/** A recorded migration event. `type` groups it; the rest is free-form data. */
export interface MigrationEvent {
  ts: string;
  type: string;
  /**
   * The event's line number in events.jsonl (1-based), set by readers, never written: the file is
   * append-only, so the position is a stable id without any coordination between the many writers
   * (CLI, hooks, daemon) — none of which could agree on a counter.
   */
  seq?: number;
  [key: string]: unknown;
}

/**
 * Append one event to `<dir>/events.jsonl` (dir defaults to `.parity`). The
 * timestamp is stamped here so every emitter is consistent. Never throws — a
 * failed emit must not take a real command down with it. Returns whether the line reached the file,
 * for the caller that has to say the same thing again when it did not.
 */
export function emitEvent(dir: string, type: string, data: Record<string, unknown> = {}): boolean {
  let written = false;
  try {
    const file = join(dir, "events.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    // A command run by a hub dispatch writes as that dispatch (`PARITY_DISPATCH_ID`, hub/dispatch.ts): the agent
    // name and time window it was attributed by are shared by two agents of one type running together.
    const dispatchId = process.env.PARITY_DISPATCH_ID;
    const event: MigrationEvent = {
      ts: new Date().toISOString(),
      type,
      ...(dispatchId ? { dispatchId } : {}),
      ...data,
    };
    appendLines(file, `${JSON.stringify(event)}\n`);
    written = true;
    afterEmit(dir, type, data);
    notifyEvent(dir, type, data);
  } catch {
    /* an activity-log write must never break the command that emitted it */
  }
  return written;
}

/**
 * `status {kind, name, from, to, by}` — a plan row moved. Emitted by the callers
 * of the plan setters (they have the `.parity` dir; the setters are pure), once
 * per move, and never for a no-op: a card that "moves" to its own column is
 * noise the board would animate. `from` is null for a row the call created.
 * `by` is the agent type when the caller exported `PARITY_AGENT`, else the
 * surface that made the change.
 */
export function emitStatusChange(
  dir: string,
  ev: { kind: "component" | "page"; name: string; page?: string; from: string | null; to: string },
  surface = "cli",
): void {
  if (ev.from === ev.to) return;
  emitEvent(dir, "status", { ...ev, by: process.env.PARITY_AGENT || surface });
}
