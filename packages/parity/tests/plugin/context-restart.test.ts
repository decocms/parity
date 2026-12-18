import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { lineWritten, waitFor as poll } from "../helpers/wait-for.ts";

const root = resolve(__dirname, "..", "..", "..", "..");
const hook = resolve(root, "hooks", "autonomy-loop.mjs");
const lib = (f: string) => resolve(root, "hooks", "lib", f);
const { decideRestart, agentsInFlight, restartConfig, DEFAULT_CONTEXT_TOKENS } = await import(
  lib("restart.mjs")
);
const { paneState } = await import(lib("pane.mjs"));
const { contextFromTranscriptText } = await import(lib("context.mjs"));

const T = Date.parse("2026-03-01T10:00:00Z");
const at = (min: number) => new Date(T + min * 60_000).toISOString();
const state = (extra: Record<string, unknown> = {}, autonomy: Record<string, unknown> = {}) => ({
  phase: "triage",
  round: 2,
  autonomy: { mode: "autonomous", confirmedAt: "2026-01-01T00:00:00Z", ...autonomy },
  ...extra,
});
const base = {
  state: state(),
  events: [{ type: "commit", ts: at(0) }],
  loop: { restartRound: 1 },
  sessionId: "s1",
  resumerWaiting: false,
  jobsLive: false,
  handoverMtimeMs: T + 60_000, // newer than the commit
  contextNow: 200_000,
  env: { tmux: true, headless: true },
};
const run = (p: Record<string, unknown> = {}) => decideRestart({ ...base, ...p });

describe("decideRestart — framework-upgrade (one round, no boundary)", () => {
  const fwup = state({ kind: "framework-upgrade", phase: "framework-upgrade", round: 0 });
  const stops = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ type: "agent-stop", id: `t${i}`, ts: at(0) }));
  const f = (p: Record<string, unknown> = {}) =>
    run({ state: fwup, events: [{ type: "commit", ts: at(0) }, ...stops(3)], loop: {}, ...p });

  it("restarts mid-phase once the context is above the threshold", () => {
    expect(f().action).toBe("restart");
  });
  it("false-positive fixture: a small context keeps the session", () => {
    expect(f({ contextNow: 60_000 })).toMatchObject({ action: "none", reason: "below-threshold" });
  });
  it("never restarts while an agent is in flight: it drains first", () => {
    const events = [
      ...stops(3),
      { type: "agent-start", id: "x", session: "s1", ts: new Date().toISOString() },
    ];
    expect(f({ events })).toMatchObject({ action: "drain" });
  });
  it("one restart per stretch of work: the same epoch never restarts twice, more work may", () => {
    expect(f({ loop: { restartRound: 3 } }).reason).toBe("round-not-advanced");
    expect(f({ loop: { restartRound: 2 } }).action).toBe("restart");
  });
});

describe("decideRestart — framework-upgrade keyed on the phase", () => {
  const stop = (id: string, extra: Record<string, unknown> = {}) => ({ type: "agent-stop", id, ts: at(0), ...extra });
  const cfg = { handoverMtimeMs: T + 60_000, loop: {} };
  it("kind framework-upgrade but phase fix: normal round rules, no mid-round restart", () => {
    const s = state({ kind: "framework-upgrade", phase: "fix", round: 2 });
    expect(run({ state: s, events: [stop("a"), stop("b")], ...cfg })).toMatchObject({ action: "none", reason: "mid-round" });
  });
  it("kind framework: the framework-upgrade phase restarts, and names the epoch", () => {
    const s = state({ kind: "framework", phase: "framework-upgrade", round: 0 });
    expect(run({ state: s, events: [stop("a"), stop("b")], ...cfg })).toMatchObject({ action: "restart", epoch: 2 });
    expect(run({ state: s, events: [stop("a")], ...cfg, handoverMtimeMs: null })).toMatchObject({ action: "block", epoch: 1 });
  });
  it("epoch counts distinct agents that finished ok: double stops, failures and denials are not work", () => {
    const s = state({ phase: "framework-upgrade", round: 0 });
    const events = [
      stop("a"),
      stop("a", { agentId: "x" }), // PostToolUse + SubagentStop for one agent
      stop("b", { ok: false, signal: "denied" }),
      stop("c", { ok: false }),
      { type: "agent-stop", agentId: "bg", ts: at(0) },
    ];
    // agent "c" failed (ok:false) and "b" was denied: only a and bg count
    expect(run({ state: s, events, ...cfg }).epoch).toBe(2);
  });
  it("freshness: agent work without a commit makes an older handover stale", () => {
    const s = state({ phase: "framework-upgrade", round: 0 });
    const events = [{ type: "commit", ts: at(0) }, stop("a", { ts: at(5) })];
    expect(run({ state: s, events, ...cfg, handoverMtimeMs: T + 60_000 })).toMatchObject({ action: "block" });
    expect(run({ state: s, events, ...cfg, handoverMtimeMs: T + 6 * 60_000 })).toMatchObject({ action: "restart" });
  });
  it("a non-upgrade run has no epoch field", () => {
    expect(run().epoch).toBeUndefined();
  });
});

