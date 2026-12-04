import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { uptime } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import chalk from "chalk";
import { emitEvent } from "../events.ts";
import { launchQueueSync } from "../hub/queue-sync-launch.ts";
import { runningAgents } from "../hub/data.ts";
import { expiredClaims, loadPlan } from "../migrate/plan.ts";
import { readDiskCache, syncDue } from "../hub/pr-state.ts";
import {
  type HaltReason,
  isProgress,
  closeReasons,
  endHalt,
  haltIntervals,
  openHalts,
  readEvents,
  recordClosedHalt,
  settleWaitingOwner,
  startHalt,
} from "../halts.ts";

/**
 * `parity watch --dir <target>/.parity [--target <dir>] [--tmux <session>] [--json] [--boot]`
 *
 * The outside observer. A stopped orchestrator writes nothing, so everything
 * about WHY it stopped has to be recorded by something that is not it: cron,
 * every minute and once at boot. One call is one idempotent step decided from
 * what is on disk (`events.jsonl`, `migration.json`, `.parity/watch.json`), so
 * running it twice in a minute, or after a missed minute, cannot double-count.
 *
 *   live session  -> `heartbeat` (at most one a minute); "Not logged in" on the
 *                    pane -> `auth` halt; otherwise heartbeat resumed -> crash,
 *                    auth and unknown halts end
 *   no session    -> `crash` halt, unless a usage-limit / owner wait explains it
 *   after a boot  -> `machine-up {downSince}` + a closed `machine-down` halt
 *   gap > 5 min   -> a closed `unknown` halt, unless a halt already covers it
 */

export interface WatchDeps {
  /** True/false = a `claude` process runs in the target; null = this OS cannot tell. */
  live(target: string): boolean | null;
  /** The tmux pane text, or null when there is none to read. */
  pane(session: string): string | null;
  uptimeMs(): number;
  now(): number;
  /** Start a detached `parity queue sync` (lock-guarded); absent = never sync from this step. */
  launchSync?(dir: string): boolean;
  /** Start the restart command detached; returns an error message, or null when it was started. Absent = never restart from this step. */
  restart?(job: RestartJob): string | null;
}

export interface RestartJob {
  cmd: string;
  cwd: string;
  attempt: number;
  /** Where the command's output and exit code land. */
  logPath: string;
  /** The wrapper appends `session-restart-exit` here when the command ends. */
  eventsPath: string;
}

export interface WatchOptions {
  dir: string;
  target?: string;
  tmux?: string;
  json?: boolean;
  boot?: boolean;
  /**
   * Absolute path of the command that restarts the session. CLI only, opt-in: never read from
   * `watch.json`, which the session's own agents can write, while this runs from cron outside
   * Claude's permission model.
   */
  restartCmd?: string;
  /** Minutes a crash halt must be open before restarting (default 5). */
  restartAfter?: number | string;
}

export interface WatchResult {
  live: boolean | null;
  heartbeat: boolean;
  opened: string[];
  closed: string[];
  notes: string[];
}

/** Agents in flight and no progress event for this long: the run is stuck, whatever the heartbeats say. */
export const STUCK_MS = 20 * 60 * 1000;

/** Gap between heartbeats that no halt explains, past which it is recorded as `unknown`. */
export const GAP_MS = 5 * 60 * 1000;
// Cron lands a few seconds either side of the minute; 55 s keeps "one a minute" without skipping a beat to jitter.
const HEARTBEAT_EVERY_MS = 55 * 1000;
/** Halts that already explain "no session": do not stack a crash on top of them. */
export const EXPLAINS_ABSENCE = ["usage-limit", "waiting-owner", "ci"];
const LIMIT_SCREEN = /usage limit reached|limit resets/i;
const AUTH_ERROR = /not logged in|please run \/login|invalid api key|oauth token/i;

interface WatchFile {
  lastHeartbeat?: number;
  bootAt?: number;
}

const realDeps: WatchDeps = {
  live: liveSession,
  pane: (session) => {
    const r = spawnSync("tmux", ["capture-pane", "-pt", session], {
      encoding: "utf8",
      timeout: 5000,
    });
    return r.status === 0 ? r.stdout : null;
  },
  uptimeMs: () => uptime() * 1000,
  now: () => Date.now(),
  launchSync: (dir) => launchQueueSync(dir),
  restart: startRestart,
};

