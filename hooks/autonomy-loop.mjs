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

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { decide } from "./lib/loop.mjs";
import { readQuestions, openQuestions } from "./lib/questions.mjs";
import { activeMigration, emit } from "./lib/state.mjs";

const done = () => process.exit(0);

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

  if (result.reason !== "not-autonomous") {
    try {
      writeFileSync(join(parityDir, "loop.json"), `${JSON.stringify(result.loop, null, 2)}\n`);
    } catch {
      // Without the counter the no-progress cap cannot hold, so do not continue.
      done();
    }
  }
  if (result.stalled) emit(parityDir, "stalled", result.stalled);
  if (result.action === "continue") {
    process.stdout.write(JSON.stringify({ decision: "block", reason: result.message }));
  }
} catch {
  /* fail open */
}
done();
