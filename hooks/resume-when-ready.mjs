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
//
// Token failover (opt-in, PARITY_CLAUDE_TOKEN_DIR, see lib/token-pool.mjs):
// when on-limit recorded which account was running (`tokenLabel`), this
// process picks another unlimited account instead of waiting, repoints the pool's
// `active` link, and resumes with that account's token in the CHILD's env. It
// resumes with `claude --resume <id> -p`, not `--bg`: the docs say a background
// session takes its credentials from the supervisor process (stored login), and
// do not say a CLAUDE_CODE_OAUTH_TOKEN exported by the dispatcher reaches it.
// A plain child inherits its env, and the docs rank that variable above a
// stored login. Nothing here writes or logs a token.

import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { conductorApplies, emit, writeJsonAtomic } from "./lib/state.mjs";
import {
  decide,
  poolDir,
  poolLabels,
  readLimits,
  recordSwitch,
  repoint,
  tokenOf,
} from "./lib/token-pool.mjs";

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
  writeJsonAtomic(pausedFile, rest);
};
// `env` is the child's environment only; a token reaches it through here and
// nowhere else.
const run = (bin, args, cwd, env) =>
  spawnSync(bin, args, { cwd, env, stdio: "ignore", timeout: 2 * 60 * 1000 }).status === 0;

const paused = read();
// The resumer owns its pid (the hook writes none after the spawn, see on-limit).
writeJsonAtomic(pausedFile, { ...paused, pid: process.pid });
const started = Date.now();
const dir = poolDir();
const labels = poolLabels(dir);
const pooled = Boolean(
  paused.tokenLabel &&
    labels.includes(paused.tokenLabel) &&
    !conductorApplies(process.env, paused.conductorSessionId),
);
let current = paused.tokenLabel;
let env = process.env; // becomes process.env + the chosen account's token
let switchedNow = false;

for (;;) {
  let waitUntil = 0;
  switchedNow = false;
  if (pooled) {
    const now = Date.now();
    const limits = readLimits(dir);
    const d = decide({ labels, limits, current, now });
    if (d.wait) {
      waitUntil = d.wait;
    } else {
      if (d.switched) {
        repoint(dir, d.to);
        recordSwitch(dir, now);
        emit(parityDir, "token-switched", {
          from: current,
          to: d.to,
          limitedUntil: limits.limited[current] ?? null,
        });
        switchedNow = true;
      }
      current = d.to;
      env = { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: tokenOf(dir, current) };
    }
  }
  // A fresh account has no limit to wait out: resume at once.
  if (switchedNow) break;
  // All accounts limited: sleep to the earliest reset instead of probing a
  // token that is known spent.
  await sleep(waitUntil ? Math.max(waitUntil - Date.now(), 0) : PROBE_INTERVAL_MS);
  if (waitUntil && Date.now() - started <= DEADLINE_MS) continue;
  // Hooks off: the probe failing on the same limit must not re-enter on-limit.
  const probe = ["-p", "ok", "--model", "haiku", "--tools", "", "--no-session-persistence"];
  if (
    !waitUntil &&
    run(CLAUDE, [...probe, "--settings", '{"disableAllHooks":true}'], paused.cwd, env)
  )
    break;
  if (Date.now() - started > DEADLINE_MS) {
    emit(parityDir, "resume-gave-up", { reason: "limit did not clear in 8h" });
    release();
    process.exit(0);
  }
}

let via = null;
if (conductorApplies(process.env, paused.conductorSessionId)) {
  const args = ["message", "create", "--session", paused.conductorSessionId, "--message", PROMPT];
  if (run(CONDUCTOR, args, paused.cwd, process.env)) via = "conductor";
}
if (!via && pooled && current) {
  // Detached, output to a log (never the env): this process is about to exit
  // and the resumed run lasts as long as the migration does.
  const args = ["--resume", paused.sessionId, "--permission-mode", "acceptEdits", "-p", PROMPT];
  const log = openSync(join(parityDir, "resume.log"), "a");
  try {
    const child = spawn(CLAUDE, args, {
      cwd: paused.cwd,
      env,
      detached: true,
      stdio: ["ignore", log, log],
    });
    const ok = await new Promise((res) => {
      child.once("spawn", () => res(true));
      child.once("error", () => res(false));
    });
    child.unref();
    if (ok) via = `claude -p (account ${current})`;
  } finally {
    closeSync(log);
  }
}
if (!via) {
  const args = ["--bg", "--resume", paused.sessionId, "--permission-mode", "acceptEdits", PROMPT];
  if (run(CLAUDE, args, paused.cwd, process.env)) via = "claude --bg";
}
emit(parityDir, via ? "resumed" : "resume-failed", { via, waitedMs: Date.now() - started });
release();
