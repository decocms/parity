// Decision logic of the context-restart step of the autonomy Stop hook, kept
// pure so a test can feed it fixture states. All I/O lives in autonomy-loop.mjs.
//
// Why: the orchestrator's main thread re-reads its whole conversation every
// turn. Measured on a long autonomous run it reached ~51M tokens per round while
// every agent together cost less, and all migration state is already on disk, so
// a session with an EMPTY context can carry on with `/parity:resume`. This turns
// that hand-done restart into something that happens at a round boundary.
//
// The boundary is decided from files, never from the model's word: a round has
// finished when `state.round` moved past the round of the last restart, the
// phase is back at `triage`, and nothing is in flight.

// A guess; tune it with `parity timeline`'s orchestrator context block. For scale: a
// brand-new session with this plugin loaded already enters its first turn at ~46k
// (measured, Claude Code 2.1.326), so that is the floor a restart returns to.
import { isProgress, isStop, liveAgent } from "./loop.mjs";

export const DEFAULT_CONTEXT_TOKENS = 150000;
export const MODES = ["round", "context", "off"];
export const HANDOVER = "rounds/handover.md";
// Drain-then-restart: with parallel dispatch some agent is always in flight, so "wait for
// no agent" never came (a framework-upgrade reached 321 turns un-restarted). Above the
// threshold the hook sets `loop.drainForRestart` (no new agents, hand back the ones in
// flight); if they still have not drained once the context is DRAIN_HARD_FACTOR x the
// threshold for DRAIN_HARD_TURNS stops, restart anyway: their work lives in worktrees/PRs.
export const DRAIN_HARD_FACTOR = 1.5;
export const DRAIN_HARD_TURNS = 3;
// A drain that has not ended after this many stops, or this long, is abandoned (skip, flag cleared).
export const DRAIN_MAX_TURNS = 12;
export const DRAIN_MAX_MS = 30 * 60_000;
// Events that make an already written handover out of date.
export const HANDOVER_STALE_EVENTS = new Set(["commit", "phase-change", "score"]);

/** Old state files have no `contextRestart`: every field defaults. Supervised runs never restart. */
export function restartConfig(state) {
  const a = state?.autonomy;
  if (!(a && a.mode === "autonomous" && typeof a.confirmedAt === "string" && a.confirmedAt))
    return { mode: "off", contextTokens: DEFAULT_CONTEXT_TOKENS };
  const c = a.contextRestart && typeof a.contextRestart === "object" ? a.contextRestart : {};
  return {
    mode: MODES.includes(c.mode) ? c.mode : "round",
    contextTokens:
      Number.isFinite(c.contextTokens) && c.contextTokens > 0 ? c.contextTokens : DEFAULT_CONTEXT_TOKENS,
  };
}

/**
 * Agents of this session with an `agent-start` and no `agent-stop`. A foreground
 * stop carries the start's `id`; a background one only `agentId`, joined through
 * `agent-backgrounded`. A start from ANOTHER session (a killed earlier one that
 * never reported), or one older than AGENT_STALE_MS, is not in flight here, or
 * it would block restarts forever.
 */
export function agentsInFlight(events, sessionId, now = Date.now()) {
  const open = new Map(); // id -> agentId|null
  for (const e of events) {
    if (e.type === "agent-start" && e.id) {
      if (liveAgent(e, sessionId, now)) open.set(e.id, null);
    } else if (e.type === "agent-backgrounded" && e.id && open.has(e.id)) {
      open.set(e.id, e.agentId ?? null);
    } else if (isStop(e)) {
      if (e.id) open.delete(e.id);
      if (e.agentId) for (const [id, a] of open) if (a === e.agentId) open.delete(id);
    }
  }
  return open.size;
}

/**
 * Newest commit/phase-change/score event, ms; 0 when there is none. `withStops` also counts
 * an agent that finished (any progress stop): in a framework-upgrade an agent can change the
 * run's state, a card or a PR without committing in the log, and the handover must not predate it.
 */
export function lastWorkEventMs(events, withStops = false) {
  let t = 0;
  for (const e of events)
    if (HANDOVER_STALE_EVENTS.has(e.type) || (withStops && e.type === "agent-stop" && isProgress(e)))
      t = Math.max(t, Date.parse(e.ts) || 0);
  return t;
}

/**
 * The epoch of a framework-upgrade: distinct agents that finished ok. PostToolUse and
 * SubagentStop both emit a stop for one agent (same `id`, the second also an `agentId`), and a
 * denied/failed dispatch is not work, so a raw count of `agent-stop` ran ahead of the work.
 * Across sessions on purpose: a restart starts a new session and the epoch must keep growing
 * past the one recorded at the last restart.
 */