describe("decideRestart — drain then restart", () => {
  const fwup = state({ kind: "framework-upgrade", phase: "framework-upgrade", round: 0 });
  const stops = Array.from({ length: 3 }, (_, i) => ({ type: "agent-stop", id: `t${i}`, ts: at(0) }));
  const busy = [
    { type: "commit", ts: at(0) },
    ...stops,
    { type: "agent-start", id: "x", session: "s1", ts: new Date().toISOString() },
  ];
  const d = (p: Record<string, unknown> = {}) =>
    run({ state: fwup, events: busy, loop: {}, contextNow: 200_000, ...p });

  it("above the threshold with an agent in flight: starts the drain, restarts nothing", () => {
    const r = d();
    expect(r).toMatchObject({ action: "drain", loop: { drainForRestart: true, drainTurns: 0 } });
    expect(r.loop.drainAt).toBeGreaterThan(Date.now() - 5000); // always set: the forced restart's freshness anchor
  });
  it("false-positive fixture: a small context never drains", () => {
    expect(d({ contextNow: 60_000 })).toMatchObject({ action: "none", reason: "agents-running" });
  });
  it("draining with agents still running: waits, counting turns", () => {
    expect(d({ loop: { drainForRestart: true, drainTurns: 0 } })).toMatchObject({
      action: "none",
      reason: "draining",
      loop: { drainTurns: 1 },
    });
  });
  it("drained (no agent in flight): the handover is asked, then the restart clears the flag", () => {
    const events = [{ type: "commit", ts: at(0) }, ...stops];
    const loop = { drainForRestart: true, drainTurns: 2 };
    expect(d({ events, loop, handoverMtimeMs: null }).action).toBe("block");
    expect(d({ events, loop })).toMatchObject({
      action: "restart",
      reason: "drained",
      loop: { drainForRestart: false },
    });
  });
  it("mid-round non-framework run drains and restarts in any phase", () => {
    const s = state({ phase: "fix" }, { contextRestart: { mode: "context", contextTokens: 150000 } });
    const inflight = [{ type: "agent-start", id: "x", session: "s1", ts: new Date().toISOString() }];
    expect(run({ state: s, events: inflight, loop: { restartRound: 1 } }).action).toBe("drain");
    expect(
      run({ state: s, loop: { restartRound: 1, drainForRestart: true } }).reason,
    ).toBe("drained");
  });
  it("hard cap: far above the threshold after enough drain turns, restart with agents in flight", () => {
    const now = Date.now();
    const loop = { drainForRestart: true, drainTurns: 2, drainAt: now - 1000 };
    const handoverMtimeMs = now; // written after the drain began
    expect(d({ loop, contextNow: 200_000 }).reason).toBe("draining"); // not 1.5x yet
    expect(d({ loop, contextNow: 240_000, handoverMtimeMs })).toMatchObject({
      action: "restart",
      reason: "drain-cap",
      loop: { drainForRestart: false },
    });
    // fewer than N turns: keep draining
    expect(d({ loop: { ...loop, drainTurns: 0 }, contextNow: 240_000 }).reason).toBe("draining");
  });
  it("forced restart needs a handover written after the drain began: a stale one or no drainAt is not fresh", () => {
    const now = Date.now();
    const forced = { drainForRestart: true, drainTurns: 2 };
    const f = (loop: object, handoverMtimeMs: number | null) =>
      d({ loop: { ...forced, ...loop }, contextNow: 240_000, handoverMtimeMs });
    expect(f({ drainAt: now - 1000 }, now - 60_000).action).toBe("block"); // older than the drain
    expect(f({ drainAt: now - 1000, handoverAskedRound: 3 }, now - 60_000)).toMatchObject({
      action: "skip",
      reason: "handover-stale",
    });
    expect(f({}, now).action).toBe("block"); // no drainAt: nothing to be newer than
    expect(f({ drainAt: now - 1000 }, now).action).toBe("restart");
  });
  it("deadlock path: a drain flag found in a skipped round, or one that did not advance, is cleared", () => {
    const cleared = { drainForRestart: false, drainTurns: 0 };
    const drained = [{ type: "commit", ts: at(0) }, ...stops]; // nothing in flight
    expect(d({ events: drained, loop: { drainForRestart: true, skippedRound: 3 } })).toMatchObject({
      action: "none",
      reason: "skipped-this-round",
      loop: cleared,
    });
    expect(d({ loop: { drainForRestart: true, restartRound: 3 } })).toMatchObject({
      reason: "round-not-advanced",
      loop: cleared,
    });
    expect(d({ resumerWaiting: true, loop: { drainForRestart: true } })).toMatchObject({
      reason: "usage-limit-pause",
      loop: cleared,
    });
  });
  it("a skipped round never starts a drain", () => {
    expect(d({ loop: { skippedRound: 3 } })).toMatchObject({ action: "none", reason: "skipped-this-round" });
  });
  it("early returns that keep the drain count the turn, and the timeout clears it", () => {
    const loop = { drainForRestart: true, drainTurns: 4, drainAt: Date.now() - 1000 };
    expect(d({ contextNow: null, loop })).toMatchObject({ reason: "agents-running", loop: { drainTurns: 5 } });
    const drained = [{ type: "commit", ts: at(0) }, ...stops];
    expect(d({ events: drained, jobsLive: true, loop })).toMatchObject({
      reason: "job-running",
      loop: { drainTurns: 5 },
    });
    const timedOut = d({ contextNow: null, loop: { ...loop, drainTurns: 12 } });
    expect(timedOut).toMatchObject({
      action: "skip",
      reason: "drain-timeout",
      loop: { drainForRestart: false, drainTurns: 0, skippedRound: 3 },
    });
    expect(d({ contextNow: null, loop: { ...loop, drainAt: Date.now() - 31 * 60_000 } }).reason).toBe(
      "drain-timeout",
    );
  });
  it("context mode, nothing in flight, above the threshold, mid-round: restarts at once", () => {
    const s = state({ phase: "fix" }, { contextRestart: { mode: "context", contextTokens: 150000 } });
    const go = (p: Record<string, unknown>) => run({ state: s, loop: { restartRound: 1 }, ...p });
    expect(go({})).toMatchObject({ action: "restart", reason: "context-threshold" });
    expect(go({ contextNow: 60_000 })).toMatchObject({ action: "none", reason: "mid-round" });
    expect(go({ contextNow: null })).toMatchObject({ action: "none", reason: "mid-round" });
  });
  it("falling back under the threshold, or a skipped restart, clears the flag", () => {
    const loop = { drainForRestart: true };
    expect(d({ loop, contextNow: 60_000 }).loop).toMatchObject({ drainForRestart: false });
    expect(
      d({ events: [{ type: "commit", ts: at(0) }, ...stops], loop: { ...loop, handoverAskedRound: 3 }, handoverMtimeMs: null })
        .loop,
    ).toMatchObject({ drainForRestart: false });
  });
});

