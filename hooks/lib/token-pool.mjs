// Opt-in account-token failover for the usage-limit pause/resume path.
//
// A pool is a directory of long-lived OAuth tokens, one file per label
// (`PARITY_CLAUDE_TOKEN_DIR`), plus an `active` symlink to the label new shells
// load. Unset, missing, or fewer than two usable token files: no pool, and
// on-limit / resume-when-ready behave exactly as they did before this existed.
//
// Token VALUES are read here and handed to a child's `env` by the caller. They
// are never returned inside anything that gets logged, emitted, or written:
// `.limits.json` and every event carry labels and timestamps only.

import {
  chmodSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const HOUR_MS = 60 * 60 * 1000;
// When the failure message carries no parseable reset time. Claude's rolling
// usage window is 5h, so that is the shortest a limited account can be assumed
// to stay limited. A weekly limit lasts longer: the cost of guessing short is
// one wasted probe-and-skip, the cost of guessing long is idling a usable
// account, so the shorter guess is the safe one.
export const DEFAULT_WINDOW_MS = 5 * HOUR_MS;

export const poolDir = (env = process.env) => env.PARITY_CLAUDE_TOKEN_DIR || null;

// A token file is one whitespace-free line. This is what keeps a README, a
// backup copy with a note in it, or an editor swap file out of the pool.
const looksLikeToken = (s) => /^\S{16,}$/.test(s);

const readToken = (dir, label) => readFileSync(join(dir, label), "utf8").trim();

export function listLabels(dir) {
  try {
    return readdirSync(dir)
      .filter((n) => !n.startsWith(".") && n !== "active")
      .filter((n) => {
        try {
          // lstat: a symlink (`active`, or an alias) is not a token file
          if (!lstatSync(join(dir, n)).isFile()) return false;
          return looksLikeToken(readToken(dir, n));
        } catch {
          return false;
        }
      })
      .sort();
  } catch {
    return [];
  }
}

// A pool needs two accounts: with one there is nothing to switch to.
export const poolLabels = (dir) => {
  if (!dir) return [];
  const labels = listLabels(dir);
  return labels.length >= 2 ? labels : [];
};

export const tokenOf = (dir, label) => readToken(dir, label);

// Which label is this process running as? The env token wins over the symlink:
// the `active` link says what NEW shells load, not what this session started
// with. Unknown (`null`) is a real answer; the caller must not guess.
export function currentLabel(dir, labels, envToken) {
  if (envToken) return labels.find((l) => readToken(dir, l) === envToken) ?? null;
  try {
    const target = readlinkSync(join(dir, "active"));
    return labels.includes(target) ? target : null;
  } catch {
    return null;
  }
}

// Reset time in ms, or null. Only the two shapes that are unambiguous: epoch
// seconds after a `|` (the older "usage limit reached|1760000000") and an ISO
// timestamp. "resets 3pm (America/Sao_Paulo)" is NOT parsed: it needs a
// timezone database and the wording shifts between versions; it falls to the
// conservative window instead of a wrong hour.
export function parseResetMs(text, now) {
  if (!text) return null;
  const epoch = /\|(\d{10})\b/.exec(text);
  const iso = /\b\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:?\d\d)\b/.exec(text);
  const ms = epoch ? Number(epoch[1]) * 1000 : iso ? Date.parse(iso[0]) : Number.NaN;
  return Number.isFinite(ms) && ms > now ? ms : null;
}

const limitsFile = (dir) => join(dir, ".limits.json");

export function readLimits(dir) {
  try {
    const j = JSON.parse(readFileSync(limitsFile(dir), "utf8"));
    return { limited: j.limited ?? {}, switches: j.switches ?? [], trips: j.trips ?? {} };
  } catch {
    return { limited: {}, switches: [], trips: {} };
  }
}

