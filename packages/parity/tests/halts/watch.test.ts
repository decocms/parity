import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GAP_MS, type WatchDeps, watchStep } from "../../src/commands/watch.ts";
import { haltIntervals, openHalts, readEvents } from "../../src/halts.ts";

const T0 = Date.parse("2026-11-18T12:00:00Z");
const MIN = 60_000;

function setup(phase = "triage") {
  const target = mkdtempSync(join(tmpdir(), "parity-watch-"));
  const dir = join(target, ".parity");
  mkdirSync(dir);
  writeFileSync(join(dir, "migration.json"), JSON.stringify({ phase }));
  return { target, dir };
}
// `at` is the clock; uptime defaults to "up for days", so a boot never fires by accident.
const deps = (o: Partial<WatchDeps> & { at: number }): WatchDeps => ({
  live: () => true,
  pane: () => null,
  uptimeMs: () => 10 * 24 * 60 * MIN,
  now: () => o.at,
  ...o,
});
const types = (dir: string) => readEvents(dir).map((e) => e.type);
// The halt library stamps events with the real clock; pin it to the step's clock so durations are exact.
beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => vi.useRealTimers());
const run = (s: { target: string; dir: string }, d: WatchDeps, extra = {}) => {
  vi.setSystemTime(d.now());
  return watchStep({ dir: s.dir, target: s.target, ...extra }, d);
};

