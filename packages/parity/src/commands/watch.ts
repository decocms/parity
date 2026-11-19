import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { dirname, join, resolve } from "node:path";
import chalk from "chalk";
import { emitEvent } from "../events.ts";
import { launchQueueSync } from "../hub/queue-sync-launch.ts";
import { readDiskCache } from "../hub/pr-state.ts";
import {
  type HaltReason,
  PROGRESS_EVENTS,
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
  /** Start the restart command detached; absent = never restart from this step. */
  restart?(cmd: string, cwd: string): void;
}

export interface WatchOptions {
  dir: string;
  target?: string;
  tmux?: string;
  json?: boolean;
  boot?: boolean;
  /** Command that restarts the session; also read from `watch.json` `restartCmd`. Opt-in. */
  restartCmd?: string;
  /** Minutes a crash halt must be open before restarting (default 5); also `watch.json` `restartAfter`. */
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
const EXPLAINS_ABSENCE = ["usage-limit", "waiting-owner", "ci"];
const LIMIT_SCREEN = /usage limit reached|limit resets/i;
const AUTH_ERROR = /not logged in|please run \/login|invalid api key|oauth token/i;

interface WatchFile {
  restartCmd?: string;
  restartAfter?: number;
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
  restart: (cmd, cwd) => {
    const c = spawn(cmd, { cwd, shell: true, detached: true, stdio: "ignore" });
    c.on("error", () => {}); // a missing script must not crash the watcher; the halt stays open and backs off
    c.unref();
  },
};

/** First retry waits this long after the previous attempt; doubles per attempt on the same halt. */
export const RESTART_BACKOFF_MS = 15 * 60 * 1000;
/** Attempts on one crash halt before watch stops and says so. */
export const RESTART_MAX_ATTEMPTS = 4;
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

  const open = (reason: HaltReason, detail?: string) => {
    if (openHalts(readEvents(dir)).some((h) => h.reason === reason)) return;
    startHalt(dir, reason, { detail });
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
    const p = events0.slice(h.idx + 1).find((e) => PROGRESS_EVENTS.has(e.type));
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

  // Heartbeats only prove the session is alive. A runner parked on a command that never returns
  // (a foreground server, an unbounded wait loop) keeps them coming for hours, so "agents in
  // flight and nothing moving" is its own halt.
  const log = readEvents(dir);
  const stopped = new Set(log.filter((e) => e.type === "agent-stop" || e.type === "agent-orphaned").map((e) => e.id));
  const inFlight = log.filter((e) => e.type === "agent-start" && e.id && !stopped.has(e.id));
  if (inFlight.length && openHalts(log).length === 0) {
    const lastProgress = Math.max(
      0,
      ...log.filter((e) => PROGRESS_EVENTS.has(e.type)).map((e) => Date.parse(e.ts) || 0),
    );
    const oldest = inFlight[0] as (typeof inFlight)[number] & { agent?: string; task?: string };
    const since = Math.max(lastProgress, Date.parse(oldest.ts) || 0);
    if (now - since >= STUCK_MS)
      open(
        "stuck",
        `${oldest.agent ?? "agent"} in flight ${Math.round((now - (Date.parse(oldest.ts) || now)) / 60000)} min, no progress for ${Math.round((now - since) / 60000)} min: ${oldest.task ?? "(no task recorded)"}`,
      );
  }

  // Opt-in restart of a dead session. Attempts are counted from the log (session-restart events
  // after this crash halt opened), so the backoff survives watch.json being deleted and a halt that
  // closes (heartbeat resumed) starts the count over.
  const tryRestart = (cmd: string, afterMin: number) => {
    const log = readEvents(dir);
    const halts = openHalts(log);
    // usage-limit / waiting-owner stop the run on purpose; frozen is the operator's hand on the brake.
    if (existsSync(join(dir, "frozen")) || halts.some((h) => h.reason === "usage-limit" || h.reason === "waiting-owner"))
      return;
    const crash = halts.find((h) => h.reason === "crash");
    if (!crash || crash.detail === RESTART_GAVE_UP) return;
    if (now - crash.startMs < (Number.isFinite(afterMin) ? afterMin : 5) * 60_000) return;
    const tries = log.slice(crash.idx + 1).filter((e) => e.type === "session-restart");
    const last = Date.parse(String(tries.at(-1)?.ts)) || 0;
    if (tries.length && now - last < RESTART_BACKOFF_MS * 2 ** (tries.length - 1)) return;
    if (tries.length >= RESTART_MAX_ATTEMPTS) {
      endHalt(dir, crash, RESTART_GAVE_UP);
      startHalt(dir, "crash", { detail: RESTART_GAVE_UP, since: crash.startMs });
      note("restart gave up");
      return;
    }
    deps.restart?.(cmd, target);
    emitEvent(dir, "session-restart", { by: "watch", attempt: tries.length + 1 });
    note(`session restart ${tries.length + 1} started`);
  };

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
    const cmd = opts.restartCmd ?? w.restartCmd;
    if (cmd && deps.restart) tryRestart(cmd, Number(opts.restartAfter ?? w.restartAfter ?? 5));
  }

  // A busy run's Stop hook almost never fires; this does not depend on the session. `syncedAt` is
  // written by a finished sync only, and the lock keeps a slow one from being started twice.
  if (existsSync(join(dir, "migration.json")) && now - (readDiskCache(dir).syncedAt ?? 0) >= SYNC_EVERY_MS && deps.launchSync?.(dir))
    note("queue sync started");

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
