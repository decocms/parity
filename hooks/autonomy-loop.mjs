#!/usr/bin/env node
// Stop hook — keeps an AUTONOMOUS migration working across turns.
//
// Before this, the orchestrator ended each step with a summary and a question
// and the session sat idle until a human answered; a run resumed headless after
// a usage limit had nobody to answer at all. A confirmed run contract
// (`state.autonomy`, see the migration-orchestrator skill) says the human has
// already decided, so a turn that ends with work left is blocked and the model
// is told to continue. The decision is `lib/loop.mjs#decide`; this file only
// reads the files and prints the answer.
//
// Narrow like the other hooks: main session, active migration, mode
// "autonomous" with a confirmed contract. Anything else exits 0 untouched, and
// so does every error — a loop hook must never trap a session, so it fails OPEN
// (the turn ends). Anti-spin rules live in decide(): stop_hook_active, a
// no-progress counter, background work, parked-only, budgets, usage-limit pause.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chatMessage, commentMessage } from "./lib/cards.mjs";
import { lastContextTokens } from "./lib/context.mjs";
import { isChat, readChatDelivered, readCursor, readInbox, undelivered, writeCursor } from "./lib/inbox.mjs";
import { settleWaitingOwner } from "./lib/halts.mjs";
import { decide } from "./lib/loop.mjs";
import { findOrphans } from "./lib/orphans.mjs";
import { CLAUDE } from "./lib/spawn-claude.mjs";
import { DRAIN_INSTRUCTION, HANDOVER, HANDOVER_INSTRUCTION, SUMMARY_INSTRUCTION, decideRestart, restartConfig, summaryDue } from "./lib/restart.mjs";
import { readQuestions, openQuestions } from "./lib/questions.mjs";
import { activeMigration, emit, writeJsonAtomic } from "./lib/state.mjs";

const done = () => process.exit(0);

// Stops an owner task overrides: a new task is new work, so "wait for the
// agents", "everything is parked", "no progress" no longer hold. Not on the list:
// usage-limit-pause (the resumer brings the session back and the task goes in
// then), foreign-reentry (another hook is driving), resume-gave-up and
// fix-round-budget and token-budget (the run is over, a task would not change that). A supervised
// run IS on it: the owner is the human who sent the task, and the message only
// asks for bookkeeping, not for the loop.
const INBOX_OVER = new Set(["background-work", "parked-only", "stalled", "no-progress", "not-autonomous"]);

// Optional context the owner pinned (component, page, selector…) so the card can be precise.
const CONTEXT_KEYS = ["component", "page", "selector", "side", "viewport", "screenshot"];
const itemContext = (i) => {
  const parts = CONTEXT_KEYS.filter((k) => typeof i[k] === "string" && i[k]).map((k) => `${k}=${JSON.stringify(i[k])}`);
  return parts.length ? ` {${parts.join(", ")}}` : "";
};

const isBudget = (i) => i.kind === "budget" && Number.isFinite(i.fixRounds);
const budgetMessage = (i, state, parityDir) => {
  const used = state.budget?.used ?? state.round ?? 0;
  const from = state.budget?.fixRounds ?? null;
  const how = `set \`budget.fixRounds\` to ${i.fixRounds} in .parity/migration.json through runner (jq), then \`parity event budget-change --dir ${parityDir} --data '{"from":${from},"to":${i.fixRounds},"by":"owner","via":${JSON.stringify(i.via ?? "hub")}}'\` and \`task-status\` \`done\` for [${i.id}]. If the run already left the loop because the budget was spent (phase go-live), set the phase back to \`triage\` for the next round (phase-change event).`;
  return `owner BUDGET request [${i.id}]${i.reason ? ` (${JSON.stringify(i.reason)})` : ""}: fixRounds ${from} -> ${i.fixRounds}, ${used} used. ${
    i.fixRounds <= used
      ? `${i.fixRounds} is not above the ${used} rounds already used: refuse it. Record \`task-status\` \`dropped\` with that reason; change nothing.`
      : `Apply it: ${how}`
  } Only the owner raises the budget; this one is from the owner.`;
};

const isComment = (i) => i.kind === "comment" && typeof i.component === "string" && i.component;

const inboxMessage = (all, parityDir, events, sessionId, state = {}) => {
  const budgets = all.filter(isBudget).map((i) => budgetMessage(i, state, parityDir));
  const items = all.filter((i) => !isComment(i) && !isBudget(i) && !isChat(i));
  const comments = all.filter(isComment).map((i) => commentMessage(i, events, sessionId, parityDir));
  const chats = all.filter(isChat).map((i) => chatMessage(i, events));
  if (!items.length) return [...budgets, ...comments, ...chats].join("\n");
  return [
    ...budgets,
    ...comments,
    ...chats,
    `owner task(s) from the inbox (${items.length}): ${items.map((i) => `[${i.id}] ${JSON.stringify(i.text)}${itemContext(i)}`).join("; ")}.`,
    "Add each to the queue as an OWNER card (high priority, phases/triage-fix.md), decide the round it goes in (this one, or later with a written reason and a target round or condition),",
    `and record it through runner: \`parity event task-status --dir ${parityDir} --data '{"task":"<id>","status":"queued|deferred|in-progress|done|dropped","round":<n>,"reason":"<why>"}'\`.`,
    "`received` is already recorded. Never drop a task silently.",
  ].join(" ");
};