describe("parity watch", () => {
  it("a live session records a heartbeat", () => {
    const s = setup();
    const r = run(s, deps({ at: T0 }));
    expect(r).toMatchObject({ live: true, heartbeat: true });
    expect(types(s.dir)).toEqual(["heartbeat"]);
  });

  it("is idempotent: two runs in the same minute write one heartbeat", () => {
    const s = setup();
    run(s, deps({ at: T0 }));
    const second = run(s, deps({ at: T0 + 20_000 }));
    expect(second.heartbeat).toBe(false);
    expect(types(s.dir).filter((t) => t === "heartbeat")).toHaveLength(1);
    run(s, deps({ at: T0 + MIN }));
    expect(types(s.dir).filter((t) => t === "heartbeat")).toHaveLength(2);
  });

  it("a login error on the pane opens an auth halt once, and ends it when the screen is clean", () => {
    const s = setup();
    const bad = deps({ at: T0, pane: () => "> hi\nNot logged in · Please run /login" });
    run(s, bad, { tmux: "migration" });
    run(s, { ...bad, now: () => T0 + MIN }, { tmux: "migration" });
    expect(readEvents(s.dir).filter((e) => e.type === "halt-start")).toHaveLength(1);
    expect(openHalts(readEvents(s.dir))[0]?.reason).toBe("auth");
    run(s, deps({ at: T0 + 2 * MIN, pane: () => "all good" }), { tmux: "migration" });
    expect(openHalts(readEvents(s.dir))).toEqual([]);
    expect(readEvents(s.dir).find((e) => e.type === "halt-end")).toMatchObject({
      reason: "auth",
      durationMs: 2 * MIN,
    });
  });

  it("false positive: a screen that merely mentions login in prose is not auth", () => {
    const s = setup();
    run(s, deps({ at: T0, pane: () => "I fixed the logged-in header and the oauth redirect" }), {
      tmux: "m",
    });
    expect(openHalts(readEvents(s.dir))).toEqual([]);
  });

  it("no session in phase triage opens a crash; the heartbeat coming back ends it", () => {
    const s = setup("triage");
    const r = run(s, deps({ at: T0, live: () => false }));
    expect(r.opened).toEqual(["crash"]);
    run(s, deps({ at: T0, live: () => false })); // again: still one
    expect(readEvents(s.dir).filter((e) => e.type === "halt-start")).toHaveLength(1);
    run(s, deps({ at: T0 + 3 * MIN }));
    expect(openHalts(readEvents(s.dir))).toEqual([]);
    expect(readEvents(s.dir).find((e) => e.type === "halt-end")?.durationMs).toBe(3 * MIN);
  });

  it("no session when the phase is done is not a crash", () => {
    const s = setup("done");
    run(s, deps({ at: T0, live: () => false }));
    expect(readEvents(s.dir)).toEqual([]);
  });

  it("no session while a usage-limit or owner wait is open is not a crash", () => {
    const s = setup();
    writeFileSync(
      join(s.dir, "events.jsonl"),
      `${JSON.stringify({ ts: new Date(T0).toISOString(), type: "halt-start", haltId: "h1", reason: "waiting-owner" })}\n`,
    );
    run(s, deps({ at: T0 + MIN, live: () => false }));
    expect(openHalts(readEvents(s.dir)).map((h) => h.reason)).toEqual(["waiting-owner"]);
  });

  it("a platform that cannot detect sessions decides nothing and says so", () => {
    const s = setup();
    const r = run(s, deps({ at: T0, live: () => null }));
    expect(readEvents(s.dir)).toEqual([]);
    expect(r.notes.join(" ")).toMatch(/cannot detect/);
  });

  it("a heartbeat gap nothing explains becomes a closed unknown halt of the gap's length", () => {
    const s = setup();
    run(s, deps({ at: T0 }));
    const gap = GAP_MS + 7 * MIN;
    run(s, deps({ at: T0 + gap }));
    const intervals = haltIntervals(readEvents(s.dir), T0 + gap);
    expect(intervals).toEqual([{ reason: "unknown", startMs: T0, endMs: T0 + gap }]);
    expect(openHalts(readEvents(s.dir))).toEqual([]);
    run(s, deps({ at: T0 + gap + MIN })); // not counted twice
    expect(readEvents(s.dir).filter((e) => e.type === "halt-start")).toHaveLength(1);
  });

  it("a short gap (cron hiccup) is not a halt", () => {
    const s = setup();
    run(s, deps({ at: T0 }));
    run(s, deps({ at: T0 + GAP_MS - MIN }));
    expect(types(s.dir)).toEqual(["heartbeat", "heartbeat"]);
  });

  it("a gap already covered by a halt is not also unknown", () => {
    const s = setup();
    run(s, deps({ at: T0 }));
    run(s, deps({ at: T0 + MIN, live: () => false })); // crash opens
    run(s, deps({ at: T0 + 20 * MIN })); // back
    expect(haltIntervals(readEvents(s.dir), T0 + 20 * MIN).map((h) => h.reason)).toEqual(["crash"]);
  });

  it("a reboot records machine-up and a closed machine-down for the gap since the last heartbeat", () => {
    const s = setup();
    run(s, deps({ at: T0 }));
    const now = T0 + 3 * 60 * MIN;
    // Booted 5 minutes ago; the session is not back yet (migration-ensure is about to start it).
    const d = deps({ at: now, live: () => false, uptimeMs: () => 5 * MIN });
    run(s, d);
    run(s, { ...d, now: () => now + MIN, uptimeMs: () => 6 * MIN }); // next minute: not a second boot
    const up = readEvents(s.dir).filter((e) => e.type === "machine-up");
    expect(up).toHaveLength(1);
    expect(up[0]?.downSince).toBe(new Date(T0).toISOString());
    const down = haltIntervals(readEvents(s.dir), now).find((h) => h.reason === "machine-down");
    expect(down).toEqual({ reason: "machine-down", startMs: T0, endMs: now - 5 * MIN });
    // The absence after boot is a crash until the session returns; it does not overlap machine-down.
    expect(openHalts(readEvents(s.dir)).map((h) => h.reason)).toEqual(["crash"]);
    run(s, deps({ at: now + 2 * MIN }));
    expect(openHalts(readEvents(s.dir))).toEqual([]);
    expect(
      readEvents(s.dir).filter((e) => e.type === "halt-start" && e.reason === "unknown"),
    ).toEqual([]);
  });

  it("--boot with no heartbeat history says the machine came up and invents no downtime", () => {
    const s = setup();
    run(s, deps({ at: T0, uptimeMs: () => MIN }), { boot: true });
    expect(types(s.dir)).toEqual(["machine-up", "heartbeat"]);
    expect(readEvents(s.dir)[0]).not.toHaveProperty("downSince");
  });

  const line = (o: object) => `${JSON.stringify(o)}\n`;
  const deadResumer = (s: { dir: string }, resetAt?: number) => {
    writeFileSync(
      join(s.dir, "events.jsonl"),
      line({
        ts: new Date(T0).toISOString(),
        type: "halt-start",
        haltId: "h1",
        reason: "usage-limit",
        ...(resetAt ? { resetAt: new Date(resetAt).toISOString() } : {}),
      }),
    );
    writeFileSync(
      join(s.dir, "paused.json"),
      JSON.stringify({ at: new Date(T0).toISOString(), pid: 2 ** 22 - 3 }),
    );
  };

  it("a dead resumer does not end a usage-limit halt; the next progress does, to its timestamp", () => {
    const s = setup();
    deadResumer(s);
    run(s, deps({ at: T0 + 10 * MIN }));
    expect(openHalts(readEvents(s.dir)).map((h) => h.reason)).toEqual(["usage-limit"]);
    writeFileSync(
      join(s.dir, "events.jsonl"),
      readFileSync(join(s.dir, "events.jsonl"), "utf8") +
        line({ ts: new Date(T0 + 31 * MIN).toISOString(), type: "agent-stop" }),
    );
    run(s, deps({ at: T0 + 32 * MIN }));
    const end = readEvents(s.dir).find((e) => e.type === "halt-end");
    expect(end).toMatchObject({ reason: "usage-limit", durationMs: 31 * MIN });
  });

  it("a limit still on the pane keeps the halt open even after the reset", () => {
    const s = setup();
    deadResumer(s, T0 + 5 * MIN);
    run(s, deps({ at: T0 + 10 * MIN, pane: () => "Usage limit reached · resets 9am" }), {
      tmux: "m",
    });
    expect(openHalts(readEvents(s.dir)).map((h) => h.reason)).toEqual(["usage-limit"]);
  });

  it("reset passed, no progress, resumer gone: usage-limit ends at the reset, the rest is a crash from then", () => {
    const s = setup();
    deadResumer(s, T0 + 5 * MIN);
    run(s, deps({ at: T0 + 20 * MIN, live: () => false }));
    expect(haltIntervals(readEvents(s.dir), T0 + 20 * MIN)).toEqual([
      { reason: "usage-limit", startMs: T0, endMs: T0 + 5 * MIN },
      { reason: "crash", startMs: T0 + 5 * MIN, endMs: T0 + 20 * MIN },
    ]);
    expect(openHalts(readEvents(s.dir)).map((h) => h.reason)).toEqual(["crash"]);
  });

  it("an owner wait ends at the progress event's time, found on a later pass", () => {
    const s = setup();
    const line = (o: object) => `${JSON.stringify(o)}\n`;
    writeFileSync(
      join(s.dir, "events.jsonl"),
      line({
        ts: new Date(T0).toISOString(),
        type: "halt-start",
        haltId: "w1",
        reason: "waiting-owner",
      }) + line({ ts: new Date(T0 + 30 * MIN).toISOString(), type: "agent-stop" }),
    );
    run(s, deps({ at: T0 + 90 * MIN }));
    const end = readEvents(s.dir).find((e) => e.type === "halt-end");
    expect(end?.durationMs).toBe(30 * MIN);
    expect(readFileSync(join(s.dir, "watch.json"), "utf8")).toContain("lastHeartbeat");
  });
});

