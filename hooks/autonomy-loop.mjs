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
import { lastContextTokens } from "./lib/context.mjs";
import { decide } from "./lib/loop.mjs";
import { CLAUDE } from "./lib/spawn-claude.mjs";
import { HANDOVER, HANDOVER_INSTRUCTION, decideRestart, restartConfig } from "./lib/restart.mjs";
import { readQuestions, openQuestions } from "./lib/questions.mjs";
import { activeMigration, emit } from "./lib/state.mjs";

const done = () => process.exit(0);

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
  if (cfg.mode === "off") return { action: "none" };
  let loop = null;
  try {
    loop = JSON.parse(readFileSync(join(parityDir, "loop.json"), "utf8"));
  } catch {
    /* first stop */
  }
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
  if (r.action === "skip") emit(parityDir, "context-restart-skipped", { round, reason: r.reason });
  if (r.action === "restart") {
    const arg = JSON.stringify({
      parityDir,
      cwd: input.cwd || process.cwd(),
      via: r.via,
      pane: process.env.TMUX_PANE,
      round,
      contextTokens: contextNow,
      sessionBefore: input.session_id ?? null,
      parentPid: process.ppid,
    });
    const helper = join(dirname(fileURLToPath(import.meta.url)), "context-restart.mjs");
    const child = spawn(process.execPath, [helper, arg], { detached: true, stdio: "ignore", env: process.env });
    child.unref();
  }
  return r;
}

try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (!input || typeof input !== "object" || input.agent_type) done();

  const active = activeMigration(input.cwd || process.cwd());
  if (!active) done();
  const parityDir = dirname(active.file);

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

  const result = decide({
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
  if (result.action === "continue") {
    try {
      const r = restartStep({ active, parityDir, events, input, resumerWaiting });
      if (r.action === "block") blockMessage = HANDOVER_INSTRUCTION(active.state.round ?? 0);
      if (r.action === "restart") blockMessage = null;
      if (r.loop) Object.assign(result.loop, r.loop, r.action === "restart" ? { continued: false, noProgress: 0 } : {});
    } catch (e) {
      emit(parityDir, "context-restart-skipped", {
        round: active.state.round ?? 0,
        reason: `error:${String(e?.message ?? e).slice(0, 80)}`,
      });
    }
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