/** First retry waits this long after the previous attempt; doubles per attempt in the window. */
export const RESTART_BACKOFF_MS = 15 * 60 * 1000;
/** Attempts inside the window before watch stops and says so. */
export const RESTART_MAX_ATTEMPTS = 4;
/** Attempts are counted across halts over this long: a session that dies again is the same outage. */
const RESTART_WINDOW_MS = 2 * 60 * 60 * 1000;
/** A restarted session must keep heartbeating this long after the attempt to clear the count (and, still down, to be called failed). */
const RESTART_STABLE_MS = 10 * 60 * 1000;
const RESTART_LOCK_STALE_MS = 10 * 60 * 1000;
const RESTART_AFTER_MIN = 5;
export const RESTART_GAVE_UP = "restart gave up";

/** The queue catches up with GitHub at least this often, whether or not the orchestrator's Stop ever fires. */
export const SYNC_EVERY_MS = 5 * 60 * 1000;

const under = (cwd: string, target: string) => cwd === target || cwd.startsWith(`${target}/`);

function liveSession(target: string): boolean | null {
  if (process.platform === "linux") {
    let pids: string[];
    try {
      pids = readdirSync("/proc").filter((p) => /^\d+$/.test(p));
    } catch {
      return null;
    }
    for (const pid of pids) {
      try {
        const comm = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
        const argv0 = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[0] ?? "";
        if (comm !== "claude" && !/(^|\/)claude$/.test(argv0)) continue;
        if (under(readlinkSync(`/proc/${pid}/cwd`), target)) return true;
      } catch {
        /* process exited, or not ours to read */
      }
    }
    return false;
  }
  // ponytail: macOS via lsof (cwd of every `claude`); other OSes skip with a note.
  if (process.platform === "darwin") {
    const r = spawnSync("lsof", ["-a", "-c", "claude", "-d", "cwd", "-Fn"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    if (r.error) return null;
    return r.stdout
      .split("\n")
      .filter((l) => l.startsWith("n"))
      .some((l) => under(l.slice(1), target));
  }
  return null;
}

/**
 * Runs the command in a small detached node wrapper, so cron does not wait for it yet its exit code
 * is not lost: output goes to the log, and the exit lands there and in events.jsonl. No shell: the
 * path is executed as is, with no arguments.
 */
const WRAPPER = `const fs=require("fs"),e=process.env;
const fd=fs.openSync(e.R_LOG,"w");
let done=false;
const end=(code,why)=>{if(done)return;done=true;let t="";
try{t=fs.readFileSync(e.R_LOG,"utf8").slice(-4000)}catch{}
fs.writeFileSync(e.R_LOG,"exit "+code+(why?" ("+why+")":"")+"\\n"+t);
fs.appendFileSync(e.R_EVENTS,JSON.stringify({ts:new Date().toISOString(),type:"session-restart-exit",by:"watch",attempt:+e.R_N,exit:code,logPath:e.R_LOG})+"\\n");
process.exit(0)};
const c=require("child_process").spawn(e.R_CMD,[],{stdio:["ignore",fd,fd]});
c.on("error",(x)=>end(-1,x.message));
c.on("exit",(code,sig)=>end(code===null?-1:code,sig||""));`;

export function startRestart(job: RestartJob): string | null {
  if (!isAbsolute(job.cmd)) return `restart command must be an absolute path: ${job.cmd}`;
  try {
    accessSync(job.cmd, constants.X_OK);
    mkdirSync(dirname(job.logPath), { recursive: true });
    closeSync(openSync(job.logPath, "w"));
  } catch (e) {
    return `restart command not runnable: ${(e as Error).message}`;
  }
  const env = { ...process.env, R_CMD: job.cmd, R_LOG: job.logPath, R_EVENTS: job.eventsPath, R_N: String(job.attempt) };
  const c = spawn(process.execPath, ["-e", WRAPPER], { cwd: job.cwd, env, detached: true, stdio: "ignore" });
  c.on("error", () => {}); // the watcher must not die with it; the attempt is already recorded
  c.unref();
  return null;
}

/** Restart attempts still counted at `now`: inside the window, and not cleared by a session that then stayed up. */
function restartAttempts(log: { ts: string; type: string }[], now: number): { n: number; last: number } {
  let n = 0;
  let last = 0;
  for (const e of log) {
    const t = Date.parse(e.ts);
    if (!(t >= now - RESTART_WINDOW_MS)) continue;
    if (e.type === "session-restart") {
      n++;
      last = t;
    } else if (e.type === "heartbeat" && n && t - last >= RESTART_STABLE_MS) n = 0;
  }
  return { n, last };
}

// One lock around read-check-spawn-emit: cron and @reboot can overlap, and two steps that both
// read "no attempt yet" would start two sessions.
function withRestartLock(dir: string, now: number, fn: () => void): boolean {
  const lock = join(dir, "watch-restart.lock");
  const take = () => writeFileSync(lock, JSON.stringify({ pid: process.pid, ts: now }), { flag: "wx" });
  try {
    take();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") return false;
    let ts = 0;
    try {
      ts = Number(JSON.parse(readFileSync(lock, "utf8")).ts) || 0;
    } catch {}
    if (now - ts < RESTART_LOCK_STALE_MS) return false;
    try {
      unlinkSync(lock);
      take();
    } catch {
      return false;
    }
  }
  try {
    fn();
  } finally {
    try {
      unlinkSync(lock);
    } catch {}
  }
  return true;
}

/**
 * Opt-in restart of a dead session. Attempts are counted from the log over a rolling window and
 * across halts: a session that lives one tick and dies again must not reset the count, so it takes
 * RESTART_STABLE_MS of heartbeats after an attempt to clear it.
 */
function tryRestart(
  c: { dir: string; target: string; now: number; cmd: string; afterMin: number; deps: WatchDeps; res: WatchResult },
): void {
  const { dir, now, res } = c;
  if (!c.deps.restart) return;
  const ran = withRestartLock(dir, now, () => {
    const log = readEvents(dir);
    const halts = openHalts(log);
    // frozen is the operator's hand on the brake; the others stop the run on purpose.
    if (existsSync(join(dir, "frozen")) || halts.some((h) => EXPLAINS_ABSENCE.includes(h.reason))) return;
    const crash = halts.find((h) => h.reason === "crash");
    if (!crash || crash.detail === RESTART_GAVE_UP) return;
    if (now - crash.startMs < c.afterMin * 60_000) return;
    const { n, last } = restartAttempts(log, now);
    if (n >= RESTART_MAX_ATTEMPTS) {
      // The last attempt had its stable window and the session is still down: no reason to wait longer.
      if (now - last < RESTART_STABLE_MS) return;
      endHalt(dir, crash, RESTART_GAVE_UP, now);
      startHalt(dir, "crash", { detail: RESTART_GAVE_UP, since: crash.startMs });
      res.closed.push("crash");
      res.opened.push("crash");
      res.notes.push("restart gave up");
      return;
    }
    if (n && now - last < RESTART_BACKOFF_MS * 2 ** (n - 1)) return;
    const total = log.filter((e) => e.type === "session-restart").length + 1;
    const logPath = join(dir, "jobs", `restart-${total}.log`);
    const error = c.deps.restart?.({
      cmd: c.cmd,
      cwd: c.target,
      attempt: n + 1,
      logPath,
      eventsPath: join(dir, "events.jsonl"),
    });
    emitEvent(dir, "session-restart", { by: "watch", attempt: n + 1, logPath, ...(error ? { error } : {}) });
    res.notes.push(error ? `session restart ${n + 1} failed: ${error}` : `session restart ${n + 1} started`);
  });
  if (!ran) res.notes.push("restart skipped: another watch step holds the restart lock");
}

const readWatch = (file: string): WatchFile => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as WatchFile;
  } catch {
    return {};
  }
};