describe("decideRestart — table", () => {
  const cases: Array<[string, Record<string, unknown>, string, string]> = [
    ["round advanced + fresh handover → restart", {}, "restart", "round-boundary"],
    [
      "mid-round (round not advanced past last restart)",
      { loop: { restartRound: 2 } },
      "none",
      "round-not-advanced",
    ],
    ["mid-round (phase is not triage)", { state: state({ phase: "fix" }) }, "none", "mid-round"],
    [
      "agents running",
      // real clock: an agent older than the stale bound is a ghost, not in flight
      { events: [{ type: "agent-start", id: "t1", session: "s1", ts: new Date().toISOString() }] },
      "none",
      "agents-running",
    ],
    [
      "a stale unfinished agent does not block",
      { events: [{ type: "agent-start", id: "t1", session: "s1", ts: at(0) }] },
      "restart",
      "round-boundary",
    ],
    ["paused (usage-limit resumer alive)", { resumerWaiting: true }, "none", "usage-limit-pause"],
    ["a live job", { jobsLive: true }, "none", "job-running"],
    ["mode off", { state: state({}, { contextRestart: { mode: "off" } }) }, "none", "off"],
    ["supervised run", { state: { ...state(), autonomy: { mode: "supervised" } } }, "none", "off"],
    ["unconfirmed contract", { state: state({}, { confirmedAt: "" }) }, "none", "off"],
    ["handover missing → block once", { handoverMtimeMs: null }, "block", "handover-requested"],
    ["handover stale → block once", { handoverMtimeMs: T - 1 }, "block", "handover-requested"],
    [
      "handover still stale after asking → skip",
      { handoverMtimeMs: T - 1, loop: { restartRound: 1, handoverAskedRound: 2 } },
      "skip",
      "handover-stale",
    ],
    [
      "handover still missing after asking → skip",
      { handoverMtimeMs: null, loop: { restartRound: 1, handoverAskedRound: 2 } },
      "skip",
      "handover-missing",
    ],
    [
      "already skipped this round → quiet",
      { loop: { restartRound: 1, skippedRound: 2 } },
      "none",
      "skipped-this-round",
    ],
    [
      "no tmux, no claude binary → skip",
      { env: { tmux: false, headless: false } },
      "skip",
      "no-tmux-and-no-claude-binary",
    ],
  ];
  it.each(cases)("%s", (_n, over, action, reason) => {
    expect(run(over)).toMatchObject({ action, reason });
  });

  it("the table is not empty (floor)", () => {
    expect(cases.length).toBeGreaterThanOrEqual(15);
  });

  it("picks tmux over headless, headless when there is no tmux, and records the round", () => {
    expect(run()).toMatchObject({ via: "tmux", loop: { restartRound: 2 } });
    expect(run({ env: { tmux: false, headless: true } }).via).toBe("headless");
  });

  it("mode context: below the threshold nothing, above it a restart, unreadable context skips", () => {
    const s = state({}, { contextRestart: { mode: "context", contextTokens: 150000 } });
    expect(run({ state: s, contextNow: 100_000 })).toMatchObject({
      action: "none",
      reason: "below-threshold",
    });
    expect(run({ state: s, contextNow: 150_000 }).action).toBe("restart");
    expect(run({ state: s, contextNow: null })).toMatchObject({
      action: "skip",
      reason: "context-unreadable",
    });
  });

  it("single restart per round: once recorded, the same round never restarts again", () => {
    const first = run();
    expect(first.action).toBe("restart");
    const again = run({ loop: { restartRound: first.loop.restartRound } });
    expect(again.action).toBe("none");
    // the next round may
    expect(run({ state: state({ round: 3 }), loop: { restartRound: 2 } }).action).toBe("restart");
  });

  it("old state without contextRestart: autonomous defaults to round, supervised to off", () => {
    expect(restartConfig(state())).toEqual({
      mode: "round",
      contextTokens: DEFAULT_CONTEXT_TOKENS,
    });
    expect(restartConfig({ phase: "triage" }).mode).toBe("off");
    expect(
      restartConfig(state({}, { contextRestart: { mode: "bogus", contextTokens: -1 } })),
    ).toEqual({
      mode: "round",
      contextTokens: DEFAULT_CONTEXT_TOKENS,
    });
  });

  it("a start of another session, or one that has stopped, is not in flight", () => {
    const starts = [{ type: "agent-start", id: "t1", session: "other" }];
    expect(agentsInFlight(starts, "s1")).toBe(0);
    const bg = [
      { type: "agent-start", id: "t1", session: "s1" },
      { type: "agent-backgrounded", id: "t1", agentId: "a1" },
    ];
    expect(agentsInFlight(bg, "s1")).toBe(1);
    expect(agentsInFlight([...bg, { type: "agent-stop", agentId: "a1" }], "s1")).toBe(0);
    // a dispatch that never became an agent is closed by an agent-stop signal "orphaned"
    const phantom = [{ type: "agent-start", id: "t9", session: "s1" }];
    expect(agentsInFlight(phantom, "s1")).toBe(1);
    expect(agentsInFlight([...phantom, { type: "agent-orphaned", id: "t9" }], "s1")).toBe(0); // old logs
    expect(agentsInFlight([...phantom, { type: "agent-stop", id: "t9", ok: false, signal: "orphaned" }], "s1")).toBe(0);
  });
});

