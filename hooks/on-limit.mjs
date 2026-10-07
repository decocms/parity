#!/usr/bin/env node
// StopFailure hook — the turn died on a usage/rate limit or an API outage.
//
// A StopFailure hook cannot retry: Claude Code ignores its output and exit
// code. The session just sits there until someone clicks retry, which kills an
// unattended overnight migration at the first limit. So this hook only records
// the pause and hands off to a DETACHED process (resume-when-ready.mjs) that
// outlives the turn, waits for the limit to clear, and resumes the session from
// outside. `/parity:resume` is what makes that safe: it re-enters the phase
// machine from `.parity/migration.json` without asking anything.
//
// Narrow like the other hooks: main thread only, active migration only. Fails
// open and silent — a pause marker must never be able to break a session.
//
// Guards, because a resumer that loops is worse than one that gives up:
//   - a resumer already waiting (live pid in paused.json) → do nothing;
//   - MAX_ATTEMPTS pauses within 24h → give up and SAY so in events.jsonl.

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { activeMigration, emit } from "./lib/state.mjs";

const MAX_ATTEMPTS = 12;
const DAY_MS = 24 * 60 * 60 * 1000;
const done = () => process.exit(0);

let input;
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {
  done();
}
if (input.agent_type || !input.session_id) done();

const active = activeMigration(input.cwd || process.cwd());
if (!active) done();

const parityDir = dirname(active.file);
const pausedFile = join(parityDir, "paused.json");

let prev = {};
try {
  prev = JSON.parse(readFileSync(pausedFile, "utf8"));
} catch {
  /* first pause */
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
if (prev.pid && alive(prev.pid)) done();

// The cap is per day, not per migration: a week-long migration legitimately
// hits the limit many times. What it must stop is a resume that fails at once.
const recent = prev.at && Date.now() - Date.parse(prev.at) < DAY_MS;
const attempts = (recent ? (prev.attempts ?? 0) : 0) + 1;
const info = { errorType: input.error_type, errorMessage: input.error_message, attempts };

if (attempts > MAX_ATTEMPTS) {
  emit(parityDir, "resume-gave-up", { ...info, reason: `${MAX_ATTEMPTS} pauses in 24h` });
  done();
}

try {
  const paused = {
    at: new Date().toISOString(),
    sessionId: input.session_id,
    conductorSessionId: process.env.CONDUCTOR_SESSION_ID,
    cwd: input.cwd || process.cwd(),
    ...info,
  };
  const write = (data) => writeFileSync(pausedFile, `${JSON.stringify(data, null, 2)}\n`);
  // Written before the spawn so the resumer never reads a stale marker; the
  // pid is added after, since it only exists once the child does.
  write(paused);
  const resumer = join(dirname(fileURLToPath(import.meta.url)), "resume-when-ready.mjs");
  const child = spawn(process.execPath, [resumer, pausedFile], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  write({ ...paused, pid: child.pid });
  emit(parityDir, "paused", { ...info, phase: active.state.phase });
} catch {
  /* fail open */
}
done();
