import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { linkSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Lock files under `.parity/`. Mirror of the lock half of hooks/lib/queue-ops.mjs (tests/hub/dir-lock.test.ts
 * keeps the constants equal). Two kinds share one primitive: the long `queue-sync.lock` (one detached sync at a
 * time, see queue-sync-launch.ts) and the short `queue-sync.write.lock` around a read-modify-write of
 * queue-sync.json / pr-state.json, which the detached sync and the hooks both write.
 */
export type LockRec = { pid: number; start: number; pst: string; token: string };

const WRITE_LOCK_STALE_MS = 10_000;

/** Process start time as `ps` prints it: with the pid it identifies a process, so a reused pid is not mistaken for the holder. "" when ps cannot say. */
export function startOf(pid: number): string {
  try {
    const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
    return r.status === 0 ? r.stdout.trim() : "";
  } catch {
    return "";
  }
}

/** Is `pid` a live process (EPERM = alive, just not ours), and, when `pst` is given, the one that started then? The one liveness check of the CLI. */
export const alive = (pid: number, pst?: string) => {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  return !pst || startOf(pid) === pst;
};

export const newRec = (withStart = true): LockRec => ({
  pid: process.pid,
  start: Date.now(),
  pst: withStart ? startOf(process.pid) : "",
  token: randomBytes(8).toString("hex"),
});

/**
 * Claim `lock` (O_EXCL create). A stale holder is taken over by renaming ITS file away: rename is atomic, so of
 * two claimants that both judged the same lock stale only one moves it. The loser of that race may have moved
 * the winner's fresh lock instead; the moved content says so, and it is linked back.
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
  if (pid > 0 ? age < staleMs && alive(pid, l.pst) : age < 2000) return false;
  const grave = `${lock}.${process.pid}.${randomBytes(4).toString("hex")}.stale`;
  try {
    renameSync(lock, grave);
  } catch {
    return false;
  }
  let moved = "";
  try {
    moved = readFileSync(grave, "utf8");
  } catch {}
  if (moved !== seen) {
    try {
      linkSync(grave, lock); // we moved a live lock: give it back (EEXIST: someone claimed since, fine)
    } catch {}
    try {
      unlinkSync(grave);
    } catch {}
    return false;
  }
  try {
    unlinkSync(grave);
  } catch {}
  return create() === "ok";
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
