/**
 * The migration event log — the single, sanctioned way anything (a command, a
 * hook, the orchestrator) records that something happened, so the cockpit's
 * activity feed reflects the real process.
 *
 * Append-only JSONL at `<dir>/events.jsonl`. The cockpit daemon tails that file
 * and fans it out over SSE, so an emitter never needs to know a daemon exists —
 * it just appends. This is deliberately the same shape `parity plan set-status`
 * has: a thin, deterministic write, not a prose convention.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

/** A recorded migration event. `type` groups it; the rest is free-form data. */
export interface MigrationEvent {
  ts: string;
  type: string;
  [key: string]: unknown;
}

/**
 * Append one event to `<dir>/events.jsonl` (dir defaults to `.parity`). The
 * timestamp is stamped here so every emitter is consistent. Never throws — a
 * failed emit must not take a real command down with it.
 */
export function emitEvent(dir: string, type: string, data: Record<string, unknown> = {}): void {
  try {
    const file = join(dir, "events.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    const event: MigrationEvent = { ts: new Date().toISOString(), type, ...data };
    appendFileSync(file, `${JSON.stringify(event)}\n`);
  } catch {
    /* an activity-log write must never break the command that emitted it */
  }
}
