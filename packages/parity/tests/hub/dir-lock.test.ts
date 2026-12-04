import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs, no types
import { claimLock as hookClaimLock } from "../../../../hooks/lib/queue-ops.mjs";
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
  it("takes over a dead, an aged-out and a pid-reused holder, and leaves nothing else behind", () => {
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
    expect(readdirSync(t.path)).toEqual(["l"]); // no `.break` left over
    t.cleanup();
  });
  it("does not steal a lock whose claimer has created it but not yet written it", () => {
    const t = makeTmpDir();
    const lock = join(t.path, "l");
    writeFileSync(lock, "");
    expect(claimLock(lock, 60_000, newRec())).toBe(false);
    t.cleanup();
  });
  // The takeover mutex, on both mirrors. The multi-process race itself is in tests/plugin/queue-from-gh.test.ts and
  // only bites under load; these pin the rules that close it without depending on scheduling.
  it.each([
    ["cli", claimLock],
    ["hook", hookClaimLock],
  ] as const)("%s: a takeover in progress makes others back off; a dead breaker's mutex ages out", (_n, claim) => {
    const t = makeTmpDir();
    const lock = join(t.path, "l");
    const brk = `${lock}.break`;
    const stale = JSON.stringify({ pid: 2 ** 22 + 1, start: Date.now() });
    writeFileSync(lock, stale);
    writeFileSync(brk, "");
    expect(claim(lock, 5_000, newRec())).toBe(false);
    expect(readFileSync(lock, "utf8")).toBe(stale); // without the mutex it does not touch the lock
    expect(existsSync(brk)).toBe(true); // nor a live breaker's mutex
    const old = (Date.now() - 10_000) / 1000;
    utimesSync(brk, old, old);
    expect(claim(lock, 5_000, newRec())).toBe(false); // clears the dead breaker's mutex...
    expect(existsSync(brk)).toBe(false);
    expect(claim(lock, 5_000, newRec())).toBe(true); // ...so the next try takes over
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
