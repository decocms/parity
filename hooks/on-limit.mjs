#!/usr/bin/env node
// StopFailure hook — the turn died on a usage/rate limit or an API outage, or
// (with a token pool only) on an account failure: no credit, bad key.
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
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startHalt } from "./lib/halts.mjs";
import { hubConfig, report } from "./lib/hub-lease.mjs";
import { activeMigration, conductorApplies, emit, writeJsonAtomic } from "./lib/state.mjs";
import {
  currentLabel,
  DEFAULT_WINDOW_MS,
  HARD_FAILURES,
  markLimited,
  parseResetMs,
  poolDir,
  poolLabels,
  tripAccount,
} from "./lib/token-pool.mjs";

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

// Opt-in token failover (see lib/token-pool.mjs): only a usage limit says THIS
// account is spent; an outage (server_error) is not per-account. The docs name
// the fields `error` / `last_assistant_message`; the older names are kept as
// fallbacks. Which label was running is recorded in paused.json so the resumer
// never has to guess. Not applicable where the resumer goes through Conductor.
let tokenLabel;
// Hub pool (PARITY_HUB_URL + PARITY_MACHINE_TOKEN): the hub owns the accounts and the limits, so
// the limit is REPORTED there and every machine sees it. Which account this session runs as is
// what whoever started it exported in PARITY_CLAUDE_ACCOUNT (a label, never a token); without it
// the hub cannot be told which one is spent. If the hub cannot be reached the local pool, if there
// is one, still applies below.
let hubReported = false;
const hub = hubConfig();
{
  const kind = input.error ?? input.error_type;
  const label = process.env.PARITY_CLAUDE_ACCOUNT;
  if (hub && label && (kind === "rate_limit" || HARD_FAILURES.has(kind))) {
    try {
      const now = Date.now();
      const reset = parseResetMs(
        [input.last_assistant_message, input.error_details, input.error_message].join(" "),
        now,
      );
      await report(hub, {
        label,
        event: kind === "rate_limit" ? "limited" : "failed",
        ...(reset ? { resetAt: new Date(reset).toISOString() } : {}),
      });
      tokenLabel = label;
      hubReported = true;
    } catch (e) {
      emit(parityDir, "account-report-failed", { label, reason: e.message });
    }
  }
}
// Hub configured but this session's account is unknown (nobody exported PARITY_CLAUDE_ACCOUNT): say
// so. A dead key or an empty balance then stops here, as it always did with no pool: nothing was
// reported, so a resumer would only probe the same failure.
if (hub && !hubReported && !process.env.PARITY_CLAUDE_ACCOUNT) {
  emit(parityDir, "account-unknown", {
    reason: "PARITY_HUB_URL is set but PARITY_CLAUDE_ACCOUNT is not: the hub cannot be told which account is spent",
  });
}
try {
  const dir = hubReported ? null : poolDir();
  const labels = poolLabels(dir);
  const kind = input.error ?? input.error_type;
  if (
    labels.length &&
    (kind === "rate_limit" || HARD_FAILURES.has(kind)) &&
    !conductorApplies(process.env, process.env.CONDUCTOR_SESSION_ID)
  ) {
    const label = currentLabel(dir, labels, process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.ANTHROPIC_API_KEY);
    if (label) {
      const now = Date.now();
      const text = [input.last_assistant_message, input.error_details, input.error_message].join(
        " ",
      );
      if (kind === "rate_limit")
        markLimited(dir, label, parseResetMs(text, now) ?? now + DEFAULT_WINDOW_MS);
      else tripAccount(dir, label, now);
      tokenLabel = label;
    }
  }
} catch {
  /* fail open: no pool behaviour, today's wait-and-probe */
}
// A dead key or an empty balance does not clear by waiting: with no other
// account to move to, a resumer would only probe the same failure for 8h.
if (HARD_FAILURES.has(input.error ?? input.error_type) && !tokenLabel) done();

// The halt is opened first so its id travels in paused.json to the resumer, which
// closes it. `resetAt` is only known when the message carries an unambiguous reset
// (see parseResetMs); absent, the halt says nothing rather than guess an hour.
let haltId;
try {
  const resetAt = parseResetMs(
    [input.last_assistant_message, input.error_details, input.error_message].join(" "),
    Date.now(),
  );
  haltId = startHalt(parityDir, "usage-limit", {
    detail: String(input.error ?? input.error_type ?? "limit"),
    resetAt: resetAt ?? undefined,
  });
} catch {
  /* fail open: no halt record, the pause still works */
}

try {
  const paused = {
    at: new Date().toISOString(),
    sessionId: input.session_id,
    conductorSessionId: process.env.CONDUCTOR_SESSION_ID,
    cwd: input.cwd || process.cwd(),
    // The pane the resumer types into, so it never starts a copy of a live chat.
    ...(process.env.TMUX_PANE ? { pane: process.env.TMUX_PANE } : {}),
    ...info,
    ...(tokenLabel ? { tokenLabel } : {}),
    ...(haltId ? { haltId } : {}),
  };
  // Ordering is by construction, not by timing: `paused` is on disk and in
  // events.jsonl BEFORE the resumer exists, so it cannot emit `token-switched`
  // or `resumed` ahead of it (`parity timeline` pairs the two to get a pause
  // duration; reversed, it goes negative). The write is atomic because the
  // resumer reads this file the moment it starts. And the pid is NOT written
  // back here: a second write after the spawn races the resumer's own
  // release() and could resurrect a pid long after it resumed. The resumer
  // records its own pid as its first act.
  writeJsonAtomic(pausedFile, paused);
  emit(parityDir, "paused", { ...info, phase: active.state.phase });
  const resumer = join(dirname(fileURLToPath(import.meta.url)), "resume-when-ready.mjs");
  const child = spawn(process.execPath, [resumer, pausedFile], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
} catch {
  /* fail open */
}
done();
