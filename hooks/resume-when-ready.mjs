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
// Between the two sits tmux: when the session runs in a pane (`paused.pane`),
// the resumer types `/parity:resume` into THAT pane once it is idle, and never
// falls back to a copy while the pane exists.
//
// Never a second copy of a live session: the resumer stands down (event
// `resume-skipped`) when `paused.json` is deleted — the supported way for an
// operator to stop it, no `kill` — or when an orchestrator event (agent-start,
// phase-change, commit, score) appears after the pause, i.e. someone carried on
// in the still-open chat once the limit cleared.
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

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { credentialEnv, hasMeta, ORCHESTRATOR, readMeta, selectAccount } from "./lib/accounts.mjs";
import { closeHalt } from "./lib/halts.mjs";
import { hubConfig, lease } from "./lib/hub-lease.mjs";
import { paneState, parseCursor } from "./lib/pane.mjs";
import { CLAUDE, spawnClaudeLogged } from "./lib/spawn-claude.mjs";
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
const CONDUCTOR = process.env.PARITY_CONDUCTOR_BIN ?? "conductor";
const TMUX = process.env.PARITY_TMUX_BIN ?? "tmux";
// Only an orchestrator emits these. An agent-stop right after the pause can be a
// background agent finishing, which proves nothing about the main session.
const LIVE_EVENTS = new Set(["agent-start", "phase-change", "commit", "score"]);

const pausedFile = process.argv[2];
const parityDir = dirname(pausedFile);
const read = () => JSON.parse(readFileSync(pausedFile, "utf8"));
// Clearing the pid is what lets the next StopFailure spawn a new resumer.
const release = (detail) => {
  const { pid, ...rest } = read();
  writeJsonAtomic(pausedFile, rest);
  // Every way out of the wait ends the usage-limit halt; `detail` says when it did
  // not end because the session came back. `watch` then opens `crash` if it did not.
  if (rest.haltId) closeHalt(parityDir, rest.haltId, detail);
};
// `env` is the child's environment only; a token reaches it through here and
// nowhere else.
const run = (bin, args, cwd, env) =>
  spawnSync(bin, args, { cwd, env, stdio: "ignore", timeout: 2 * 60 * 1000 }).status === 0;

let paused;
try {
  paused = read();
} catch {
  // Deleted before we even started: stood down already.
  emit(parityDir, "resume-skipped", { reason: "paused-removed" });
  process.exit(0);
}
const sessionActive = () => {
  try {
    const at = Date.parse(paused.at) || 0;
    return readFileSync(join(parityDir, "events.jsonl"), "utf8")
      .split("\n")
      .some((l) => {
        try {
          const e = JSON.parse(l);
          return LIVE_EVENTS.has(e.type) && Date.parse(e.ts) > at;
        } catch {
          return false;
        }
      });
  } catch {
    return false;
  }
};
// Exits when resuming would be wrong: marker deleted, or the session carried on.
const standDownIfNeeded = () => {
  const reason = !existsSync(pausedFile)
    ? "paused-removed"
    : sessionActive()
      ? "session-active"
      : null;
  if (!reason) return;
  emit(parityDir, "resume-skipped", { reason });
  if (existsSync(pausedFile)) release(`resume-skipped: ${reason}`);
  else if (paused.haltId) closeHalt(parityDir, paused.haltId, `resume-skipped: ${reason}`);
  process.exit(0);
};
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
// The hub's pool (PARITY_HUB_URL + PARITY_MACHINE_TOKEN, see lib/hub-lease.mjs) takes the place of
// the local one. Unreachable hub: the local pool if there is one; otherwise it fails CLOSED, i.e.
// waits and retries (event `account-lease-failed`, once), never resumes with a credential of its own.
const hub = conductorApplies(process.env, paused.conductorSessionId) ? null : hubConfig();
let leased = false;
let leaseFailedSaid = false;