describe("parity watch: stuck agents", () => {
  const ev = (at: number, type: string, extra = {}) => `${JSON.stringify({ ts: new Date(at).toISOString(), type, ...extra })}\n`;
  const append = (s: { dir: string }, text: string) =>
    writeFileSync(join(s.dir, "events.jsonl"), (existsSync(join(s.dir, "events.jsonl")) ? readFileSync(join(s.dir, "events.jsonl"), "utf8") : "") + text);

  it("opens a stuck halt naming the oldest agent in flight, and the next progress event closes it", () => {
    const s = setup();
    append(s, ev(T0, "agent-start", { id: "a1", agent: "parity:runner", task: "Serve v8 build, probe centenario" }));
    run(s, deps({ at: T0 + 19 * MIN }));
    expect(openHalts(readEvents(s.dir))).toEqual([]); // under the threshold
    run(s, deps({ at: T0 + 21 * MIN }));
    const [h] = openHalts(readEvents(s.dir));
    expect(h).toMatchObject({ reason: "stuck" });
    expect(h?.detail).toContain("Serve v8 build");
    run(s, deps({ at: T0 + 22 * MIN }));
    expect(openHalts(readEvents(s.dir))).toHaveLength(1); // still one, not stacked
    append(s, ev(T0 + 40 * MIN, "agent-stop", { id: "a1" }));
    run(s, deps({ at: T0 + 41 * MIN }));
    expect(openHalts(readEvents(s.dir))).toEqual([]);
    expect(readEvents(s.dir).find((e) => e.type === "halt-end")).toMatchObject({ reason: "stuck", durationMs: 19 * MIN });
  });

  it("is not stuck while progress keeps arriving, or when nothing is in flight (false-positive fixture)", () => {
    const s = setup();
    append(s, ev(T0, "agent-start", { id: "a1", agent: "porter", task: "t" }) + ev(T0 + 25 * MIN, "commit"));
    run(s, deps({ at: T0 + 30 * MIN }));
    expect(openHalts(readEvents(s.dir))).toEqual([]);
    const idle = setup();
    append(idle, ev(T0, "agent-start", { id: "a1" }) + ev(T0 + MIN, "agent-stop", { id: "a1" }));
    run(idle, deps({ at: T0 + 90 * MIN }));
    expect(openHalts(readEvents(idle.dir))).toEqual([]);
  });
});