export function upgradeEpoch(events) {
  const done = new Set();
  for (const e of events) if (e.type === "agent-stop" && e.ok !== false && (e.id || e.agentId)) done.add(e.id ?? e.agentId);
  return done.size;
}

/**
 * @param {object} p
 * @param {object} p.state
 * @param {object[]} p.events
 * @param {object|null} p.loop            previous loop.json
 * @param {string} [p.sessionId]
 * @param {boolean} p.resumerWaiting      a usage-limit resumer is alive (paused.json wins)
 * @param {boolean} p.jobsLive            a detached job the hook can see is still running
 * @param {number|null} p.handoverMtimeMs null = no handover file
 * @param {number|null} p.contextNow      main thread context entering its last turn, null = unreadable
 * @param {{tmux:boolean, headless:boolean}} p.env  which restart paths this environment offers
 * @returns {{action:"none"|"drain"|"block"|"restart"|"skip", reason:string, via?:string, loop?:object}}
 *   `loop` is merged into loop.json. Reasons: off, usage-limit-pause, round-not-advanced,
 *   skipped-this-round, drain-timeout (skip), drain-started (drain), draining, below-threshold,
 *   mid-round, agents-running, job-running, context-unreadable (skip), handover-requested (block),
 *   handover-missing / handover-stale / no-tmux-and-no-claude-binary (skip), and for a restart
 *   round-boundary | context-threshold | drained | drain-cap. While `loop.drainForRestart` was set, every "none" either
 *   clears it or (draining, agents-running, job-running) counts the turn in `drainTurns`.
 */
export function decideRestart(p) {
  const r = decide(p);
  // The upgrade's "round" is an epoch (state.round never moves there): name it, so the handover
  // prompt and the events do not say "round 0".
  return isUpgrade(p.state) ? { ...r, epoch: upgradeEpoch(p.events) } : r;
}

// Keyed on the PHASE: a later fix/parity round of a framework-upgrade run has real rounds.
const isUpgrade = (state) => state?.phase === "framework-upgrade";

function decide({
  state,
  events,
  loop,
  sessionId,
  resumerWaiting,
  jobsLive,
  handoverMtimeMs,
  contextNow,
  env,
}) {
  const cfg = restartConfig(state);
  // A framework upgrade is ONE round: `state.round` and `phase` never move, so the
  // round boundary below never came and a real run kept a single session to 736k
  // context (90M Opus cache reads over 227 turns). There the quiet point is "no agent
  // in flight and context above the threshold", and the epoch that stands in for the
  // round is the count of finished agents: it grows with work, so one restart (or one
  // skip) is recorded per stretch of work instead of for ever.
  const fwup = isUpgrade(state);
  const round = fwup ? upgradeEpoch(events) : (state.round ?? 0);
  const prev = loop ?? {};
  const draining = prev.drainForRestart === true;
  // Any give-up or restart ends the drain: a flag left set would block admission for ever.
  const undrain = { drainForRestart: false, drainTurns: 0 };
  // Every return while draining either clears the flag or counts the turn: an early
  // return that did neither left it set for ever (a drain begun in a round that was
  // already skipped, a pause, a round that did not advance).
  const turns = (prev.drainTurns ?? 0) + 1;
  const none = (reason, keepDraining = false) => ({
    action: "none",
    reason,
    ...(draining ? { loop: keepDraining ? { drainTurns: turns } : undrain } : {}),
  });
  const skip = (reason) => ({ action: "skip", reason, loop: { skippedRound: round, ...undrain } });

  if (cfg.mode === "off") return none("off");
  if (resumerWaiting) return none("usage-limit-pause");
  // At most one restart per round: the round recorded at the last restart.
  if (round <= (prev.restartRound ?? 0)) return none("round-not-advanced");
  // Already gave up this round: stay quiet, the run continues as before. Checked BEFORE a
  // drain can start, or the flag would be set in a round no restart will ever come in.
  if (prev.skippedRound === round) return none("skipped-this-round");
  // A drain that outlives its turn or wall-clock budget is abandoned, not waited on for ever
  // (a pause, a long job or an unreadable context all return early below).
  if (draining && (turns > DRAIN_MAX_TURNS || (Number.isFinite(prev.drainAt) && Date.now() - prev.drainAt > DRAIN_MAX_MS)))
    return skip("drain-timeout");

  const thresholded = cfg.mode === "context" || fwup;
  const inflight = agentsInFlight(events, sessionId);
  const hot = thresholded && contextNow !== null && contextNow >= cfg.contextTokens;
  let forced = false;
  if (thresholded && contextNow !== null) {
    if (!hot) {
      if (draining) return none("below-threshold");
    } else if (inflight > 0) {
      // drainAt is always set here: the forced restart's freshness is measured from it.
      if (!draining)
        return {
          action: "drain",
          reason: "drain-started",
          loop: { drainForRestart: true, drainTurns: 0, drainAt: Date.now() },
        };
      forced = contextNow > cfg.contextTokens * DRAIN_HARD_FACTOR && turns >= DRAIN_HARD_TURNS;
      if (!forced) return { action: "none", reason: "draining", loop: { drainTurns: turns } };
    }
  }
  // A drain started mid-round must be able to finish there: the restarted session resumes
  // from disk. So does a context-mode run that is above the threshold with nothing in flight.
  if (!fwup && state.phase !== "triage" && !draining && !(hot && inflight === 0)) return none("mid-round");
  if (inflight > 0 && !forced) return none("agents-running", true);
  if (jobsLive) return none("job-running", true);

  if (thresholded) {
    if (contextNow === null) return skip("context-unreadable");
    if (contextNow < cfg.contextTokens) return none("below-threshold");
  }

  // A forced restart cannot wait for a handover newer than agents' commits that are still
  // landing, so it needs one written after the drain began (never a stale one: no drainAt
  // means no freshness).
  const since = forced ? (Number.isFinite(prev.drainAt) ? prev.drainAt : Number.POSITIVE_INFINITY) : lastWorkEventMs(events, fwup);
  const fresh = handoverMtimeMs !== null && handoverMtimeMs >= since;
  if (!fresh) {
    if (prev.handoverAskedRound !== round)
      return {
        action: "block",
        reason: "handover-requested",
        loop: { handoverAskedRound: round, ...(draining ? { drainTurns: turns } : {}) },
      };
    return skip(handoverMtimeMs === null ? "handover-missing" : "handover-stale");
  }

  const via = env.tmux ? "tmux" : env.headless ? "headless" : null;
  if (!via) return skip("no-tmux-and-no-claude-binary");
  return {
    action: "restart",
    reason: forced ? "drain-cap" : draining ? "drained" : thresholded ? "context-threshold" : "round-boundary",
    via,
    loop: { restartRound: round, ...undrain },
  };
}