for (;;) {
  let waitUntil = 0;
  switchedNow = false;
  let hubOk = false;
  if (hub) {
    try {
      const got = await lease(hub, { role: ORCHESTRATOR });
      hubOk = true;
      if ("none" in got) {
        // Nothing eligible: sleep to the hub's earliest time, or a probe interval when it names none.
        waitUntil = (got.earliestAt && Date.parse(got.earliestAt)) || Date.now() + PROBE_INTERVAL_MS;
      } else {
        if (got.label !== current) {
          emit(parityDir, "token-switched", { from: current ?? null, to: got.label, via: "hub" });
          switchedNow = true;
        }
        current = got.label;
        leased = true;
        env = {
          ...process.env,
          ...credentialEnv(got.token),
          PARITY_CLAUDE_ACCOUNT: got.label,
        };
      }
    } catch (e) {
      if (!leaseFailedSaid) emit(parityDir, "account-lease-failed", { reason: e.message });
      leaseFailedSaid = true;
      if (!pooled) waitUntil = Date.now() + PROBE_INTERVAL_MS;
    }
  }
  if (pooled && !hubOk) {
    const now = Date.now();
    const limits = readLimits(dir);
    const d = hasMeta(dir)
      ? selectAccount({
          labels,
          limits,
          current,
          now,
          meta: readMeta(dir),
          request: { role: ORCHESTRATOR },
        })
      : decide({ labels, limits, current, now });
    if (d.none) {
      waitUntil = now + PROBE_INTERVAL_MS;
    } else if (d.wait) {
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
      env = { ...process.env, ...credentialEnv(tokenOf(dir, current)) };
    }
  }
  // A fresh account has no limit to wait out: resume at once.
  if (switchedNow) break;
  // All accounts limited: sleep to the earliest reset instead of probing a
  // token that is known spent.
  await sleep(waitUntil ? Math.max(waitUntil - Date.now(), 0) : PROBE_INTERVAL_MS);
  standDownIfNeeded();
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
    release("resume-gave-up: limit did not clear in 8h");
    process.exit(0);
  }
}

// tmux: the session is still in its pane, so resume there, not in a copy.
const tmux = (...args) => spawnSync(TMUX, args, { encoding: "utf8", timeout: 10_000 });
const screen = () => {
  const r = tmux("capture-pane", "-p", "-t", paused.pane);
  if (r.status !== 0) return null;
  const c = tmux("display-message", "-p", "-t", paused.pane, "#{cursor_x} #{cursor_y}");
  return { text: r.stdout, cursor: c.status === 0 ? parseCursor(c.stdout) : undefined };
};
let via = null;
while (paused.pane && !via) {
  standDownIfNeeded();
  const s = screen();
  if (s === null) break; // pane closed: headless path below
  if (paneState(s.text, s.cursor) === "idle") {
    const ok =
      tmux("send-keys", "-t", paused.pane, "-l", PROMPT).status === 0 &&
      (spawnSync("sleep", ["0.4"]), tmux("send-keys", "-t", paused.pane, "Enter").status === 0);
    if (ok) via = "tmux";
    break;
  }
  if (Date.now() - started > DEADLINE_MS) {
    emit(parityDir, "resume-gave-up", { reason: "pane never became idle in 8h" });
    release("resume-gave-up: pane never became idle in 8h");
    process.exit(0);
  }
  await sleep(PROBE_INTERVAL_MS);
}
if (paused.pane && !via && screen() !== null) {
  emit(parityDir, "resume-failed", { via: null, waitedMs: Date.now() - started });
  release("resume-failed");
  process.exit(0);
}
standDownIfNeeded();
if (!via && conductorApplies(process.env, paused.conductorSessionId)) {
  const args = ["message", "create", "--session", paused.conductorSessionId, "--message", PROMPT];
  if (run(CONDUCTOR, args, paused.cwd, process.env)) via = "conductor";
}
if (!via && (pooled || leased) && current) {
  const ok = await spawnClaudeLogged({
    parityDir,
    cwd: paused.cwd,
    env,
    prompt: PROMPT,
    session: paused.sessionId,
  });
  if (ok) via = `claude -p (account ${current})`;
}
if (!via && !hub) {
  const args = ["--bg", "--resume", paused.sessionId, "--permission-mode", "acceptEdits", PROMPT];
  if (run(CLAUDE, args, paused.cwd, process.env)) via = "claude --bg";
}
emit(parityDir, via ? "resumed" : "resume-failed", { via, waitedMs: Date.now() - started });
release(via ? undefined : "resume-failed");
