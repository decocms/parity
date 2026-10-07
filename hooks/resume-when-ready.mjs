#!/usr/bin/env node
// Detached resumer, spawned by on-limit.mjs. Outlives the dead turn, waits for
// the limit to clear, then resumes the session with `/parity:resume`.
//
// Waiting is by PROBING, not by parsing the "resets at …" text: that message
// has changed shape across Claude Code versions and carries a timezone, while
// a one-word `claude -p` either answers or fails — for free while limited.
// ponytail: wakes up to one PROBE_INTERVAL late; parse the reset time from
// errorMessage if that ever matters.
//
// Two ways back in, most faithful first:
//   1. Conductor — `conductor message create` posts into the SAME chat, as if
//      the user had typed it. Cloud workspaces only: the Conductor API does not
//      reach the desktop app's local workspaces (CONDUCTOR_IS_LOCAL=1), so
//      there it is skipped rather than tried and failed. Machine-launched cloud
//      workspaces get CONDUCTOR_API_TOKEN for free; CONDUCTOR_API_KEY is a
//      user key for the others.
//   2. `claude --bg --resume <id>` — works anywhere (headless, terminal). If
//      the original chat is still open this runs a copy of the session.

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { emit } from "./lib/state.mjs";

const PROMPT = "/parity:resume";
const PROBE_INTERVAL_MS = Number(process.env.PARITY_PROBE_INTERVAL_MS) || 10 * 60 * 1000;
const DEADLINE_MS = 8 * 60 * 60 * 1000;
const CLAUDE = process.env.PARITY_CLAUDE_BIN ?? "claude";
const CONDUCTOR = process.env.PARITY_CONDUCTOR_BIN ?? "conductor";

const pausedFile = process.argv[2];
const parityDir = dirname(pausedFile);
const read = () => JSON.parse(readFileSync(pausedFile, "utf8"));
// Clearing the pid is what lets the next StopFailure spawn a new resumer.
const release = () => {
  const { pid, ...rest } = read();
  writeFileSync(pausedFile, `${JSON.stringify(rest, null, 2)}\n`);
};
const run = (bin, args, cwd) =>
  spawnSync(bin, args, { cwd, stdio: "ignore", timeout: 2 * 60 * 1000 }).status === 0;

const paused = read();
const started = Date.now();
for (;;) {
  await sleep(PROBE_INTERVAL_MS);
  // Hooks off: the probe failing on the same limit must not re-enter on-limit.
  const probe = ["-p", "ok", "--model", "haiku", "--tools", "", "--no-session-persistence"];
  if (run(CLAUDE, [...probe, "--settings", '{"disableAllHooks":true}'], paused.cwd)) break;
  if (Date.now() - started > DEADLINE_MS) {
    emit(parityDir, "resume-gave-up", { reason: "limit did not clear in 8h" });
    release();
    process.exit(0);
  }
}

let via = null;
const conductorToken = process.env.CONDUCTOR_API_KEY || process.env.CONDUCTOR_API_TOKEN;
if (paused.conductorSessionId && conductorToken && process.env.CONDUCTOR_IS_LOCAL !== "1") {
  const args = ["message", "create", "--session", paused.conductorSessionId, "--message", PROMPT];
  if (run(CONDUCTOR, args, paused.cwd)) via = "conductor";
}
if (!via) {
  const args = ["--bg", "--resume", paused.sessionId, "--permission-mode", "acceptEdits", PROMPT];
  if (run(CLAUDE, args, paused.cwd)) via = "claude --bg";
}
emit(parityDir, via ? "resumed" : "resume-failed", { via, waitedMs: Date.now() - started });
release();
