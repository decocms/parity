import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  claimLock as hookClaimLock,
  sameStart as hookSameStart,
  startOf as hookStartOf,
  // @ts-expect-error plain .mjs, no types
} from "../../../../hooks/lib/queue-ops.mjs";
import { claimLock, newRec, releaseLock, sameStart, startOf, withWriteLock } from "../../src/hub/dir-lock.ts";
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
  it("leaves a lock of another process namespace alone: its pid says nothing here, until it is too old", () => {
    const t = makeTmpDir();
    const lock = join(t.path, "l");
    const gone = { pid: 2 ** 22 + 1, pst: "", token: "x", ns: "pid:[1]" };
    writeFileSync(lock, JSON.stringify({ ...gone, start: Date.now() }));
    expect(claimLock(lock, Number.POSITIVE_INFINITY, newRec())).toBe(false);
    // The caller's own limit still counts: the short write lock is 10 s.
    writeFileSync(lock, JSON.stringify({ ...gone, start: Date.now() - 11_000 }));
    expect(claimLock(lock, 10_000, newRec())).toBe(true);
    writeFileSync(lock, JSON.stringify({ ...gone, start: Date.now() - 31 * 60_000 }));
    expect(claimLock(lock, Number.POSITIVE_INFINITY, newRec())).toBe(true);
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

// A hub started with another LANG read a live run's lock as another process: `ps -o lstart=` names the day and month
// in the caller's locale, so the run was "dead" and the hub offered to start it again.
describe("process start time across locales", () => {
  const C = "Fri Jan  1 01:51:21 2027";
  it.each([
    ["cli", sameStart, startOf],
    ["hook", hookSameStart, hookStartOf],
  ] as const)("%s: ps runs in the C locale whatever LANG the caller has", (_n, _same, start) => {
    const t = makeTmpDir();
    // A fake ps that prints the locale it ran under, first on PATH.
    writeFileSync(join(t.path, "ps"), '#!/bin/sh\necho "LC_ALL=$LC_ALL"\n', { mode: 0o755 });
    const saved = { PATH: process.env.PATH, LC_ALL: process.env.LC_ALL };
    process.env.PATH = `${t.path}:${saved.PATH}`;
    process.env.LC_ALL = "pt_BR.UTF-8";
    // A process nobody asked about yet: this one's answer is already kept on Linux, and no ps would run.
    const child = spawn("/bin/sleep", ["30"]);
    try {
      expect(start(child.pid as number)).toBe("LC_ALL=C");
    } finally {
      child.kill("SIGKILL");
      process.env.PATH = saved.PATH;
      if (saved.LC_ALL === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = saved.LC_ALL;
      t.cleanup();
    }
  });
  it.each([
    ["cli", sameStart],
    ["hook", hookSameStart],
  ] as const)("%s: a lock written in another locale before the fix is still the same live process", (_n, same) => {
    expect(same(C, C)).toBe(true);
    expect(same(C, "sex jan  1 01:51:21 2027")).toBe(true); // Linux pt_BR
    expect(same(C, "Sex  1 Jan 01:51:21 2027")).toBe(true); // macOS %c, another order
  });
  it.each([
    ["cli", sameStart],
    ["hook", hookSameStart],
  ] as const)("%s: a reused pid is still told apart, in either format", (_n, same) => {
    expect(same(C, "Fri Jan  1 01:51:22 2027")).toBe(false); // C lock: exact
    expect(same(C, "Thu Dec 31 01:51:21 2026")).toBe(false);
    expect(same(C, "sex jan  1 01:51:22 2027")).toBe(false); // legacy lock: one second apart
    expect(same(C, "qui dez 31 01:51:21 2026")).toBe(false);
    expect(same("", "sex jan  1 01:51:21 2027")).toBe(false); // ps could not say: not a match
  });
});

describe.runIf(process.platform === "linux")("process start time, asked again", () => {
  it("starts no second ps for the same process, and never answers for one that is gone", async () => {
    const child = spawn("sleep", ["30"]);
    const pid = child.pid as number;
    const path = process.env.PATH;
    try {
      const first = startOf(pid);
      expect(first).not.toBe("");
      process.env.PATH = "/nowhere"; // a ps started now fails
      expect(startOf(pid)).toBe(first);
      child.kill("SIGKILL");
      await once(child, "exit");
      expect(startOf(pid)).toBe("");
    } finally {
      process.env.PATH = path;
      child.kill("SIGKILL");
    }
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
