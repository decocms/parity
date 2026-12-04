// Decision logic of the autonomy Stop hook, kept pure so a test can feed it
// fixture states and event logs. All I/O lives in autonomy-loop.mjs.
//
// Claude Code facts this relies on (https://code.claude.com/docs/en/hooks#stop):
//   - a Stop hook that returns decision:"block" + reason makes the session keep
//     working, and the reason is delivered as the next instruction;
//   - `stop_hook_active` is true when the session is already continuing because
//     of a stop hook, "to avoid blocking on a condition that will never resolve";
//   - Claude Code itself ends the turn after 8 consecutive continuations, but the
//     count resets on every tool call, so a loop that does real work never meets
//     it: the no-progress counter below is the cap that matters;
//   - `background_tasks` / `session_crons` say "paused waiting for background
//     work to wake it back up" apart from "done".

export const MAX_NO_PROGRESS = 3;

// Events that mean the migration moved. `work`/`build`/`check` pulses and our own
// `stalled` are not on the list: a loop that only re-runs builds is not advancing.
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

// An agent-stop that is not work: the dispatch was refused ("denied") or never became an agent
// ("orphaned"). It closes the start so nothing waits on it, but it is not the migration moving:
// counting it would close a waiting-owner/stuck halt and reset the no-progress cap on a loop
// that only keeps getting denied. Pinned with src/halts.ts.
export const NOT_WORK_SIGNALS = new Set(["denied", "orphaned"]);
/** Closes an agent-start. `agent-orphaned` is the old spelling of an orphan stop; old logs keep it. */
export const isStop = (e) => e.type === "agent-stop" || e.type === "agent-orphaned";
export const isProgress = (e) =>
  PROGRESS_EVENTS.has(e.type) && !(e.type === "agent-stop" && e.ok === false && NOT_WORK_SIGNALS.has(e.signal));

const stop = (reason, loop) => ({ action: "stop", reason, loop });

export const TOKEN_WARN_AT = 0.8;

// The latest `budget-usage` event (written by `parity budget`) against `state.budget.tokens`.
// null when there is no budget or no measurement: nothing measured never stops a run, and never
// reads as "under budget" either; it simply says nothing.
export function tokenBudget(state, events) {
  const limit = state?.budget?.tokens;
  if (!Number.isFinite(limit) || limit <= 0) return null;
  let last;
  for (const e of events) if (e.type === "budget-usage" && Number.isFinite(e.used)) last = e;
  if (!last) return null;
  const pct = Math.round((last.used / limit) * 100);
  return { limit, used: last.used, pct, spent: last.used >= limit, warn: last.used < limit && last.used >= TOKEN_WARN_AT * limit };
}

export function contractConfirmed(state) {
  const a = state?.autonomy;
  return Boolean(a && a.mode === "autonomous" && typeof a.confirmedAt === "string" && a.confirmedAt);
}

// An agent with no stop after this long is a ghost (its session died, or the stop
// hook never carried its id), not a long run. ponytail: fixed 3h ceiling, longer
// than the longest real agent run seen; make it a state setting if one outlives it.
export const AGENT_STALE_MS = 3 * 60 * 60 * 1000;

// Is this unmatched launch from this session and recent enough to be real?
export const liveAgent = (e, sessionId, now) =>
  (!sessionId || !e.session || e.session === sessionId) && !(now - (Date.parse(e.ts) || now) > AGENT_STALE_MS);

// Background agents still running, from the lifecycle events: launched with
// `agent-backgrounded` and never followed by an `agent-stop` carrying their id
// (the agentId, or the dispatching tool_use_id for a failure that lost the agentId).
// The launch has no session of its own: it takes the one from its `agent-start`.
// Used only when Claude Code did not hand us `background_tasks`.
export function backgroundRunning(events, sessionId, now = Date.now()) {
  const sessions = new Map(); // start id -> session
  const open = new Map(); // agentId -> launch event (with session)
  for (const e of events) {
    if (e.type === "agent-start" && e.id) sessions.set(e.id, e.session);
    else if (e.type === "agent-backgrounded" && e.agentId) open.set(e.agentId, { ...e, session: sessions.get(e.id) });
    else if (isStop(e)) {
      if (e.agentId) open.delete(e.agentId);
      if (e.id) for (const [k, v] of open) if (v.id === e.id) open.delete(k);
    }
  }
  return [...open.values()].some((e) => liveAgent(e, sessionId, now));
}