export function watchStep(opts: WatchOptions, deps: WatchDeps = realDeps): WatchResult {
  const dir = resolve(opts.dir);
  const target = resolve(opts.target ?? dirname(dir));
  const now = deps.now();
  const watchFile = join(dir, "watch.json");
  const w = readWatch(watchFile);
  const res: WatchResult = { live: null, heartbeat: false, opened: [], closed: [], notes: [] };
  const note = (s: string) => res.notes.push(s);

  let phase: string | undefined;
  try {
    phase = JSON.parse(readFileSync(join(dir, "migration.json"), "utf8")).phase;
  } catch {
    note("no migration.json: cannot tell a crash from a finished run");
  }

  const open = (reason: HaltReason, detail?: string, since?: number) => {
    if (openHalts(readEvents(dir)).some((h) => h.reason === reason)) return;
    startHalt(dir, reason, { detail, since });
    res.opened.push(reason);
  };
  const close = (reasons: string[], detail?: string) =>
    res.closed.push(...closeReasons(dir, reasons, detail));

  // A resumer that died with the machine leaves its usage-limit halt open forever.
  // paused.json with no pid yet is the hook-to-resumer handoff (milliseconds), not death.
  const paused = (() => {
    try {
      return JSON.parse(readFileSync(join(dir, "paused.json"), "utf8")) as {
        pid?: number;
        at?: string;
      };
    } catch {
      return null;
    }
  })();
  const resumerAlive = (() => {
    if (!paused) return false;
    if (!paused.pid) return now - (Date.parse(paused.at ?? "") || 0) < 2 * 60_000;
    try {
      process.kill(paused.pid, 0);
      return true;
    } catch {
      return false;
    }
  })();
  // A usage-limit halt is closed by evidence the run MOVED, never by the resumer's absence: the
  // resumer is optional (no token dir in the session env), and Claude Code resumes by itself at
  // the reset. Closing on "resumer gone" cut a 31 min stall to 10 in `parity time`.
  const events0 = readEvents(dir);
  for (const h of openHalts(events0).filter((x) => x.reason === "usage-limit")) {
    const p = events0.slice(h.idx + 1).find(isProgress);
    if (p) {
      endHalt(dir, h, "run moved", Date.parse(p.ts));
      res.closed.push("usage-limit");
      continue;
    }
    if (resumerAlive) continue;
    const resetMs = Date.parse(h.resetAt ?? "");
    const paneText = opts.tmux ? deps.pane(opts.tmux) : null;
    if (paneText !== null && LIMIT_SCREEN.test(paneText)) {
      note("usage limit still on screen: halt kept open");
    } else if (resetMs && now > resetMs) {
      // The limit is over and nothing moved: the rest of the stall is not a usage limit. Keep the
      // minutes, relabelled, from the reset on (the live-session branch below ends it on a heartbeat).
      endHalt(dir, h, "reset passed, no progress", resetMs);
      startHalt(dir, "crash", {
        detail: "limit reset and the run did not resume",
        since: resetMs,
      });
      res.closed.push("usage-limit");
      res.opened.push("crash");
    }
  }
  settleWaitingOwner(dir); // also closes `stuck` once a progress event follows it

  // A worker that died holding a page lease leaves the row claimed. Any worker's next `plan claim`
  // takes it over; watch only says so, it never releases a lease itself (it cannot tell a dead
  // worker from one whose heartbeat is about to land).
  try {
    const plan = loadPlan(dir);
    for (const p of plan ? expiredClaims(plan, now) : [])
      note(`expired claim on ${p.path} (by ${p.claim?.by}, last heartbeat ${p.claim?.heartbeatAt})`);
  } catch {
    note("could not read migration-plan.json: claims not checked");
  }

  // Heartbeats only prove the session is alive. A runner parked on a command that never returns
  // (a foreground server, an unbounded wait loop) keeps them coming for hours, so "agents in
  // flight and nothing moving" is its own halt.
  const log = readEvents(dir);
  // Only agents of the LIVE session count (`runningAgents`): a start whose session died with a usage
  // limit or crash never got its stop, and would read as "stuck" forever. No live session, or a
  // finished run, is not stuck either; that is `crash`'s or nobody's business.
  const inFlight = runningAgents(log, now).running;
  if (inFlight.length && phase !== "done" && deps.live(target) !== false && openHalts(log).length === 0) {
    const lastProgress = Math.max(
      0,
      ...log.filter(isProgress).map((e) => Date.parse(e.ts) || 0),
    );
    const oldest = inFlight[0] as (typeof inFlight)[number];
    const since = Math.max(lastProgress, Date.parse(oldest.startedAt) || 0);
    if (now - since >= STUCK_MS)
      open(
        "stuck",
        `${oldest.agent || "agent"} in flight ${oldest.ageMin} min, no progress for ${Math.round((now - since) / 60000)} min: ${oldest.task || "(no task recorded)"}`,
        since,
      );
  }

  res.live = deps.live(target);
  const before = readEvents(dir);

  // Boot: the machine came back after the last heartbeat. Deduped by the boot
  // instant, so a session that takes minutes to start does not repeat it.
  const bootAt = now - deps.uptimeMs();
  const rebooted =
    (opts.boot || (w.lastHeartbeat !== undefined && bootAt > w.lastHeartbeat)) &&
    !(w.bootAt !== undefined && Math.abs(w.bootAt - bootAt) < 60_000);
  let covered = false;
  if (rebooted) {
    emitEvent(
      dir,
      "machine-up",
      w.lastHeartbeat ? { downSince: new Date(w.lastHeartbeat).toISOString() } : {},
    );
    if (w.lastHeartbeat && bootAt > w.lastHeartbeat) {
      recordClosedHalt(dir, "machine-down", w.lastHeartbeat, bootAt - w.lastHeartbeat);
      res.opened.push("machine-down");
      res.closed.push("machine-down");
    }
    w.bootAt = bootAt;
    covered = true;
  }

  if (res.live === null) {
    note(`cannot detect a live session on ${process.platform}: no heartbeat, no crash decision`);
  } else if (res.live) {
    const paneText = opts.tmux ? deps.pane(opts.tmux) : null;
    if (opts.tmux && paneText === null)
      note(`tmux pane "${opts.tmux}" not readable: auth not checked`);
    if (paneText !== null && AUTH_ERROR.test(paneText)) {
      open("auth", "the session's screen shows a login error");
    } else {
      // The gap is judged before the halts that explain it are closed, over every
      // halt (open or already closed) that overlaps it.
      const gapStart = w.lastHeartbeat;
      if (
        !covered &&
        gapStart !== undefined &&
        now - gapStart > GAP_MS &&
        !haltIntervals(before, now).some((h) => h.startMs < now && h.endMs > gapStart)
      ) {
        recordClosedHalt(
          dir,
          "unknown",
          gapStart,
          now - gapStart,
          "no heartbeat and no halt explains it",
        );
        res.opened.push("unknown");
        res.closed.push("unknown");
      }
      close(["crash", "auth", "unknown"], "heartbeat resumed");
    }
    if (w.lastHeartbeat === undefined || now - w.lastHeartbeat >= HEARTBEAT_EVERY_MS) {
      emitEvent(dir, "heartbeat", {});
      w.lastHeartbeat = now;
      res.heartbeat = true;
    }
  } else if (phase !== undefined && phase !== "done") {
    const explained = openHalts(readEvents(dir)).some((h) => EXPLAINS_ABSENCE.includes(h.reason));
    if (!explained) open("crash", `no claude session in ${target}, phase ${phase}`);
    if (opts.restartCmd) {
      const afterMin = Number(opts.restartAfter ?? RESTART_AFTER_MIN);
      tryRestart({
        dir,
        target,
        now,
        cmd: opts.restartCmd,
        afterMin: Number.isFinite(afterMin) ? afterMin : RESTART_AFTER_MIN,
        deps,
        res,
      });
    }
  }

  // A busy run's Stop hook almost never fires; this does not depend on the session. `syncedAt` is
  // written by a finished sync only, and the lock keeps a slow one from being started twice. Only an
  // active migration is synced: a finished one has nothing left to move, a frozen one is the operator's brake.
  // A sync that keeps failing is retried on a growing wait (`syncDue`), not every tick.
  const syncing = phase !== "done" && !existsSync(join(dir, "frozen"));
  if (syncing && existsSync(join(dir, "migration.json")) && syncDue(readDiskCache(dir), now, SYNC_EVERY_MS) && deps.launchSync?.(dir))
    note("queue sync started");

  // An older watch.json may carry a restart command; agents can write that file, so never keep one.
  const stale = w as WatchFile & { restartCmd?: unknown; restartAfter?: unknown };
  stale.restartCmd = undefined;
  stale.restartAfter = undefined;
  try {
    writeFileSync(watchFile, `${JSON.stringify(w, null, 2)}\n`);
  } catch {
    note("could not write watch.json");
  }
  return res;
}

export function watchCommand(opts: WatchOptions): number {
  const r = watchStep(opts);
  if (opts.json) console.log(JSON.stringify(r, null, 2));
  else {
    const state = r.live === null ? "unknown" : r.live ? "live" : "no session";
    const bits = [
      `session: ${state}`,
      r.heartbeat ? "heartbeat" : null,
      r.opened.length ? `opened ${r.opened.join(", ")}` : null,
      r.closed.length ? `closed ${r.closed.join(", ")}` : null,
    ].filter(Boolean);
    console.log(`${chalk.green("✓")} ${bits.join(" · ")}`);
    for (const n of r.notes) console.log(chalk.yellow(`  ${n}`));
  }
  return 0;
}
