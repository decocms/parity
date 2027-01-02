// Account metadata and selection for the Claude token pool (see token-pool.mjs).
//
// The pool is a directory of token files. This module adds what the files cannot say: the
// plan of each account, whether it is parked, when it may be used and for which role/model,
// and a usage ESTIMATE. All of it lives in `<poolDir>/.accounts.json`, which has NO secrets.
// A token value never passes through this file's data structures except in `writeToken`,
// which writes it and returns nothing.
//
// The pure half (selectAccount, inWindow, estimate, normalizeMeta) takes `now` and the data
// it judges as arguments, so a test pins every rule. With no metadata every rule is
// off and selectAccount picks exactly what token-pool's `decide` picks.
//
// What is exact and what is not: the limits (`.limits.json`) are observed events. The usage
// is only what parity recorded itself (llm-usage.jsonl lines carrying an `account` label);
// Anthropic does not expose the quota of a setup-token account, so every percentage and
// "time to limit" here is an estimate against the nominal allowances below.

import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const HOUR_MS = 60 * 60 * 1000;
export const FIVE_HOURS_MS = 5 * HOUR_MS;
export const WEEK_MS = 7 * 24 * HOUR_MS;

export const PLANS = ["pro", "max5x", "max20x", "team", "api", "other"];
export const TIERS = ["haiku", "sonnet", "opus"];
export const ORCHESTRATOR = "orchestrator";
// How the credential reached the hub. Display only: the env a token goes into is decided by its
// prefix (credentialEnv), so a hand-written file with no source still lands in the right variable.
export const SOURCES = ["login", "token", "apiKey", "import"];

// Nominal allowances in parity-recorded tokens (input + output + cache writes) per rolling 5h
// and per rolling week. They are a RELATIVE scale (Max 5x = 5x Pro, Max 20x = 20x Pro, Team
// standard seat = Pro), not Anthropic's numbers, which are not published as tokens and change.
// Calibrate them in `.accounts.json` -> `allowances`; `null` = no estimate (API billing has
// no window, `other` is unknown).
export const DEFAULT_ALLOWANCES = {
  pro: { fiveHour: 1_000_000, week: 10_000_000 },
  max5x: { fiveHour: 5_000_000, week: 50_000_000 },
  max20x: { fiveHour: 20_000_000, week: 200_000_000 },
  team: { fiveHour: 1_000_000, week: 10_000_000 },
  api: null,
  other: null,
};

export const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const TOKEN_RE = /^\S{16,}$/;
const HHMM = /^(\d\d):(\d\d)$/;

export const metaFile = (dir) => join(dir, ".accounts.json");
export const hasMeta = (dir) => Boolean(dir) && existsSync(metaFile(dir));

const minutesOf = (s) => {
  const m = HHMM.exec(s ?? "");
  if (!m) return null;
  const v = Number(m[1]) * 60 + Number(m[2]);
  return Number(m[2]) < 60 && v <= 24 * 60 ? v : null;
};

const validZone = (tz) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return typeof tz === "string" && tz.length > 0;
  } catch {
    return false;
  }
};