// Claude Code's `background_tasks` entries carry no start time (id, type, status,
// description, agent_type, ...), so a task's age comes from joining it to the
// launch we logged: by agentId == task id, else by the dispatch description
// (`agent-start.task` is the description cut to 120 chars). A task we cannot
// date counts as fresh: guessing "stale" would end a wait that is real.
// A subagent that finished its work but holds a shell (a dev server it started)
// stays "running" for Claude Code indefinitely; that is what this separates out.
const norm = (v) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
// Held shells have no launch event at all, so the second clock is first sighting:
// loop.json remembers when a Stop first saw each task id. A shell held since
// yesterday has been seen on every Stop since; only one first seen on this very
// Stop is undatable.
export function backgroundAges(tasks, events, now = Date.now(), firstSeen = {}) {
  const ageOf = (t) => {
    let ts;
    for (const e of events) {
      const hit =
        (e.type === "agent-backgrounded" && t.id && e.agentId === t.id) ||
        (e.type === "agent-start" && t.description && e.task && norm(e.task) === norm(t.description) && (!t.agent_type || e.agent === t.agent_type));
      if (hit && Date.parse(e.ts)) ts = Math.max(ts ?? 0, Date.parse(e.ts));
    }
    const seen = Number.isFinite(firstSeen[t.id]) ? now - firstSeen[t.id] : null;
    const launched = ts === undefined ? null : now - ts;
    return launched === null ? seen : seen === null ? launched : Math.max(launched, seen);
  };
  const fresh = [];
  const stale = [];
  for (const t of tasks) {
    const ageMs = ageOf(t);
    if (ageMs !== null && ageMs > AGENT_STALE_MS) stale.push({ name: t.description || t.agent_type || t.id, id: t.id, ageMs });
    else fresh.push(t);
  }
  return { fresh, stale };
}

/**
 * @param {object} p
 * @param {object} p.state      parsed .parity/migration.json
 * @param {object[]} p.events   parsed events.jsonl (oldest first)
 * @param {object} p.input      Stop hook input
 * @param {object|null} p.loop  previous loop.json: {seen, phase, round, page, noProgress, continued, stalled}
 * @param {number} p.openQuestions  parked questions still unanswered
 * @param {boolean} p.resumerWaiting a live resume-when-ready process is waiting on a usage limit
 * @returns {{action:"continue"|"stop", reason:string, loop:object, message?:string, stalled?:object}}
 */
