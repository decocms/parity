import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { alive } from "../../src/hub/dir-lock.ts";
import { launchQueueSync, LOCK_STALE_MS } from "../../src/hub/queue-sync-launch.ts";
import { recordSyncExit, syncDue } from "../../src/hub/pr-state.ts";
import { reapSync, stubParity } from "../helpers/stub-parity.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const made: Array<ReturnType<typeof makeTmpDir>> = [];
const mk = () => { const t = makeTmpDir("qsl-"); made.push(t); return t.path; };
afterEach(() => { for (const t of made.splice(0)) { reapSync(t.path); t.cleanup(); } });
const waitFor = async (f: () => boolean) => { for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 50)); };
const bin = (script: string) => { const b = mk(); stubParity(b, script); return join(b, "parity"); };
const lockPath = (d: string) => join(d, "queue-sync.lock");

describe("launchQueueSync (the TS launcher; the hook's copy is pinned to it in tests/plugin/queue-from-gh.test.ts)", () => {
  it("claims the lock for the detached child and hands it the token; a second launch is refused", async () => {
    const dir = mk();
    const parity = bin(`echo "$PARITY_QUEUE_SYNC_TOKEN" > "${dir}/token"; sleep 30`);
    expect(launchQueueSync(dir, parity)).toBe(true);
    expect(launchQueueSync(dir, parity)).toBe(false);
    await waitFor(() => existsSync(join(dir, "token")) && readFileSync(join(dir, "token"), "utf8").trim() !== "");
    const l = JSON.parse(readFileSync(lockPath(dir), "utf8"));
    expect(l.pid).not.toBe(process.pid);
    expect(l.token).toBe(readFileSync(join(dir, "token"), "utf8").trim());
    expect(Object.keys(l).sort()).toEqual(["pid", "pst", "start", "token"]);
  });

  it("reclaims a stale lock: aged out, dead pid, or a reused pid with another start time", () => {
    const dir = mk();
    const parity = bin("exit 0");
    for (const l of [
      { pid: process.pid, start: Date.now() - LOCK_STALE_MS - 1000 },
      { pid: 2 ** 22 + 1, start: Date.now() },
      { pid: process.pid, start: Date.now(), pst: "Thu Jan  1 00:00:00 1970" },
    ]) {
      writeFileSync(lockPath(dir), JSON.stringify(l));
      expect(launchQueueSync(dir, parity)).toBe(true);
    }
  });

  it("a spawn that fails (bad interpreter) releases the lock; a missing binary never takes it", async () => {
    const dir = mk();
    const bad = join(mk(), "parity");
    writeFileSync(bad, "#!/nonexistent/interpreter\n");
    chmodSync(bad, 0o755);
    launchQueueSync(dir, bad); // spawn reports ENOENT asynchronously, after this returned
    await waitFor(() => !existsSync(lockPath(dir)));
    expect(existsSync(lockPath(dir))).toBe(false);
    expect(launchQueueSync(dir, "/nonexistent-parity")).toBe(false);
    expect(existsSync(lockPath(dir))).toBe(false);
  });
});

describe("alive (the one liveness check)", () => {
  it("this process is alive, a far pid is not, and a start time that is not ours is a reused pid", () => {
    expect(alive(process.pid)).toBe(true);
    expect(alive(2 ** 22 + 1)).toBe(false);
    expect(alive(process.pid, "Thu Jan  1 00:00:00 1970")).toBe(false);
  });
});

describe("a sync that keeps failing backs off", () => {
  const E = 5 * 60_000;
  const MIN = 60_000;
  it("5 min normally, then 15, then an hour, counted from the last attempt", () => {
    const now = 10_000_000_000;
    const c = (streak: number, at: number, syncedAt = 0) => ({ syncedAt, syncFail: { exit: 2, at, streak } });
    expect(syncDue({ syncedAt: now - E }, now, E)).toBe(true);
    expect(syncDue({ syncedAt: now - E + 1 }, now, E)).toBe(false);
    expect(syncDue(c(1, now - 14 * MIN), now, E)).toBe(false);
    expect(syncDue(c(1, now - 15 * MIN), now, E)).toBe(true);
    expect(syncDue(c(2, now - 59 * MIN), now, E)).toBe(false);
    expect(syncDue(c(2, now - 60 * MIN), now, E)).toBe(true);
    expect(syncDue(c(9, now - 59 * MIN), now, E)).toBe(false); // it stops growing at an hour
    expect(syncDue(c(1, now - 20 * MIN, now - MIN), now, E)).toBe(false); // a later good sync restarts the count
  });
  it("records the streak, says when it is the first failure, and a good run clears it", () => {
    const dir = mk();
    expect(recordSyncExit(dir, 2)).toBe(true);
    expect(recordSyncExit(dir, 1)).toBe(false);
    const f = JSON.parse(readFileSync(join(dir, "pr-state.json"), "utf8")).syncFail;
    expect(f).toMatchObject({ exit: 1, streak: 2 });
    expect(f.at).toBeGreaterThan(0);
    expect(recordSyncExit(dir, 0)).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "pr-state.json"), "utf8")).syncFail).toBeUndefined();
    expect(recordSyncExit(dir, 2)).toBe(true); // a new streak speaks again
  });
});