// `from == to` is refused (empty or all day is ambiguous: omit the window for "always").
// `from > to` is an overnight window. Days are 0 (Sunday) to 6, the day the window STARTS.
export function normalizeWindow(w) {
  if (!w || typeof w !== "object") return null;
  const days = Array.isArray(w.days)
    ? [...new Set(w.days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort()
    : [];
  const from = minutesOf(w.from);
  const to = minutesOf(w.to);
  if (!days.length || from === null || to === null || from === to || from >= 24 * 60) return null;
  if (!validZone(w.tz)) return null;
  return { days, from: w.from, to: w.to, tz: w.tz };
}

const strList = (v, allowed) => {
  if (!Array.isArray(v)) return [];
  const out = [
    ...new Set(v.filter((x) => typeof x === "string" && /^[\w.-]{1,40}$/.test(x)).map((x) => x.toLowerCase())),
  ];
  return allowed ? out.filter((x) => allowed.includes(x)) : out;
};

const allowanceOf = (v) =>
  v === null
    ? null
    : v && Number.isFinite(v.fiveHour) && Number.isFinite(v.week) && v.fiveHour > 0 && v.week > 0
      ? { fiveHour: v.fiveHour, week: v.week }
      : undefined;

const isoOf = (v) => typeof v === "string" && Number.isFinite(Date.parse(v));
// A cap is the share (1-100) of the 5h / weekly allowance an account may spend; 100 = no cap, so
// it is not stored.
const pctOf = (v) => (Number.isInteger(v) && v >= 1 && v < 100 ? v : undefined);

// Whatever is in the file, the result is well formed: a hand edit with a bad window or an
// unknown plan loses that field, it does not take the pool down.
export function normalizeMeta(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const marginPct = Number.isFinite(r.marginPct) ? Math.min(Math.max(r.marginPct, 0), 100) : 0;
  const allowances = {};
  for (const p of PLANS) {
    const a = allowanceOf(r.allowances?.[p]);
    if (a !== undefined) allowances[p] = a;
  }
  const accounts = {};
  for (const [label, a] of Object.entries(r.accounts ?? {})) {
    if (!LABEL_RE.test(label) || !a || typeof a !== "object") continue;
    const window = normalizeWindow(a.window);
    accounts[label] = {
      type: PLANS.includes(a.type) ? a.type : "other",
      parked: a.parked === true,
      ...(window ? { window } : {}),
      roles: strList(a.roles),
      models: strList(a.models),
      ...(SOURCES.includes(a.source) ? { source: a.source } : {}),
      ...(isoOf(a.addedAt) ? { addedAt: a.addedAt } : {}),
      ...(isoOf(a.expiresAt) ? { expiresAt: a.expiresAt } : {}),
      ...(pctOf(a.cap5h) ? { cap5h: pctOf(a.cap5h) } : {}),
      ...(pctOf(a.capWeek) ? { capWeek: pctOf(a.capWeek) } : {}),
      ...(Number.isFinite(a.brlMonth) && a.brlMonth > 0 ? { brlMonth: a.brlMonth } : {}),
    };
  }
  return { version: 1, marginPct, allowances, accounts };
}

export function readMeta(dir) {
  try {
    return normalizeMeta(JSON.parse(readFileSync(metaFile(dir), "utf8")));
  } catch {
    return normalizeMeta({});
  }
}

// ponytail: read-modify-write with no lock, like .limits.json; the writers are the hub (one
// admin at a time) and a hand edit.
export function writeMeta(dir, meta) {
  const tmp = join(dir, `.accounts.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(normalizeMeta(meta), null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, metaFile(dir));
}

export const allowanceFor = (meta, type) => {
  const o = meta?.allowances?.[type];
  return o !== undefined ? o : (DEFAULT_ALLOWANCES[type] ?? null);
};

// ---- time windows --------------------------------------------------------------------------

const zoneFormats = new Map();
function localDayMinute(ms, tz) {
  let f = zoneFormats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    zoneFormats.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(ms).map((x) => [x.type, x.value]));
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday);
  return { day, minute: Number(p.hour) * 60 + Number(p.minute) };
}

// No window = always open. [from, to) in the window's timezone; an overnight window
// (from > to) belongs to the day it starts: Mon 22:00-06:00 covers Tue 05:59.
export function inWindow(window, now) {
  if (!window) return true;
  const { day, minute } = localDayMinute(now, window.tz);
  const from = minutesOf(window.from);
  const to = minutesOf(window.to);
  if (from < to) return window.days.includes(day) && minute >= from && minute < to;
  return (
    (window.days.includes(day) && minute >= from) ||
    (window.days.includes((day + 6) % 7) && minute < to)
  );
}

// First instant at or after `from` when the window is open, or null (a week scan, minute
// resolution; a valid window opens within 7 days).
export function nextOpen(window, from) {
  if (!window || inWindow(window, from)) return from;
  const start = from - (from % 60_000) + 60_000;
  for (let t = start; t <= from + WEEK_MS + 60_000; t += 60_000) if (inWindow(window, t)) return t;
  return null;
}

// ---- eligibility and selection -------------------------------------------------------------

export const tierOf = (model) => {
  const m = String(model ?? "").toLowerCase();
  return TIERS.find((t) => m.includes(t)) ?? (m || null);
};

// `request` is where parity is about to start a process: { role, model }. An unknown role is
// "other"; an unknown model never satisfies a model restriction.
export function allowedFor(account, request = {}) {
  if (account.roles?.length && !account.roles.includes(String(request.role ?? "other").toLowerCase()))
    return "role";
  if (account.models?.length && !account.models.includes(tierOf(request.model))) return "model";
  return null;
}

const tokensOf = (l) =>
  (Number(l.input) || 0) + (Number(l.output) || 0) + (Number(l.cacheWrite) || 0);

// Usage lines of one account, as the estimate and the margin read them.
export function usageByAccount(lines, now) {
  const by = {};
  let unattributed = 0;
  for (const l of lines) {
    const ts = Date.parse(l?.ts);
    if (!Number.isFinite(ts) || ts > now) continue;
    if (typeof l.account !== "string") {
      if (now - ts < WEEK_MS) unattributed += tokensOf(l);
      continue;
    }
    by[l.account] ??= [];
    by[l.account].push({ ts, tokens: tokensOf(l) });
  }
  return { by, unattributed };
}

const sum = (rows, now, span) =>
  rows.reduce((a, r) => (now - r.ts < span ? a + r.tokens : a), 0);

// The estimate of one account. Not a measurement: see the header.
export function estimate({ type, meta, rows = [], limitedUntil = 0, now }) {
  const allowance = allowanceFor(meta, type);
  const used5h = sum(rows, now, FIVE_HOURS_MS);
  const usedWeek = sum(rows, now, WEEK_MS);
  const ratePerHour = sum(rows, now, HOUR_MS);
  const out = {
    estimated: true,
    used5h,
    usedWeek,
    allowance,
    pct5h: allowance ? used5h / allowance.fiveHour : null,
    pctWeek: allowance ? usedWeek / allowance.week : null,
    etaMs: null,
    basis: "no-allowance",
  };
  if (limitedUntil > now) return { ...out, etaMs: 0, basis: "limited" };
  if (!allowance) return out;
  const remaining = Math.min(allowance.fiveHour - used5h, allowance.week - usedWeek);
  if (remaining <= 0) return { ...out, etaMs: 0, basis: "over-allowance" };
  if (!ratePerHour) return { ...out, basis: "no-recent-use" };
  return { ...out, etaMs: Math.round((remaining / ratePerHour) * HOUR_MS), basis: "recent-rate" };
}

// Is this account inside `marginPct` of its nominal allowance? Off at 0 and for accounts
// with no allowance, so the default never moves anyone off an account.
const nearLimit = (e, marginPct) =>
  marginPct > 0 && e.allowance
    ? Math.max(e.pct5h, e.pctWeek) >= 1 - marginPct / 100
    : false;

// Anthropic's own reading of a window (0-1), or null without one. A reading whose window has reset since is a new
// window with nothing known used; before that, an old one is still a floor: use only grows until the reset.
const readShare = (w, now) => (!w ? null : Date.parse(w.resetAt ?? "") <= now ? 0 : w.pct);

// Why `label` cannot be used right now, or null. Order: parked, role, model, limited, window.
// `live` is what the last check of the account read ({ h5, d7 }); with it the caps judge the whole account, whoever
// used it, and without it the estimate. `meta.marginPct` stops it that much before the real limit, on a reading only:
// where there is none (the machine's pool), `selectAccount` avoids the account by the estimate instead.
export function whyNot({ label, meta, limits, now, request, rows, live }) {
  const a = meta?.accounts?.[label];
  if (a) {
    if (a.parked) return "parked";
    // An imported credential is short-lived and the hub cannot renew it: past its expiry it is dead.
    if (a.expiresAt && Date.parse(a.expiresAt) <= now) return "expired";
    const r = allowedFor(a, request);
    if (r) return r;
  }
  if ((Date.parse(limits?.limited?.[label] ?? "") || 0) > now) return "limited";
  if (a?.window && !inWindow(a.window, now)) return "outside-window";
  // With no reading, caps judge the ESTIMATE (see the header), which stops late when others use the account.
  const top = 100 - (meta?.marginPct ?? 0);
  if (a && (a.cap5h || a.capWeek || (live && top < 100))) {
    const e = estimate({ type: a.type, meta, rows, now });
    // The stricter of the account's own cap and the margin is the one that stops it, and the one named.
    const over = (w, guess, cap = 100) => {
      const read = readShare(w, now);
      if (cap <= top) return cap < 100 && (read ?? (e.allowance ? guess : 0)) >= cap / 100 && "cap";
      return read !== null && read >= top / 100 && "margin";
    };
    // The week first: an account over both is back only when its week is, not at the next 5h reset.
    const week = over(live?.d7, e.pctWeek, a.capWeek);
    if (week) return `${week}-week`;
    const session = over(live?.h5, e.pct5h, a.cap5h);
    if (session) return `${session}-5h`;
  }
  return null;
}

// ponytail: a capped account is rechecked on this interval instead of computing when its oldest
// usage row rolls out of the window; compute that if 15 min of idling ever matters.
export const CAP_RECHECK_MS = 15 * 60 * 1000;
export const hasCaps = (meta) => Object.values(meta?.accounts ?? {}).some((a) => a.cap5h || a.capWeek);

// When an account passed over for `reason` may serve again (ms); Infinity = not by waiting.
export function backAt({ label, reason, meta, limits, now, live }) {
  if (["parked", "expired", "role", "model"].includes(reason)) return Number.POSITIVE_INFINITY;
  if (/^(cap|margin)-/.test(reason)) {
    const reset = Date.parse((reason.endsWith("-5h") ? live?.h5 : live?.d7)?.resetAt ?? "");
    return reset > now ? reset : now + CAP_RECHECK_MS;
  }
  const t = Math.max(Date.parse(limits?.limited?.[label] ?? "") || 0, now);
  const a = meta?.accounts?.[label];
  return (a?.window ? nextOpen(a.window, t) : t) ?? Number.POSITIVE_INFINITY;
}

// The env a leased credential goes into: an API key and an OAuth token are different variables,
// and the other one is unset so an inherited value cannot win over the leased one.
export const credentialEnv = (token) =>
  token.startsWith("sk-ant-api")
    ? { ANTHROPIC_API_KEY: token, CLAUDE_CODE_OAUTH_TOKEN: undefined }
    : { CLAUDE_CODE_OAUTH_TOKEN: token, ANTHROPIC_API_KEY: undefined };

// Pure. Returns
//   { to, switched }                use `to`
//   { wait, earliestAt, reasons }   none now; `wait` is the instant (ms) the first account
//                                   comes back (limit lifts, window opens, switch cap lifts)
//   { none: true, reasons }         none now and nothing will bring one back by waiting
//                                   (all parked, or no account allowed for this role/model)
// `reasons` is { label: why } and never names a token. With `meta` null every rule is off
// and the choice is token-pool's `decide`. `keepCurrent` keeps the current account while it
// is eligible (a new process); without it the current account comes last (the one that
// just hit its limit). An account inside `meta.marginPct` of its estimated allowance is
// used only when no other is eligible.
export function selectAccount({
  labels,
  limits,
  current,
  now,
  meta = null,
  request = {},
  usageRows = {},
  switches,
  keepCurrent = false,
}) {
  const recent = (switches ?? limits?.switches ?? []).map(Date.parse).filter((t) => now - t < HOUR_MS);
  const i = Math.max(labels.indexOf(current), 0);
  const order = keepCurrent
    ? labels.includes(current)
      ? [...labels.slice(i), ...labels.slice(0, i)]
      : labels
    : [...labels.slice(i + 1), ...labels.slice(0, i + 1)];
  const reasons = Object.fromEntries(
    labels.map((l) => [l, whyNot({ label: l, meta, limits, now, request, rows: usageRows[l] })]),
  );
  const usable = order.filter((l) => reasons[l] === null);
  const near = (l) => {
    const a = meta?.accounts?.[l];
    return Boolean(
      meta && a && nearLimit(estimate({ type: a.type, meta, rows: usageRows[l], now }), meta.marginPct),
    );
  };
  const to = usable.find((l) => !near(l)) ?? usable[0];
  if (to !== undefined) {
    const switched = to !== current;
    if (switched && recent.length >= labels.length) {
      const wait = Math.min(...recent) + HOUR_MS;
      return { wait, earliestAt: new Date(wait).toISOString(), reasons };
    }
    return { to, switched };
  }
  const wait = Math.min(...labels.map((l) => backAt({ label: l, reason: reasons[l], meta, limits, now })));
  return Number.isFinite(wait)
    ? { wait, earliestAt: new Date(wait).toISOString(), reasons }
    : { none: true, reasons };
}

// ---- token files (write-only) and the active link ------------------------------------------

export const validLabel = (label) =>
  typeof label === "string" && LABEL_RE.test(label) && label !== "active";
export const validToken = (t) => typeof t === "string" && TOKEN_RE.test(t.trim());

const tokenPath = (dir, label) => join(dir, label);

// tmp + rename, 0600 from the first byte: a reader never sees a half-written or readable file.
export function writeToken(dir, label, token) {
  const tmp = join(dir, `.token.${process.pid}.tmp`);
  writeFileSync(tmp, `${token.trim()}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, tokenPath(dir, label));
}

export const tokenFileExists = (dir, label) => {
  try {
    return lstatSync(tokenPath(dir, label)).isFile();
  } catch {
    return false;
  }
};

export function activeLabel(dir) {
  try {
    return readlinkSync(join(dir, "active"));
  } catch {
    return null;
  }
}

// Removes the token file. If `active` pointed at it, it moves to `next` (or goes away).
export function removeToken(dir, label, next) {
  unlinkSync(tokenPath(dir, label));
  if (activeLabel(dir) !== label) return;
  const link = join(dir, "active");
  unlinkSync(link);
  if (next) {
    const tmp = join(dir, `.active.${process.pid}.tmp`);
    symlinkSync(next, tmp);
    renameSync(tmp, link);
  }
}