describe("parity watch starts the queue sync (the Stop hook rarely fires in a busy run)", () => {
  it("launches when the last sync is 5+ minutes old or absent, not before, and not without a migration", () => {
    const s = setup();
    const launches: string[] = [];
    const d = (at: number) => deps({ at, launchSync: (dir) => launches.push(dir) > 0 });
    expect(run(s, d(T0)).notes).toContain("queue sync started"); // never synced
    expect(launches).toHaveLength(1);
    writeFileSync(join(s.dir, "pr-state.json"), JSON.stringify({ syncedAt: T0 }));
    run(s, d(T0 + 4 * MIN));
    expect(launches).toHaveLength(1); // throttled
    run(s, d(T0 + 5 * MIN));
    expect(launches).toHaveLength(2);
    const bare = mkdtempSync(join(tmpdir(), "parity-watch-bare-"));
    mkdirSync(join(bare, ".parity"));
    run({ target: bare, dir: join(bare, ".parity") }, d(T0));
    expect(launches).toHaveLength(2); // no migration.json: nothing to sync
  });

  it("the real launcher is lock-guarded: a live lock refuses a second start", async () => {
    const { launchQueueSync } = await import("../../src/hub/queue-sync-launch.ts");
    const s = setup();
    writeFileSync(join(s.dir, "queue-sync.lock"), JSON.stringify({ pid: process.pid, start: Date.now() }));
    expect(launchQueueSync(s.dir, "/nonexistent-parity")).toBe(false);
  });
});