export function decide({ state, events, input, loop, openQuestions = 0, resumerWaiting = false }) {
  const prev = loop ?? { seen: 0, noProgress: 0, continued: false, stalled: false };
  const now = {
    seen: events.length,
    phase: state.phase,
    round: state.round ?? 0,
    page: state.currentPage ?? null,
  };
  const next = { ...prev, ...now };

  // Supervised, or no confirmed contract: exactly today's behaviour.
  if (!contractConfirmed(state)) return stop("not-autonomous", prev);

  if (resumerWaiting) return stop("usage-limit-pause", next);

  // Progress since the previous stop: a progress event, or the state moved.
  const fresh = events.slice(prev.seen ?? 0);
  const moved =
    prev.phase !== undefined &&
    (prev.phase !== now.phase || prev.round !== now.round || prev.page !== now.page);
  const progressed = fresh.some(isProgress) || moved;

  // `stop_hook_active` without a continuation we issued: some other stop hook is
  // driving, and we cannot vouch that it will ever resolve.
  if (input.stop_hook_active && !prev.continued) return stop("foreign-reentry", next);

  // The agents still running will wake the session when they finish; spinning
  // here would only burn the context the wait is meant to save.
  let stale = [];
  let bg;
  if (Array.isArray(input.background_tasks)) {
    const running = input.background_tasks.filter((t) => !t.status || t.status === "running");
    const t0 = Date.now();
    const seenBefore = prev.firstSeen ?? {};
    const split = backgroundAges(running, events, t0, seenBefore);
    // Keep earlier sightings, add new ids, drop the ones no longer listed.
    next.firstSeen = Object.fromEntries(running.filter((t) => t.id).map((t) => [t.id, seenBefore[t.id] ?? t0]));
    bg = split.fresh.length > 0;
    stale = split.stale;
  } else bg = backgroundRunning(events, input.session_id);
  if (bg || (Array.isArray(input.session_crons) && input.session_crons.length > 0)) {
    return stop("background-work", { ...next, noProgress: 0, continued: false });
  }

  // The orchestrator said nothing else can advance (everything parked, blocked
  // or at a hard stop) and nothing has moved since: that is the finish line of an
  // autonomous run that still has questions open.
  let lastParked = -1;
  events.forEach((e, i) => {
    if (e.type === "run-parked") lastParked = i;
  });
  if (lastParked >= 0 && !events.slice(lastParked + 1).some(isProgress)) {
    return stop("parked-only", { ...next, noProgress: 0, continued: false });
  }

  // A resumer that gave up means the limit never cleared; nobody is coming back.
  const lastGaveUp = events.map((e) => e.type).lastIndexOf("resume-gave-up");
  if (lastGaveUp >= 0 && !events.slice(lastGaveUp + 1).some(isProgress)) {
    return stop("resume-gave-up", next);
  }

  // The fix-round budget is a ceiling, and the phases move on from it by
  // themselves; a session still in triage/fix past it is not going to. Round N of
  // fixRounds is the last allowed one (round++ precedes the measurement, parity.md
  // sends `round < fixRounds` back to triage), so only N > fixRounds is past it.
  const budget = state.budget?.fixRounds;
  if (["triage", "fix"].includes(state.phase) && Number.isFinite(budget) && now.round > budget) {
    return stop("fix-round-budget", next);
  }

  // The token budget (`parity budget` records `budget-usage`). Judged against the limit in state
  // NOW, not the one on the event: an owner who raised `budget.tokens` lifts the stop on the next
  // Stop without a fresh measurement. Spent stops in any phase but done: the go-live proof spends
  // tokens too, and going on past the budget is the owner's call, not the loop's.
  const tokens = tokenBudget(state, events);
  if (tokens?.spent && state.phase !== "done") return stop("token-budget", next);

  const noProgress = prev.continued && !progressed ? (prev.noProgress ?? 0) + 1 : 0;
  if (noProgress >= MAX_NO_PROGRESS) {
    const text = String(input.last_assistant_message ?? "").replace(/\s+/g, " ").trim();
    return {
      action: "stop",
      reason: "no-progress",
      // `stalled` is recorded once; later stops stay quiet until something moves.
      stalled: prev.stalled
        ? undefined
        : { phase: now.phase, page: now.page, round: now.round, openQuestions, lastMessage: text.slice(-200) },
      loop: { ...next, noProgress, continued: false, stalled: true },
    };
  }
  if (prev.stalled && !progressed) return stop("stalled", next);

  const asked = /\?\s*$/.test(String(input.last_assistant_message ?? "").trim());
  const staleNote = stale.length
    ? `Background work from earlier is stale, not running: ${stale
        .map((s) => `${s.name} (${s.id}, ${Math.round(s.ageMs / 3600_000)}h)`)
        .join("; ")}. It has finished its job and is holding a shell or server. Stop each one now (TaskStop, through runner for shells) and carry on; do not wait for them.`
    : "";
  const tokenNote = tokens?.warn
    ? `Token budget at ${tokens.pct}% (${tokens.used} of ${tokens.limit} tokens). Take the cheapest route per card and open no work outside the queue; at 100% the loop stops and the run parks for the owner, who alone raises \`budget.tokens\`.`
    : "";
  const message = [
    staleNote,
    tokenNote,
    `parity autonomous loop (contract confirmed ${state.autonomy.confirmedAt}, mode autonomous): the migration is not done (phase \`${now.phase}\`${now.page ? `, page \`${now.page}\`` : ""}, round ${now.round}).`,
    asked
      ? "Your last message ended with a question. Do not ask: decide by the contract's decision policy, record it, and go on."
      : "Do not summarise or ask whether to continue.",
    "Continue with the next step of the current phase (/parity:resume semantics: re-read .parity/migration.json and the plan, then dispatch).",
    openQuestions ? `${openQuestions} question(s) are parked in .parity/questions.jsonl; keep working on what they do not block.` : "",
    "If nothing can advance, run `parity event run-parked --data '{\"reason\":\"parked|hard-stop|blocked\"}'` through runner and end your turn.",
  ]
    .filter(Boolean)
    .join(" ");

  return {
    action: "continue",
    reason: progressed ? "progress" : "continuing",
    message,
    loop: { ...next, noProgress, continued: true, stalled: false },
    ...(stale.length ? { staleBackground: stale } : {}),
  };
}
