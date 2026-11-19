// Phantom agents: an `agent-start` (PreToolUse) whose dispatch never became an agent.
//
// Claude Code's auto-mode classifier can deny the Agent call AFTER PreToolUse fired, so the log
// has a start and nothing else: no PostToolUse, no SubagentStop, no agentId. Every in-flight
// count (restart drain, watch `stuck`, hub running agents) then waits on it for up to
// AGENT_STALE_MS, and a context restart waits for a drain that cannot finish.
//
// The one moment this is decidable without guessing is the main thread's own Stop: a FOREGROUND
// agent blocks the thread, so a Stop with a foreground start still open means that dispatch died.
// A background agent is not a candidate, it logged `agent-backgrounded` the moment it launched.
// ORPHAN_GRACE_MS only keeps a start written a moment ago (parallel dispatch in the same turn,
// clock skew) out of the sweep.

import { isStop } from "./loop.mjs";

export const ORPHAN_GRACE_MS = 2 * 60 * 1000;

/** Starts of `sessionId` that can no longer report: no stop, never backgrounded, no agentId. */
export function findOrphans(events, sessionId, now = Date.now()) {
  const closed = new Set();
  for (const e of events) {
    if (e.id && (isStop(e) || e.type === "agent-backgrounded")) closed.add(e.id);
  }
  return events.filter(
    (e) =>
      e.type === "agent-start" &&
      e.id &&
      !closed.has(e.id) &&
      (!sessionId || !e.session || e.session === sessionId) &&
      now - (Date.parse(e.ts) || now) > ORPHAN_GRACE_MS,
  );
}