describe("parity watch --restart-cmd", () => {
  const CMD = "~/bin/migration-ensure";
  const dead = (at: number, restart: WatchDeps["restart"]) => deps({ at, live: () => false, restart });
  const go = (s: ReturnType<typeof setup>, at: number, spy: ReturnType<typeof vi.fn>) =>
    run(s, dead(at, spy), { restartCmd: CMD });
  const restarts = (dir: string) => readEvents(dir).filter((e) => e.type === "session-restart");

  it("runs once after the crash halt has been open 5 min, then waits", () => {
    const s = setup();
    const spy = vi.fn();
    go(s, T0, spy);
    go(s, T0 + 4 * MIN, spy);
    expect(spy).not.toHaveBeenCalled();
    go(s, T0 + 6 * MIN, spy);
    go(s, T0 + 7 * MIN, spy);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]).toBe(CMD);
    expect(restarts(s.dir)[0]).toMatchObject({ by: "watch", attempt: 1 });
  });

  it("never without the option", () => {
    const s = setup();
    const spy = vi.fn();
    run(s, dead(T0, spy));
    run(s, dead(T0 + 10 * MIN, spy));
    expect(spy).not.toHaveBeenCalled();
  });

  it("never when .parity/frozen exists", () => {
    const s = setup();
    const spy = vi.fn();
    writeFileSync(join(s.dir, "frozen"), "");
    go(s, T0, spy);
    go(s, T0 + 10 * MIN, spy);
    expect(spy).not.toHaveBeenCalled();
  });

  it("never when the phase is done", () => {
    const s = setup("done");
    const spy = vi.fn();
    go(s, T0, spy);
    go(s, T0 + 10 * MIN, spy);
    expect(spy).not.toHaveBeenCalled();
  });

  it("never while a usage-limit halt is open", () => {
    const s = setup();
    const spy = vi.fn();
    writeFileSync(
      join(s.dir, "events.jsonl"),
      `${JSON.stringify({ ts: new Date(T0).toISOString(), type: "halt-start", haltId: "h1", reason: "usage-limit" })}\n`,
    );
    go(s, T0 + 10 * MIN, spy);
    go(s, T0 + 20 * MIN, spy);
    expect(spy).not.toHaveBeenCalled();
  });

  it("never with a live session", () => {
    const s = setup();
    const spy = vi.fn();
    run(s, deps({ at: T0, restart: spy }), { restartCmd: CMD });
    run(s, deps({ at: T0 + 10 * MIN, restart: spy }), { restartCmd: CMD });
    expect(spy).not.toHaveBeenCalled();
  });

  it("backs off 15, 30, 60 min, then gives up after 4 attempts and stops", () => {
    const s = setup();
    const spy = vi.fn();
    go(s, T0, spy);
    let at = T0 + 5 * MIN;
    go(s, at, spy); // 1
    go(s, (at += 14 * MIN), spy); // too early
    expect(spy).toHaveBeenCalledTimes(1);
    go(s, (at += 1 * MIN), spy); // 2 at +15
    go(s, (at += 29 * MIN), spy); // too early
    expect(spy).toHaveBeenCalledTimes(2);
    go(s, (at += 1 * MIN), spy); // 3 at +30
    go(s, (at += 60 * MIN), spy); // 4 at +60
    expect(spy).toHaveBeenCalledTimes(4);
    go(s, (at += 120 * MIN), spy); // gives up
    go(s, (at += 600 * MIN), spy);
    expect(spy).toHaveBeenCalledTimes(4);
    expect(openHalts(readEvents(s.dir))).toMatchObject([{ reason: "crash", detail: "restart gave up" }]);
  });

  it("a heartbeat closes the halt and a later crash starts the count over", () => {
    const s = setup();
    const spy = vi.fn();
    go(s, T0, spy);
    go(s, T0 + 6 * MIN, spy);
    run(s, deps({ at: T0 + 7 * MIN }));
    expect(openHalts(readEvents(s.dir))).toEqual([]);
    go(s, T0 + 8 * MIN, spy);
    go(s, T0 + 14 * MIN, spy);
    expect(restarts(s.dir).map((e) => e.attempt)).toEqual([1, 1]);
  });
});