// Real `tmux capture-pane` screens from Claude Code 2.1.326 (a scratch repo,
// copied verbatim apart from an account usage banner), with the cursor tmux
// reported for each. The detector is calibrated on these, not on guesses.
const pane = (n: string) =>
  readFileSync(resolve(__dirname, "fixtures", "panes", `${n}.txt`), "utf8");
const REAL: Array<[string, { x: number; y: number } | undefined, string]> = [
  ["idle-placeholder", { x: 2, y: 47 }, "idle"], // fresh session: dim placeholder text after the prompt
  ["idle-after-turn", { x: 2, y: 47 }, "idle"],
  ["idle-ghost", { x: 2, y: 47 }, "idle"], // Claude Code's dim prompt suggestion as plain `capture-pane -p` prints it (the form the code receives: no escapes); the cursor stays at x=2
  ["busy", { x: 2, y: 47 }, "busy"], // same empty prompt, a Stop hook running, "esc to interrupt"
  ["typed", { x: 12, y: 47 }, "unknown"], // "half typed" in the input, never typed over
  ["slash-menu", { x: 7, y: 47 }, "unknown"], // "/help" typed, the suggestion menu open
  ["help-dialog", { x: 9, y: 30 }, "dialog"],
  ["usage-dialog", { x: 31, y: 3 }, "unknown"], // no prompt on screen: not idle
  ["trust-dialog", undefined, "dialog"],
  ["security-dialog", undefined, "dialog"],
  ["theme-dialog", undefined, "unknown"],
];

