import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claimLock, newRec, releaseLock, startOf, withWriteLock } from "../../src/hub/dir-lock.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("claimLock", () => {
  it("is exclusive while the holder is this live process, and a release only removes its own", () => {
    const t = makeTmpDir();
    const lock = join(t.path, "l");
    const a = newRec();
    expect(claimLock(lock, 60_000, a)).toBe(true);
    expect(claimLock(lock, 60_000, newRec())).toBe(false);
    releaseLock(lock, "someone-else");
    expect(existsSync(lock)).toBe(true);
    releaseLock(lock, a.token);
    expect(existsSync(lock)).toBe(false);
    t.cleanup();
  });
  it("takes over a dead, an aged-out and a pid-reused holder, and leaves no grave behind", () => {
    const t = makeTmpDir();
    const lock = join(t.path, "l");
    for (const stale of [
      { pid: 2 ** 22 + 1, start: Date.now() },
      { pid: process.pid, start: Date.now() - 10_000 },
      { pid: process.pid, start: Date.now(), pst: "Thu Jan  1 00:00:00 1970" },
    ]) {
      writeFileSync(lock, JSON.stringify(stale));
      expect(claimLock(lock, 5_000, newRec())).toBe(true);
    }
    expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(process.pid);
    t.cleanup();
  });
  it("does not steal a lock whose claimer has created it but not yet written it", () => {
    const t = makeTmpDir();
    const lock = join(t.path, "l");
    writeFileSync(lock, "");
    expect(claimLock(lock, 60_000, newRec())).toBe(false);
    t.cleanup();
  });
  it("can read this process's start time (the pid-reuse witness)", () => {
    expect(startOf(process.pid)).not.toBe("");
  });
});

describe("withWriteLock", () => {
  it("holds the lock for the callback and drops it after, even when the callback throws", () => {
    const t = makeTmpDir();
    const lock = join(t.path, "queue-sync.write.lock");
    withWriteLock(t.path, () => expect(existsSync(lock)).toBe(true));
    expect(existsSync(lock)).toBe(false);
    expect(() => withWriteLock(t.path, () => { throw new Error("x"); })).toThrow("x");
    expect(existsSync(lock)).toBe(false);
    t.cleanup();
  });
});
