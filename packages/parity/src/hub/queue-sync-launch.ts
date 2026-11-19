import { spawn } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Start `parity queue sync` detached, once at a time, and return at once. Mirror of `launchSync` in
 * hooks/lib/queue-ops.mjs (same lock file, same rules): `.parity/queue-sync.lock` is `{pid, start}`,
 * claimed with O_EXCL, live while its pid is and it is under 5 minutes old, so a killed sync cannot
 * wedge it. Returns false when another sync holds the lock or `parity` cannot be started.
 */
const LOCK_STALE_MS = 5 * 60_000;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

export function launchQueueSync(dir: string, bin = "parity"): boolean {
  const lock = join(dir, "queue-sync.lock");
  const claim = () => writeFileSync(lock, JSON.stringify({ pid: process.pid, start: Date.now() }), { flag: "wx" });
  try {
    try {
      claim();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return false;
      const l = (() => {
        try {
          return JSON.parse(readFileSync(lock, "utf8")) as { pid?: number; start?: number };
        } catch {
          return {};
        }
      })();
      if (Date.now() - Number(l.start) < LOCK_STALE_MS && alive(Number(l.pid))) return false;
      unlinkSync(lock);
      claim();
    }
    const child = spawn(bin, ["queue", "sync", "--dir", dir], { detached: true, stdio: "ignore" });
    child.on("error", () => {
      try {
        unlinkSync(lock);
      } catch {}
    });
    child.unref();
    if (child.pid) writeFileSync(lock, JSON.stringify({ pid: child.pid, start: Date.now() }));
    return true;
  } catch {
    return false;
  }
}