describe("paneState against real Claude Code screens", () => {
  it.each(REAL)("%s", (name, cursor, want) => {
    expect(paneState(pane(name), cursor)).toBe(want);
  });
  it("the fixtures are there (floor) and every non-idle screen is refused", () => {
    expect(REAL.length).toBeGreaterThanOrEqual(10);
    const idle = REAL.filter(([, , w]) => w === "idle").length;
    expect(idle).toBe(3);
    // without a cursor the detector cannot tell an empty prompt from typed text
    expect(paneState(pane("idle-placeholder"))).toBe("unknown");
  });
  it("synthetic: a permission dialog is a dialog", () => {
    expect(paneState("Do you want to proceed?\n❯ 1. Yes\n  2. No")).toBe("dialog");
    expect(paneState("")).toBe("unknown");
  });
});

describe("context reading", () => {
  it("context = input side of the last assistant message with usage; null otherwise", () => {
    const line = (o: object) => JSON.stringify(o);
    const text = [
      line({
        type: "assistant",
        message: {
          usage: { input_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 100 },
        },
      }),
      line({
        type: "assistant",
        message: {
          usage: { input_tokens: 2, cache_read_input_tokens: 20, cache_creation_input_tokens: 200 },
        },
      }),
      line({ type: "user", message: {} }),
    ].join("\n");
    expect(contextFromTranscriptText(text)).toBe(222);
    expect(contextFromTranscriptText("garbage\n")).toBeNull();
  });
});