const onPath = (bin) =>
  bin.includes("/") ? existsSync(bin) : (process.env.PATH ?? "").split(delimiter).some((d) => d && existsSync(join(d, bin)));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// A detached job the hook can see: a pid recorded in state (`catalog.job`) or a
// `<name>.pid` file in .parity. A measurement started through runner leaves no
// marker, but then runner is a foreground call and the turn has not ended.
function jobsLive(state, parityDir) {
  const pids = [];
  const job = state.catalog?.job;
  if (job && Number.isInteger(job.pid)) pids.push(job.pid);
  try {
    for (const f of readdirSync(parityDir))
      if (f.endsWith(".pid")) pids.push(Number(readFileSync(join(parityDir, f), "utf8").trim()));
  } catch {
    /* no .parity listing */
  }
  return pids.some((p) => Number.isInteger(p) && p > 0 && alive(p));
}

function restartStep({ active, parityDir, events, input, resumerWaiting }) {
  const { state } = active;
  const cfg = restartConfig(state);
  let loop = null;
  try {
    loop = JSON.parse(readFileSync(join(parityDir, "loop.json"), "utf8"));
  } catch {
    /* first stop */
  }
  // Restarts switched off mid-drain: the flag would otherwise outlive its reason.
  if (cfg.mode === "off")
    return { action: "none", ...(loop?.drainForRestart ? { loop: { drainForRestart: false, drainTurns: 0 } } : {}) };
  let handoverMtimeMs = null;
  try {
    handoverMtimeMs = statSync(join(parityDir, HANDOVER)).mtimeMs;
  } catch {
    /* none yet */
  }
  const contextNow = lastContextTokens(input.transcript_path);
  const tmux = Boolean(process.env.TMUX && process.env.TMUX_PANE && onPath(process.env.PARITY_TMUX_BIN ?? "tmux"));
  const r = decideRestart({
    state,
    events,
    loop,
    sessionId: input.session_id,
    resumerWaiting,
    jobsLive: jobsLive(state, parityDir),
    handoverMtimeMs,
    contextNow,
    env: { tmux, headless: onPath(CLAUDE) },
  });
  const round = state.round ?? 0;
  const epoch = r.epoch === undefined ? {} : { epoch: r.epoch };
  if (r.action === "skip") emit(parityDir, "context-restart-skipped", { round, ...epoch, reason: r.reason });
  if (r.action === "restart") {
    const arg = JSON.stringify({
      parityDir,
      cwd: input.cwd || process.cwd(),
      via: r.via,
      pane: process.env.TMUX_PANE,
      round,
      ...epoch,
      contextTokens: contextNow,
      sessionBefore: input.session_id ?? null,
      parentPid: process.ppid,
    });
    const helper = join(dirname(fileURLToPath(import.meta.url)), "context-restart.mjs");
    const child = spawn(process.execPath, [helper, arg], { detached: true, stdio: "ignore", env: process.env });
    child.unref();
  }
  return { ...r, contextNow };
}