// ponytail: read-modify-write without a lock. The hook and the resumer touch
// this file seconds apart at most; add a lockfile if two runs ever share a pool.
function writeLimits(dir, limits) {
  const tmp = join(dir, `.limits.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(limits, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, limitsFile(dir));
}

// A label whose token was replaced (or that was removed) starts clean: the block and the trip
// belonged to the old credential.
export function clearLimit(dir, label) {
  const l = readLimits(dir);
  delete l.limited[label];
  delete l.trips[label];
  writeLimits(dir, l);
}

export function markLimited(dir, label, untilMs) {
  const l = readLimits(dir);
  l.limited[label] = new Date(untilMs).toISOString();
  writeLimits(dir, l);
}

// Circuit breaker for failures that are about the ACCOUNT, not the moment: no
// credit left, a revoked or invalid token. Retrying such an account fails the
// same way every time, so the first failure trips it, and because the trip is
// written to `.limits.json` (the one file every session in the pool reads) the
// next session skips it without paying for its own failure. A trip is an entry
// in `limited`, which is all `decide` needs. The cooldown steps 1m -> 5m -> 30m
// by trip count: a key that was rotated comes back in a minute, one that stays
// broken stops being probed every round.
const MIN_MS = 60 * 1000;
export const TRIP_LADDER_MS = [MIN_MS, 5 * MIN_MS, 30 * MIN_MS];

// The StopFailure `error` kinds that say the account itself is unusable.
// `rate_limit` is not one: it carries its own reset time (markLimited).
export const HARD_FAILURES = new Set(["authentication_failed", "billing_error"]);

export function tripAccount(dir, label, now) {
  const l = readLimits(dir);
  const prev = l.trips[label];
  // ponytail: no success signal reaches this file, so the ladder resets on time
  // instead: a trip more than an hour after the last one starts over at 1m.
  const n = prev && now - Date.parse(prev.at) < HOUR_MS ? prev.n + 1 : 1;
  const until = now + TRIP_LADDER_MS[Math.min(n, TRIP_LADDER_MS.length) - 1];
  l.trips[label] = { n, at: new Date(now).toISOString() };
  // Never shorten a longer block already there (a usage limit's 5h window).
  l.limited[label] = new Date(
    Math.max(until, Date.parse(l.limited[label] ?? "") || 0),
  ).toISOString();
  writeLimits(dir, l);
  return until;
}

export function recordSwitch(dir, now) {
  const l = readLimits(dir);
  l.switches = [
    ...l.switches.filter((t) => now - Date.parse(t) < HOUR_MS),
    new Date(now).toISOString(),
  ];
  writeLimits(dir, l);
}

// Pure decision. `limits` is readLimits() output.
//   {to, switched}  use `to` (switched = it differs from `current`)
//   {wait: ms}      nothing usable: sleep until this instant (earliest reset,
//                   or when the switch cap lifts)
// A label marked limited is not chosen before its reset time, which is what
// stops two limited accounts from handing the session back and forth. The cap
// (one switch per label per hour) is the backstop for a reset time that lied.
export function decide({ labels, limits, current, now }) {
  const until = (l) => Date.parse(limits.limited[l] ?? "") || 0;
  const free = (l) => until(l) <= now;
  const recent = limits.switches.map(Date.parse).filter((t) => now - t < HOUR_MS);
  const i = Math.max(labels.indexOf(current), 0);
  // name order, starting after the current label, the current one last
  const order = [...labels.slice(i + 1), ...labels.slice(0, i + 1)];
  const to = order.find(free);
  if (to === undefined) return { wait: Math.min(...labels.map(until)) };
  const switched = to !== current;
  if (switched && recent.length >= labels.length) return { wait: Math.min(...recent) + HOUR_MS };
  return { to, switched };
}

// Atomic: a symlink created beside `active`, then renamed over it, so a shell
// starting mid-switch sees the old label or the new one, never a missing link.
export function repoint(dir, label) {
  const tmp = join(dir, `.active.${process.pid}.tmp`);
  symlinkSync(label, tmp);
  renameSync(tmp, join(dir, "active"));
}
