import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, readlinkSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Lock files under `.parity/`. Mirror of the lock half of hooks/lib/queue-ops.mjs (tests/hub/dir-lock.test.ts
 * keeps the constants equal). Two kinds share one primitive: the long `queue-sync.lock` (one detached sync at a
 * time, see queue-sync-launch.ts) and the short `queue-sync.write.lock` around a read-modify-write of
 * queue-sync.json / pr-state.json, which the detached sync and the hooks both write.
 */
export type LockRec = { pid: number; start: number; pst: string; token: string; ns?: string };

/**
 * The process namespace a pid counts in. On Linux an agent's shell has its own (`preview-ask.ts`): there the hub's pid
 * is nobody's, so its command took a lock the hub held, and the hub read the command's pid as some other process.
 */
const NS = (() => {
  try {
    return readlinkSync("/proc/self/ns/pid");
  } catch {
    return undefined; // not Linux: there is one
  }
})();
/** A holder in another namespace cannot be asked whether it lives: its lock stands this long at most. */
const OTHER_NS_STALE_MS = 30 * 60_000;

const WRITE_LOCK_STALE_MS = 10_000;

/**
 * Process start time as `ps` prints it: with the pid it identifies a process, so a reused pid is not mistaken for the
 * holder. "" when ps cannot say. Always in the C locale: `lstart` names the day and month in the caller's locale, so
 * a hub started with another LANG read a live run's lock as a different process, judged the run dead and offered to
 * start it again.
 */
export function startOf(pid: number): string {
  const ticks = startTicks(pid);
  const known = ticks && starts.get(pid);
  if (known && known.ticks === ticks) return known.at;
  const at = psStart(pid);
  if (ticks && at) {
    if (starts.size > 500) starts.clear();
    starts.set(pid, { ticks, at });
  }
  return at;
}

/**
 * What `ps` said of a process, while the kernel says it is the same one. Every screen read asks who holds the run, and
 * starting `ps` stops a hub of 1 GB for some 100 ms: on a real run it was a fifth of the hub's time.
 */
const starts = new Map<number, { ticks: string; at: string }>();

/** When the kernel says `pid` started, in clock ticks since boot; undefined off Linux, where `ps` is always asked. */
function startTicks(pid: number): string | undefined {
  try {
    // The name, in parentheses, may hold spaces and parentheses: the fields count from after the last one.
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

function psStart(pid: number): string {
  try {
    const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2000,
      env: { ...process.env, LC_ALL: "C" },
    });
    return r.status === 0 ? r.stdout.trim() : "";
  } catch {
    return "";
  }
}

const C_LSTART = /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d \d{4}$/;
const nums = (s: string) => (s.match(/\d+/g) ?? []).map(Number);

/**
 * Does `now` (startOf, C locale) name the same start as a recorded `pst`? A lock written before startOf forced the
 * C locale carries the writer's day and month names ("sex jan  1 01:51:21 2027"), and exact equality would call that
 * live run dead. Such a `pst` is matched on its numbers instead: every number of `now` (day, hour, minute, second,
 * year) must be in it, whatever order the locale printed them in. A reused pid would have to have started in the same
 * second of the same day of the month and year to pass, and only against a lock older than this rule.
 */
export function sameStart(now: string, pst: string): boolean {
  if (now === pst) return true;
  if (!now || C_LSTART.test(pst)) return false;
  const left = nums(pst);
  const want = nums(now);
  return want.length > 0 && want.every((n) => {
    const i = left.indexOf(n);
    if (i < 0) return false;
    left.splice(i, 1);
    return true;
  });
}

/** Is `pid` a live process (EPERM = alive, just not ours), and, when `pst` is given, the one that started then? The one liveness check of the CLI. */
export const alive = (pid: number, pst?: string) => {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  return !pst || sameStart(startOf(pid), pst);
};

export const newRec = (withStart = true): LockRec => ({
  pid: process.pid,
  start: Date.now(),
  pst: withStart ? startOf(process.pid) : "",
  token: randomBytes(8).toString("hex"),
  ...(NS ? { ns: NS } : {}),
});

/** A takeover holds `<lock>.break` for microseconds; one older than this is a breaker that died inside it. */
const BREAK_STALE_MS = 2000;

/**
 * Claim `lock` (O_EXCL create). A stale holder is taken over only by the one claimant holding `<lock>.break`
 * (O_EXCL too), which re-reads the lock under it and removes it only while it is still the stale one it judged.
 * Taking over without that mutex (rename the stale file away, link it back when the rename turned out to move a
 * winner's fresh lock) left the lock path empty during the give-back, and a third claimant's plain create landed
 * there: two holders (#809). With one breaker at a time nobody moves a lock it did not judge, so there is no
 * give-back and no window.
 */
export function claimLock(lock: string, staleMs: number, rec: LockRec): boolean {
  const body = JSON.stringify(rec);
  const create = () => {
    try {
      writeFileSync(lock, body, { flag: "wx" });
      return "ok";
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EEXIST" ? "held" : "error";
    }
  };
  const first = create();
  if (first !== "held") return first === "ok";
  let seen: string;
  let mtime: number;
  try {
    seen = readFileSync(lock, "utf8");
    mtime = statSync(lock).mtimeMs;
  } catch {
    return false;
  }
  const l = (() => {
    try {
      return (JSON.parse(seen) ?? {}) as Partial<LockRec>;
    } catch {
      return {} as Partial<LockRec>;
    }
  })();
  const age = Date.now() - (Number(l.start) || mtime);
  const pid = Number(l.pid);
  // No readable pid: a claimer between its create and its write, or garbage; garbage ages out in seconds.
  const held = l.ns && l.ns !== NS ? age < OTHER_NS_STALE_MS : alive(pid, l.pst);
  if (pid > 0 ? age < staleMs && held : age < 2000) return false;
  const brk = `${lock}.break`;
  try {
    writeFileSync(brk, "", { flag: "wx" });
  } catch {
    // Another claimant is taking it over (it, or a plain create, wins). A dead breaker's file is cleared for the next try.
    // ponytail: two claimants clearing the same dead breaker at once can both break; needs a breaker killed mid-takeover.
    try {
      if (Date.now() - statSync(brk).mtimeMs > BREAK_STALE_MS) unlinkSync(brk);
    } catch {}
    return false;
  }
  try {
    let now: string | null = null;
    try {
      now = readFileSync(lock, "utf8");
    } catch {} // released since: fall through to a plain create
    if (now !== null) {
      if (now !== seen) return false; // taken over (or rewritten by the launcher) since we judged it
      unlinkSync(lock);
    }
    return create() === "ok";
  } catch {
    return false;
  } finally {
    try {
      unlinkSync(brk);
    } catch {}
  }
}

/** Remove `lock` only while it is still the one carrying `token`. */
export function releaseLock(lock: string, token: string): void {
  try {
    if ((JSON.parse(readFileSync(lock, "utf8")) as Partial<LockRec>).token === token) unlinkSync(lock);
  } catch {}
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Run `f` holding the short write lock. Proceeds unlocked after 3 s rather than lose the write. */
export function withWriteLock<T>(dir: string, f: () => T): T {
  const lock = join(dir, "queue-sync.write.lock");
  const rec = newRec(false);
  const end = Date.now() + 3000;
  let held = claimLock(lock, WRITE_LOCK_STALE_MS, rec);
  while (!held && Date.now() < end) {
    sleep(20);
    held = claimLock(lock, WRITE_LOCK_STALE_MS, rec);
  }
  try {
    return f();
  } finally {
    if (held) releaseLock(lock, rec.token);
  }
}