export const HANDOVER_INSTRUCTION = (round, epoch) =>
  `parity context restart: ${epoch === undefined ? `round ${round} is finished` : `framework-upgrade epoch ${epoch} (${epoch} agents finished; there are no rounds in this phase)`} and the run will continue in a session with an empty context, which only knows what is on disk. Before ending this turn, write .parity/rounds/handover.md through runner (a few lines, not a paste): round, merged PRs, open PRs and their gate state, open cards, parked questions, the current golden (state.golden) and the measuring command in use, ports in use, and the next three actions. Stop any dev server or shell you no longer need. Then end the turn; do not summarise in chat.`;

export const DRAIN_INSTRUCTION = (contextTokens) =>
  `parity context drain: the main-thread context is ${contextTokens} tokens, above the restart threshold, and agents are still in flight, so the run cannot restart yet. Do NOT dispatch any new agent (\`drainForRestart\` is set in .parity/loop.json; cards stay in \`todo\`): let the ones in flight finish and handle their results (merge or hand back), then write .parity/rounds/handover.md through runner (a few lines: open PRs and gate state, open cards, parked questions, ports in use, next three actions). When no agent is in flight the hook restarts the session with an empty context. If agents are still running after a few more turns it restarts anyway: say in the handover that their work is recoverable from their worktrees (.parity/worktrees/<card>) and PRs. End the turn; do not summarise in chat.`;

/**
 * The round-summary step exists in parity.md but a live pilot emitted none: a step
 * only the model remembers is skipped under context pressure. Same boundary as the
 * restart (back in `triage`, round advanced), judged from the event log. Asked once
 * per round; a second Stop with it still missing is reported, not blocked again.
 * @returns {"none"|"ask"|"missing"}
 */
export function summaryDue({ state, events, loop }) {
  const round = state.round ?? 0;
  if (state.phase !== "triage" || round < 1) return "none";
  if (events.some((e) => e.type === "round-summary" && e.round === round)) return "none";
  if (loop?.summaryAskedRound !== round) return "ask";
  return loop?.summaryMissingRound === round ? "none" : "missing";
}

export const SUMMARY_INSTRUCTION = (round) =>
  `parity round summary: round ${round} is closed but no \`round-summary\` event was emitted for it. Before ending this turn, emit it through runner as phases/parity.md ("Round summary") describes: \`parity event round-summary --data '{"round":${round},"score":...,"runId":"<closing run id>","prs":[...],"cardsClosed":...,"cardsOpened":...,"next":[...],"text":"3-6 plain sentences"}'\`, from the facts on disk (score events, merged PRs, hunt file, decisions, deferred). Omit a field you cannot know. Then carry on (the handover comes after it).`;