try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (!input || typeof input !== "object" || input.agent_type) done();

  const active = activeMigration(input.cwd || process.cwd());
  if (!active) done();
  const parityDir = dirname(active.file);
  // The hub's run loop conducts this migration (`.parity/run-loop.lock` names a live process): this session is
  // not to be kept working, and every dispatch of it is denied (delegation-guard.mjs). Before pane.json, so a
  // session that only watches is not recorded as a conductor the hub would then refuse to start beside.
  try {
    const l = JSON.parse(readFileSync(join(parityDir, "run-loop.lock"), "utf8"));
    const { alive } = await import("./lib/queue-ops.mjs");
    if (Number(l.pid) > 0 && alive(Number(l.pid), l.pst)) done();
  } catch {
    /* no lease: the plugin conducts, as before */
  }

  // Where this session lives, for `parity task add` to wake it when idle (an idle
  // session has no Stop to deliver on). Best effort.
  if (process.env.TMUX_PANE) {
    try {
      writeJsonAtomic(join(parityDir, "pane.json"), {
        pane: process.env.TMUX_PANE,
        socket: String(process.env.TMUX ?? "").split(",")[0] || undefined,
        session: input.session_id ?? null,
        ts: new Date().toISOString(),
      });
    } catch {
      /* no pane record: the nudge is skipped, delivery still works */
    }
  }

  const readJson = (name) => {
    try {
      return JSON.parse(readFileSync(join(parityDir, name), "utf8"));
    } catch {
      return null;
    }
  };
  let events = [];
  try {
    events = readFileSync(join(parityDir, "events.jsonl"), "utf8")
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
    /* no log yet */
  }

  // A dispatch that never became an agent (denied after PreToolUse) would count as in flight
  // forever; at the main thread's Stop nothing foreground can still be running (lib/orphans.mjs).
  for (const o of findOrphans(events, input.session_id)) {
    emit(parityDir, "agent-stop", { agent: o.agent, id: o.id, card: o.card, ok: false, signal: "orphaned" });
    events.push({ type: "agent-stop", id: o.id, ok: false, signal: "orphaned", ts: new Date().toISOString() });
  }

  // Progress that bypassed `emit` (agent-stop comes from the lifecycle hook) still
  // ends an owner wait; settle it here so the halt is not left open until watch.
  settleWaitingOwner(parityDir, events);

  // A resumer (on-limit.mjs) with a live pid is waiting out a usage limit; it
  // will bring the session back, so this hook has nothing to add.
  const paused = readJson("paused.json");
  let resumerWaiting = false;
  if (paused?.pid) {
    try {
      process.kill(paused.pid, 0);
      resumerWaiting = true;
    } catch {
      /* gone */
    }
  }

  let result = decide({
    state: active.state,
    events,
    input,
    loop: readJson("loop.json"),
    openQuestions: openQuestions(readQuestions(parityDir)).length,
    resumerWaiting,
  });

  // Context restart (lib/restart.mjs). It only ever refines a "continue": every
  // other outcome (paused, background work, parked, stalled) is left alone, and
  // any error here means "behave as before" plus an event.
  let blockMessage = result.action === "continue" ? result.message : null;
  let askedSummary = false;
  if (result.action === "continue") {
    // Round summary first: the handover and the restart come after it.
    const due = summaryDue({ state: active.state, events, loop: readJson("loop.json") });
    const round = active.state.round ?? 0;
    if (due === "ask") {
      blockMessage = SUMMARY_INSTRUCTION(round);
      askedSummary = true;
      result.loop.summaryAskedRound = round;
    } else if (due === "missing") {
      emit(parityDir, "loop-stop", { reason: "round-summary-missing", note: "round-summary-missing", round, phase: result.loop.phase });
      result.loop.summaryMissingRound = round;
    }
  }
  // A "background-work" stop is reached too: with parallel dispatch it is the common
  // case, and waiting for it to clear is what kept a busy run from ever restarting.
  if (!askedSummary && (result.action === "continue" || result.reason === "background-work")) {
    try {
      const r = restartStep({ active, parityDir, events, input, resumerWaiting });
      if (r.action === "drain") {
        emit(parityDir, "context-drain", { contextTokens: r.contextNow });
        blockMessage = DRAIN_INSTRUCTION(r.contextNow);
      }
      if (r.action === "block") blockMessage = HANDOVER_INSTRUCTION(active.state.round ?? 0, r.epoch);
      if (r.action === "restart") blockMessage = null;
      if (r.loop) Object.assign(result.loop, r.loop, r.action === "restart" ? { continued: false, noProgress: 0 } : {});
      // While draining, decide()'s "then dispatch" continuation would contradict the drain.
      if (blockMessage && r.action !== "block" && result.loop.drainForRestart === true)
        blockMessage = DRAIN_INSTRUCTION(r.contextNow);
      // A background-work stop left `continued` false; once this step blocks, the next Stop is
      // the re-entry of OUR block, not a foreign hook's.
      if (blockMessage && result.action === "stop") result.loop.continued = true;
    } catch (e) {
      emit(parityDir, "context-restart-skipped", {
        round: active.state.round ?? 0,
        reason: `error:${String(e?.message ?? e).slice(0, 80)}`,
      });
    }
  }

  // Owner inbox (lib/inbox.mjs). Delivery goes out with whichever message the
  // loop chose; over a stop in INBOX_OVER it turns the stop into a continuation.
  // `received` is emitted before the cursor moves: a crash between the two
  // re-delivers (a duplicate `received`), never loses a task. A cursor that
  // cannot be written means no delivery, or the same block would repeat forever.
  try {
    // A chat message already handed over mid-turn (deliver-messages.mjs) only moves the cursor.
    const sent = readChatDelivered(parityDir);
    const pending = undelivered(readInbox(parityDir).items, readCursor(parityDir));
    const items = pending.filter((i) => !(isChat(i) && sent.has(i.id)));
    // A budget request is the one thing that lifts the fix-round-budget stop.
    const over =
      result.action === "stop" &&
      (INBOX_OVER.has(result.reason) || (result.reason === "fix-round-budget" && items.some(isBudget)));
    // A "continue" with no message is a context restart: the fresh session's next Stop delivers.
    if (items.length && (over || (result.action === "continue" && blockMessage))) {
      for (const i of items) emit(parityDir, "task-status", { task: i.id, status: "received", round: active.state.round ?? 0 });
      writeCursor(parityDir, items.at(-1).id);
      blockMessage = [inboxMessage(items, parityDir, events, input.session_id, active.state), blockMessage].filter(Boolean).join("\n\n");
      if (over) {
        // The session is working again: judge the next Stop on progress, not as a stalled run.
        result = {
          ...result,
          action: "continue",
          stalled: undefined,
          loop: { ...result.loop, noProgress: 0, continued: true, stalled: false },
        };
      }
    }
  } catch {
    /* fail open: no delivery this turn */
  }

  if (result.reason !== "not-autonomous") {
    try {
      writeFileSync(join(parityDir, "loop.json"), `${JSON.stringify(result.loop, null, 2)}\n`);
    } catch {
      // Without the counter the no-progress cap cannot hold, so do not continue.
      done();
    }
  }
  // Say why a run ended its turn, once per (reason, round): a silent stop cost a
  // run hours. Not-autonomous is the supervised default and says nothing.
  if (result.action === "stop" && result.reason !== "not-autonomous") {
    const key = `${result.reason}@${result.loop.round ?? 0}`;
    if (result.loop.lastStopKey !== key) {
      emit(parityDir, "loop-stop", { reason: result.reason, round: result.loop.round ?? 0, phase: result.loop.phase });
      try {
        writeFileSync(join(parityDir, "loop.json"), `${JSON.stringify({ ...result.loop, lastStopKey: key }, null, 2)}\n`);
      } catch {
        /* the event is already out; worst case it repeats */
      }
    }
  }
  if (result.stalled) emit(parityDir, "stalled", result.stalled);
  // Once per round: a ghost agent that outlives the "stop them" instruction would
  // otherwise log on every turn.
  if (result.staleBackground && result.action === "continue") {
    const round = result.loop.round ?? 0;
    let cur = null;
    try {
      cur = readJson("loop.json");
    } catch {
      /* none */
    }
    if (cur?.lastStaleRound !== round) {
      emit(parityDir, "stale-background", {
        round,
        names: result.staleBackground.map((s) => s.name),
        ages: result.staleBackground.map((s) => Math.round(s.ageMs / 60000)),
      });
      try {
        writeFileSync(join(parityDir, "loop.json"), `${JSON.stringify({ ...cur, lastStaleRound: round }, null, 2)}\n`);
      } catch {
        /* the event is out; worst case it repeats */
      }
    }
  }
  if (blockMessage) process.stdout.write(JSON.stringify({ decision: "block", reason: blockMessage }));
} catch {
  /* fail open */
}
done();
