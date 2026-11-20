import { spawn } from "node:child_process";
import { accessSync, constants, renameSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { claimLock, newRec, releaseLock, startOf } from "./dir-lock.ts";
import { WARM_MAX_MS } from "./pr-state.ts";

/**
 * Start `parity queue sync` detached, once at a time, and return at once. Mirror of `launchSync` in
 * hooks/lib/queue-ops.mjs (same lock file, same rules): `.parity/queue-sync.lock` is
 * `{pid, start, pst, token}`, live while its pid is (pid AND start time, so a reused pid does not hold it)
 * and it is under LOCK_STALE_MS old. The sync removes it on exit (`releaseSyncLock`, the token rides in
 * PARITY_QUEUE_SYNC_TOKEN); the age bound only catches a killed one. Returns false when another sync holds
 * the lock or the binary is not on PATH (checked first: spawn reports a missing binary asynchronously).
 */
export const SYNC_TOKEN_ENV = "PARITY_QUEUE_SYNC_TOKEN";
/** One `gh` call of the sync (the PR listing). The per-PR lookups are bounded by `WARM_MAX_MS` and run in parallel. */
export const GH_CALL_MS = 10_000;
/** The sync's longest run, plus a minute of slack: past it a live-looking lock is a hung process. */
export const LOCK_STALE_MS = GH_CALL_MS + WARM_MAX_MS + 60_000;

const onPath = (bin: string) =>
  (bin.includes("/") ? [bin] : (process.env.PATH ?? "").split(delimiter).filter(Boolean).map((d) => join(d, bin))).some((f) => {
    try {
      accessSync(f, constants.X_OK);
      return statSync(f).isFile();
    } catch {
      return false;
    }
  });

export function launchQueueSync(dir: string, bin = "parity"): boolean {
  if (!onPath(bin)) return false;
  const lock = join(dir, "queue-sync.lock");
  const rec = newRec();
  if (!claimLock(lock, LOCK_STALE_MS, rec)) return false;
  try {
    const child = spawn(bin, ["queue", "sync", "--dir", dir], { detached: true, stdio: "ignore", env: { ...process.env, [SYNC_TOKEN_ENV]: rec.token } });
    child.on("error", () => releaseLock(lock, rec.token));
    child.unref();
    if (!child.pid) {
      releaseLock(lock, rec.token);
      return false;
    }
    // The lock now names the sync, not this launcher.
    const next = `${lock}.${process.pid}.tmp`;
    writeFileSync(next, JSON.stringify({ pid: child.pid, start: Date.now(), pst: startOf(child.pid), token: rec.token }));
    renameSync(next, lock);
    return true;
  } catch {
    releaseLock(lock, rec.token);
    return false;
  }
}

/** The sync's own exit: drop the lock the launcher made for it (no-op for a manual run, which has no token). */
export const releaseSyncLock = (dir: string) => {
  const token = process.env[SYNC_TOKEN_ENV];
  if (token) releaseLock(join(dir, "queue-sync.lock"), token);
};