describe("the Stop hook, end to end with fake binaries", () => {
  function setup(
    stateObj: unknown,
    opts: { handover?: boolean | "stale"; events?: object[] } = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), "parity-ctx-"));
    const pd = join(dir, ".parity");
    mkdirSync(join(pd, "rounds"), { recursive: true });
    writeFileSync(join(pd, "migration.json"), JSON.stringify(stateObj));
    // The round already has its summary, so these tests reach the restart step; the summary ask has its own tests.
    const ev = opts.events ?? [
      { ts: new Date(Date.now() - 60_000).toISOString(), type: "commit" },
      { ts: new Date(Date.now() - 59_000).toISOString(), type: "round-summary", round: 2 },
    ];
    writeFileSync(join(pd, "events.jsonl"), `${ev.map((e) => JSON.stringify(e)).join("\n")}\n`);
    if (opts.handover) {
      const h = join(pd, "rounds", "handover.md");
      writeFileSync(h, "handover");
      if (opts.handover === "stale") utimesSync(h, 1, 1);
    }
    writeFileSync(join(pd, "loop.json"), JSON.stringify({ restartRound: 1 }));
    return { dir, pd };
  }
  const bin = (dir: string, name: string, body: string) => {
    const f = join(dir, name);
    writeFileSync(f, `#!/bin/sh\n${body}\n`);
    chmodSync(f, 0o755);
    return f;
  };
  const fire = (dir: string, env: Record<string, string>) =>
    execFileSync("node", [hook], {
      input: JSON.stringify({ hook_event_name: "Stop", cwd: dir, session_id: "s1" }),
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? "",
        PARITY_RESTART_POLL_MS: "30",
        PARITY_RESTART_PARENT_WAIT_MS: "100",
        ...env,
      },
    }).toString();
  const events = (pd: string) =>
    readFileSync(join(pd, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  const waitFor = async (cond: () => boolean) => expect(await poll(cond)).toBe(true);
  // The detached helper is done once its event is written AND it has released its lock (its
  // `exit` handler): the event is written while it still holds it.
  const helperDone = (pd: string, type: string) =>
    waitFor(
      () =>
        events(pd).some((e) => e.type === type) && !existsSync(join(pd, "context-restart.lock")),
    );

  it("round summary: asked once before the handover, then reported missing and the loop goes on", () => {
    const { dir, pd } = setup(state(), {
      handover: true,
      events: [{ ts: new Date(Date.now() - 60_000).toISOString(), type: "commit" }],
    });
    const env = { PARITY_CLAUDE_BIN: "/bin/echo" };
    const first = JSON.parse(fire(dir, env));
    expect(first.reason).toContain("round-summary");
    expect(JSON.parse(readFileSync(join(pd, "loop.json"), "utf8")).summaryAskedRound).toBe(2);
    expect(fire(dir, env)).not.toContain("round-summary"); // still missing: say so, no second block
    expect(events(pd).filter((e) => e.note === "round-summary-missing")).toHaveLength(1);
    fire(dir, env);
    expect(events(pd).filter((e) => e.note === "round-summary-missing")).toHaveLength(1);
  });

  it("round summary: no ask when this round already has one, or mid-round", () => {
    const e = [{ ts: new Date(Date.now() - 60_000).toISOString(), type: "round-summary", round: 2 }];
    const { dir } = setup(state(), { handover: true, events: e });
    expect(fire(dir, { PARITY_CLAUDE_BIN: "/bin/echo" })).not.toContain("round-summary");
    const mid = setup({ ...state(), phase: "fix" }, { events: [] });
    expect(fire(mid.dir, {})).not.toContain("round-summary");
  });

  it("stale handover: blocks once with the instruction, then skips with an event and keeps looping", () => {
    const { dir, pd } = setup(state(), { handover: "stale" });
    const env = { PARITY_CLAUDE_BIN: "/bin/echo" };
    const first = JSON.parse(fire(dir, env));
    expect(first.reason).toContain("handover.md");
    const second = JSON.parse(fire(dir, env)); // loop as before: a normal continuation
    expect(second.reason).toContain("autonomous loop");
    expect(events(pd).filter((e) => e.type === "context-restart-skipped")).toEqual([
      expect.objectContaining({ round: 2, reason: "handover-stale" }),
    ]);
    // and it stays quiet afterwards
    fire(dir, env);
    expect(events(pd).filter((e) => e.type === "context-restart-skipped")).toHaveLength(1);
  });

  it("headless: fresh session (no --resume) running /parity:resume, logged, one restart per round", async () => {
    const { dir, pd } = setup(state(), { handover: true });
    const claude = bin(dir, "claude-fake", `echo "$@" >> "${join(dir, "args.txt")}"`);
    const out = fire(dir, { PARITY_CLAUDE_BIN: claude });
    expect(out).toBe(""); // the turn ends; no block
    await helperDone(pd, "context-restart");
    expect(events(pd).find((e) => e.type === "context-restart")).toMatchObject({
      round: 2,
      via: "headless",
      sessionBefore: "s1",
    });
    await waitFor(() => lineWritten(join(dir, "args.txt")));
    const args = readFileSync(join(dir, "args.txt"), "utf8");
    expect(args).toContain("-p /parity:resume");
    expect(args).not.toContain("--resume");
    expect(JSON.parse(readFileSync(join(pd, "loop.json"), "utf8")).restartRound).toBe(2);
    // same round again: no second restart
    expect(fire(dir, { PARITY_CLAUDE_BIN: claude })).toContain("autonomous loop");
  });

  it("tmux: sends /clear then /parity:resume to the pane, literally, Enter separately, only when idle", async () => {
    const { dir, pd } = setup(state(), { handover: true });
    const log = join(dir, "tmux.log");
    const tmux = bin(
      dir,
      "tmux-fake",
      `if [ "$1" = capture-pane ]; then printf '%s\\n' '' '' '────────────────' '❯ ' '────────────────' '  ⏵⏵ accept edits on (shift+tab to cycle)'; elif [ "$1" = display-message ]; then echo "2 3"; else echo "$@" >> "${log}"; fi`,
    );
    fire(dir, {
      PARITY_TMUX_BIN: tmux,
      TMUX: "x,1,0",
      TMUX_PANE: "%7",
      PARITY_CLAUDE_BIN: "/bin/echo",
    });
    await helperDone(pd, "context-restart");
    expect(events(pd).find((e) => e.type === "context-restart")?.via).toBe("tmux");
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
      "send-keys -t %7 -l /clear",
      "send-keys -t %7 Enter",
      "send-keys -t %7 -l /parity:resume",
      "send-keys -t %7 Enter",
    ]);
  });

  it("tmux: a dialog on the pane is never typed into; the helper gives up with an event", async () => {
    const { dir, pd } = setup(state(), { handover: true });
    const log = join(dir, "tmux.log");
    const tmux = bin(
      dir,
      "tmux-fake",
      `if [ "$1" = capture-pane ]; then printf '%s\\n' 'Do you want to proceed?' '❯ 1. Yes'; elif [ "$1" = display-message ]; then echo "2 1"; else echo "$@" >> "${log}"; fi`,
    );
    fire(dir, {
      PARITY_TMUX_BIN: tmux,
      TMUX: "x,1,0",
      TMUX_PANE: "%7",
      PARITY_CLAUDE_BIN: "/bin/echo",
    });
    await helperDone(pd, "context-restart-skipped");
    expect(events(pd).find((e) => e.type === "context-restart-skipped")).toMatchObject({
      reason: "dialog-open",
    });
    expect(existsSync(log)).toBe(false);
  });

  describe("a drain, through the real hook", () => {
    const busy = () => [
      { ts: new Date(Date.now() - 60_000).toISOString(), type: "commit" },
      { ts: new Date(Date.now() - 59_000).toISOString(), type: "round-summary", round: 2 },
      { ts: new Date().toISOString(), type: "agent-start", id: "x", session: "s1" },
    ];
    const ctxState = () => state({ phase: "fix" }, { contextRestart: { mode: "context", contextTokens: 150000 } });
    const stop = (dir: string, extra: object) => {
      const tp = join(dir, "t.jsonl");
      writeFileSync(
        tp,
        `${JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 200000 } } })}\n`,
      );
      return execFileSync("node", [hook], {
        input: JSON.stringify({ hook_event_name: "Stop", cwd: dir, session_id: "s1", transcript_path: tp, ...extra }),
        cwd: dir,
        env: { PATH: process.env.PATH ?? "" },
      }).toString();
    };
    const loopOf = (pd: string) => JSON.parse(readFileSync(join(pd, "loop.json"), "utf8"));

    it("background-work stop: the drain block marks the loop continued, so the re-entry is not foreign", () => {
      const { dir, pd } = setup(ctxState(), { events: busy() });
      const bg = { background_tasks: [{ id: "b1", status: "running" }] };
      const out = JSON.parse(stop(dir, bg));
      expect(out.reason).toContain("parity context drain");
      expect(loopOf(pd)).toMatchObject({ drainForRestart: true, continued: true });
      // the re-entry of our own block: still draining, not "foreign-reentry"
      stop(dir, { ...bg, stop_hook_active: true });
      expect(events(pd).filter((e) => e.reason === "foreign-reentry")).toEqual([]);
    });

    it("while draining, a continuation carries the drain instruction, never 'then dispatch'", () => {
      const { dir, pd } = setup(ctxState(), { events: busy() });
      writeFileSync(
        join(pd, "loop.json"),
        JSON.stringify({ restartRound: 1, drainForRestart: true, drainTurns: 0, drainAt: Date.now() }),
      );
      const out = JSON.parse(stop(dir, {}));
      expect(out.reason).toContain("parity context drain");
      expect(out.reason).not.toContain("then dispatch");
      expect(loopOf(pd).drainTurns).toBe(1);
    });
  });

  it("single instance: a live holder's lock is left alone, a dead holder's is taken over", () => {
    const { dir, pd } = setup(state(), { handover: true });
    const lock = join(pd, "context-restart.lock");
    const helper = (env: Record<string, string>) =>
      execFileSync(
        "node",
        [
          resolve(root, "hooks", "context-restart.mjs"),
          JSON.stringify({ parityDir: pd, cwd: dir, via: "headless", round: 2, parentPid: 0 }),
        ],
        { env: { PATH: process.env.PATH ?? "", ...env } },
      );
    const claude = bin(dir, "claude-fake", "true");
    const live = JSON.stringify({ pid: process.pid, start: Date.now(), pst: "", token: "live" });
    writeFileSync(lock, live);
    helper({ PARITY_CLAUDE_BIN: claude });
    expect(readFileSync(lock, "utf8")).toBe(live);
    expect(events(pd).some((e) => e.type === "context-restart")).toBe(false);
    writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, token: "dead" }));
    helper({ PARITY_CLAUDE_BIN: claude });
    expect(events(pd).filter((e) => e.type === "context-restart")).toHaveLength(1);
    expect(existsSync(lock)).toBe(false); // released on exit, its own token
  });

  it("neither tmux nor a claude binary: skip event, the loop continues as before", () => {
    const { dir, pd } = setup(state(), { handover: true });
    const out = JSON.parse(fire(dir, { PARITY_CLAUDE_BIN: "no-such-binary-xyz" }));
    expect(out.reason).toContain("autonomous loop");
    expect(events(pd).at(-1)).toMatchObject({
      type: "context-restart-skipped",
      reason: "no-tmux-and-no-claude-binary",
    });
  });

  it("a paused run, a mid-round stop and mode off never restart", () => {
    const paused = setup(state(), { handover: true });
    writeFileSync(join(paused.pd, "paused.json"), JSON.stringify({ pid: process.pid }));
    expect(fire(paused.dir, { PARITY_CLAUDE_BIN: "/bin/echo" })).toBe("");
    for (const s of [state({ phase: "fix" }), state({}, { contextRestart: { mode: "off" } })]) {
      const { dir, pd } = setup(s, { handover: true });
      const out = fire(dir, { PARITY_CLAUDE_BIN: "/bin/echo" });
      expect(out).toContain("autonomous loop");
      expect(events(pd).some((e) => e.type.startsWith("context-restart"))).toBe(false);
    }
  });
});

