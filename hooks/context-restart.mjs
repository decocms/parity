#!/usr/bin/env node
// Detached helper, spawned by autonomy-loop.mjs at a round boundary. Outlives
// the turn that spawned it and starts the run again with an EMPTY context.
//
//   tmux     the session lives in a tmux pane: once the pane shows an idle
//            prompt, send `/clear`, then `/parity:resume`, to that same pane.
//            The visible session, its flags and its permission mode survive.
//   headless otherwise: a FRESH `claude -p /parity:resume` (no --resume),
//            logging to .parity/resume.log like the usage-limit resumer.
//
// Never types into anything that is not a verified idle prompt; gives up with a
// `context-restart-skipped` event instead. Single instance via a lock file.
// argv[2] = JSON {parityDir, cwd, via, pane, round, contextTokens, sessionBefore, parentPid}

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { paneState, parseCursor } from "./lib/pane.mjs";
import { claimLock, releaseLock, startOf } from "./lib/queue-ops.mjs";
import { spawnClaudeLogged } from "./lib/spawn-claude.mjs";
import { emit } from "./lib/state.mjs";

const PROMPT = "/parity:resume";
const POLL_MS = Number(process.env.PARITY_RESTART_POLL_MS) || 1500;
const WAIT_MS = Number(process.env.PARITY_RESTART_WAIT_MS) || 120_000;
const TMUX = process.env.PARITY_TMUX_BIN ?? "tmux";
const a = JSON.parse(process.argv[2]);
const { parityDir, round, epoch } = a;
const tag = epoch === undefined ? {} : { epoch };
const skip = (reason) => {
  emit(parityDir, "context-restart-skipped", { round, ...tag, reason });
  process.exit(0);
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Lock: only a dead holder makes it stale, never its age. The takeover is queue-ops' break-file
// rule: reading a dead pid and then unlinking the path, as this did on its own, deleted the lock a
// faster helper had created in between, and two helpers typed into the same pane (#815).
const lockFile = join(parityDir, "context-restart.lock");
const rec = {
  pid: process.pid,
  start: Date.now(),
  pst: startOf(process.pid),
  token: randomBytes(8).toString("hex"),
};
if (!claimLock(lockFile, Number.POSITIVE_INFINITY, rec)) process.exit(0);
process.on("exit", () => releaseLock(lockFile, rec));

const tmux = (...args) => spawnSync(TMUX, args, { encoding: "utf8", timeout: 10_000 });
// The cursor is part of the screen: it is what tells an empty prompt from one
// with typed text (see lib/pane.mjs).
const screen = () => {
  const r = tmux("capture-pane", "-p", "-t", a.pane);
  if (r.status !== 0) return null;
  const c = tmux("display-message", "-p", "-t", a.pane, "#{cursor_x} #{cursor_y}");
  return { text: r.stdout, cursor: c.status === 0 ? parseCursor(c.stdout) : undefined };
};
// Idle must hold on two consecutive polls: right after a Stop the UI can flash
// an empty prompt before the next render.
async function untilIdle() {
  const end = Date.now() + WAIT_MS;
  let idle = 0;
  while (Date.now() < end) {
    await sleep(POLL_MS);
    const s = screen();
    if (s === null) return "pane-gone";
    const st = paneState(s.text, s.cursor);
    if (st === "dialog") return "dialog-open";
    idle = st === "idle" ? idle + 1 : 0;
    if (idle >= 2) return "idle";
  }
  return "pane-not-idle";
}
const send = (text) =>
  tmux("send-keys", "-t", a.pane, "-l", text).status === 0 &&
  (spawnSync("sleep", ["0.4"]), tmux("send-keys", "-t", a.pane, "Enter").status === 0);

try {
  if (a.via === "tmux") {
    let st = await untilIdle();
    if (st !== "idle") skip(st);
    if (!send("/clear")) skip("send-failed");
    // /clear starts a new conversation; the prompt must be idle again before
    // the next command, and is re-verified rather than assumed.
    await sleep(POLL_MS);
    st = await untilIdle();
    if (st !== "idle") skip(`after-clear:${st}`);
    if (!send(PROMPT)) skip("send-failed");
  } else {
    // A headless parent exits when its turn ends; start the fresh session after
    // it. An interactive parent never exits: after the grace period go anyway.
    const end = Date.now() + (Number(process.env.PARITY_RESTART_PARENT_WAIT_MS) || 30_000);
    // Never past `end`: a whole 1 s nap after a shorter grace is a wait nobody configured.
    while (a.parentPid && alive(a.parentPid) && Date.now() < end)
      await sleep(Math.min(1000, Math.max(end - Date.now(), 0)));
    if (!(await spawnClaudeLogged({ parityDir, cwd: a.cwd, env: process.env, prompt: PROMPT })))
      skip("spawn-failed");
  }
  emit(parityDir, "context-restart", {
    round,
    ...tag,
    contextTokens: a.contextTokens,
    via: a.via,
    sessionBefore: a.sessionBefore,
  });
} catch (e) {
  skip(`error:${String(e?.message ?? e).slice(0, 80)}`);
}
