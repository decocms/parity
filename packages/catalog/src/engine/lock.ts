import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { catalogRoot } from "./io.ts";

/** Backstop for a holder that is alive but wedged; a dead pid is taken over immediately. */
export const LOCK_TTL_MS = 6 * 60 * 60 * 1000;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means the process exists but is not ours: still alive.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * One writer per store. The lock is keyed by target and store, not by run: two runs against the same
 * store race each other exactly as two loads of one run do. Returns the release function.
 * ponytail: the stale-takeover is read-then-delete, so two simultaneous takeovers can both win;
 * acceptable for a human-launched CLI, use an atomic rename if loads are ever scripted in parallel.
 */
export function acquireLock(target: string, store: string, now = Date.now()): () => void {
  const dir = join(catalogRoot(), "locks");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${encodeURIComponent(`${target}-${store}`)}.lock`);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid, ts: now }), { flag: "wx" });
      return () => rmSync(file, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let holder: { pid?: number; ts?: number } = {};
      try {
        holder = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        /* unreadable lock: treat as stale */
      }
      const fresh = holder.pid != null && alive(holder.pid) && now - (holder.ts ?? 0) < LOCK_TTL_MS;
      if (fresh)
        throw new Error(
          `another load/rollback holds the lock for ${target} store ${store} (pid ${holder.pid}); wait for it, or delete ${file} if you know it is gone`,
        );
      rmSync(file, { force: true });
    }
  }
  throw new Error(`could not take the lock ${file}`);
}