describe("plugin text", () => {
  const read = (...s: string[]) => readFileSync(resolve(root, ...s), "utf8");
  it("the context-budget block lives in one shared reference that the heavy agents point at", () => {
    const ref = read("skills", "knowledge-map", "context-budget.md");
    expect(ref).toContain("Never read");
    const agents = ["porter", "fixer", "reviewer", "security"];
    expect(agents.length).toBe(4);
    for (const a of agents) {
      const t = read("agents", `${a}.md`);
      expect(t).toContain("skills/knowledge-map/context-budget.md");
      expect(t).not.toContain("averaged 70 turns");
    }
  });
  it("resume reads the handover first; the round end writes it; the contract documents the field", () => {
    // read through the one reader (`parity state get`), not by opening the file
    expect(read("commands", "resume.md")).toContain("parity state get rounds/handover.md");
    expect(read("skills", "migration-orchestrator", "phases", "parity.md")).toContain(
      "handover.md",
    );
    const skill = read("skills", "migration-orchestrator", "SKILL.md");
    expect(skill).toContain("contextRestart");
    expect(skill).toContain("context-restart.mjs");
  });
  it("while draining nothing is dispatched: admission text and drain wiring are documented", () => {
    const tf = read("skills", "migration-orchestrator", "phases", "triage-fix.md");
    expect(tf).toMatch(/drainForRestart[\s\S]{0,200}do NOT dispatch/);
    expect(read("skills", "migration-orchestrator", "phases", "framework-upgrade.md")).toContain(
      "drainForRestart",
    );
    expect(read("skills", "migration-orchestrator", "SKILL.md")).toContain("Drain, then restart");
    expect(read("hooks", "autonomy-loop.mjs")).toContain("context-drain");
  });
});
