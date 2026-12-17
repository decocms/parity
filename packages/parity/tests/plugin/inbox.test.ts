import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "..", "..", "..", "..");
const hook = resolve(root, "hooks", "autonomy-loop.mjs");

const autonomous = (extra: Record<string, unknown> = {}) => ({
  phase: "fix",
  round: 2,
  currentPage: "/",
  budget: { fixRounds: 6 },
  autonomy: { mode: "autonomous", confirmedAt: "2026-01-01T00:00:00Z", decisions: "delegated" },
  ...extra,
});

function setup(state: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "parity-inbox-"));
  const pd = join(dir, ".parity");
  mkdirSync(pd);
  writeFileSync(join(pd, "migration.json"), JSON.stringify(state));
  return { dir, pd };
}
const task = (pd: string, id: string, text: string) =>
  appendFileSync(
    join(pd, "inbox.jsonl"),
    `${JSON.stringify({ id, ts: "x", text, from: "owner", via: "web" })}\n`,
  );
const fire = (dir: string, payload: object = {}, env: Record<string, string> = {}) =>
  execFileSync("node", [hook], {
    input: JSON.stringify({ hook_event_name: "Stop", cwd: dir, ...payload }),
    cwd: dir,
    env: { ...process.env, ...env },
  }).toString();
const events = (pd: string) =>
  existsSync(join(pd, "events.jsonl"))
    ? readFileSync(join(pd, "events.jsonl"), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
const received = (pd: string) =>
  events(pd).filter((e) => e.type === "task-status" && e.status === "received");

describe("Stop hook — owner inbox delivery", () => {
  it("delivers once: block message carries the text, `received` is emitted, the cursor advances", () => {
    const { dir, pd } = setup(autonomous());
    task(pd, "t-001", "move the data layer to round 5");
    task(pd, "t-002", "fix the footer links");
    const out = JSON.parse(fire(dir));
    expect(out.decision).toBe("block");
    expect(out.reason).toContain("[t-001]");
    expect(out.reason).toContain("move the data layer to round 5");
    expect(out.reason).toContain("[t-002]");
    expect(out.reason).toContain("task-status");
    expect(out.reason).toContain("autonomous loop"); // the loop's own message still goes out
    expect(received(pd).map((e) => e.task)).toEqual(["t-001", "t-002"]); // floor + order
    expect(readFileSync(join(pd, "inbox.cursor"), "utf8").trim()).toBe("t-002");
    // second stop: nothing new, no repeat delivery
    expect(fire(dir)).not.toContain("owner task");
    expect(received(pd)).toHaveLength(2);
    // a third item is delivered alone
    task(pd, "t-003", "also this");
    const again = JSON.parse(fire(dir));
    expect(again.reason).toContain("[t-003]");
    expect(again.reason).not.toContain("[t-001]");
    expect(received(pd)).toHaveLength(3);
  });

  it("repeats the optional context in the delivery message; a plain item stays plain", () => {
    const { dir, pd } = setup(autonomous());
    appendFileSync(
      join(pd, "inbox.jsonl"),
      `${JSON.stringify({ id: "t-001", ts: "x", text: "fix this", from: "owner", via: "web", component: "header", page: "/", selector: "#h", side: "cand", viewport: "mobile", screenshot: "/tmp/s.png" })}\n`,
    );
    task(pd, "t-002", "plain");
    const reason = JSON.parse(fire(dir)).reason as string;
    for (const k of [
      'component="header"',
      'page="/"',
      'selector="#h"',
      'side="cand"',
      'viewport="mobile"',
      'screenshot="/tmp/s.png"',
    ])
      expect(reason).toContain(k);
    expect(reason).toContain('[t-002] "plain".'); // no context braces on an old-shape line
  });

  it("a hub chat message is relayed to its agent with SendMessage, never handed over as a task", () => {
    const { dir, pd } = setup(autonomous());
    writeFileSync(
      join(pd, "events.jsonl"),
      [
        {
          ts: "x",
          type: "agent-start",
          agent: "parity:fixer",
          id: "d-1",
          description: "Home shelf fix",
        },
        { ts: "x", type: "agent-backgrounded", id: "d-1", agentId: "ag7" },
      ]
        .map((e) => `${JSON.stringify(e)}\n`)
        .join(""),
    );
    appendFileSync(
      join(pd, "inbox.jsonl"),
      `${JSON.stringify({ id: "t-001", ts: "x", text: "use the prod icon", from: "owner", via: "web", kind: "message", to: "d-1" })}\n`,
    );
    appendFileSync(
      join(pd, "inbox.jsonl"),
      `${JSON.stringify({ id: "t-002", ts: "x", text: "status?", from: "owner", via: "web", kind: "message", to: "orchestrator" })}\n`,
    );
    const reason = JSON.parse(fire(dir)).reason as string;
    expect(reason).toContain("owner MESSAGE [t-001]");
    expect(reason).toContain("SendMessage");
    expect(reason).toContain("agent id ag7");
    expect(reason).toContain('"use the prod icon"');
    expect(reason).toContain("owner MESSAGE [t-002] to you");
    expect(reason).not.toContain("owner task(s)");
  });

  it("hands a chat message over MID-TURN on the main thread, once, and the Stop hook does not repeat it", () => {
    const { dir, pd } = setup(autonomous());
    const mid = resolve(root, "hooks", "deliver-messages.mjs");
    const post = (payload: object = {}) =>
      execFileSync("node", [mid], {
        input: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Read", cwd: dir, ...payload }),
        cwd: dir,
      }).toString();
    const msg = (id: string, text: string) =>
      appendFileSync(
        join(pd, "inbox.jsonl"),
        `${JSON.stringify({ id, ts: "x", text, from: "owner", via: "web", kind: "message", to: "orchestrator" })}\n`,
      );
    msg("t-001", "how is the PDP going?");
    task(pd, "t-002", "add a card for the footer");
    // A subagent's tool call never carries it: the orchestrator is the one who answers.
    expect(post({ agent_type: "parity:runner" })).toBe("");
    const ctx = JSON.parse(post()).hookSpecificOutput;
    expect(ctx.hookEventName).toBe("PostToolUse");
    expect(ctx.additionalContext).toContain("owner MESSAGE [t-001] to you");
    expect(ctx.additionalContext).toContain("how is the PDP going?");
    expect(ctx.additionalContext).not.toContain("t-002"); // a task waits for the Stop hook's bookkeeping
    expect(post()).toBe(""); // once
    const reason = JSON.parse(fire(dir)).reason as string;
    expect(reason).toContain("[t-002]");
    expect(reason).not.toContain("[t-001]");
  });

  it("beats a background-work stop (a new task is new work) and keeps the loop judging on progress", () => {
    const { dir, pd } = setup(autonomous());
    const bg = { background_tasks: [{ id: "a1", type: "subagent", status: "running" }] };
    expect(fire(dir, bg)).toBe(""); // control: without a task, this is a stop
    task(pd, "t-001", "urgent");
    const out = JSON.parse(fire(dir, bg));
    expect(out.decision).toBe("block");
    expect(out.reason).toContain("urgent");
    expect(events(pd).some((e) => e.type === "loop-stop" && e.round === 2)).toBe(true); // the earlier stop, not a new one
    expect(JSON.parse(readFileSync(join(pd, "loop.json"), "utf8"))).toMatchObject({
      continued: true,
      noProgress: 0,
    });
  });

  it("beats parked-only", () => {
    const { dir, pd } = setup(autonomous());
    appendFileSync(
      join(pd, "events.jsonl"),
      `${JSON.stringify({ ts: "x", type: "run-parked" })}\n`,
    );
    expect(fire(dir)).toBe("");
    task(pd, "t-001", "new thing");
    expect(JSON.parse(fire(dir)).reason).toContain("new thing");
  });

  it("is NOT delivered during a usage-limit pause, and goes out when the pause ends", () => {
    const { dir, pd } = setup(autonomous());
    writeFileSync(join(pd, "paused.json"), JSON.stringify({ pid: process.pid }));
    task(pd, "t-001", "wait for me");
    expect(fire(dir)).toBe("");
    expect(existsSync(join(pd, "inbox.cursor"))).toBe(false);
    expect(received(pd)).toHaveLength(0);
    writeFileSync(join(pd, "paused.json"), JSON.stringify({ pid: 2 ** 22 + 12345 })); // a dead resumer
    expect(JSON.parse(fire(dir)).reason).toContain("wait for me");
  });

  it("a supervised run gets it too, as a plain block without the loop's continue message", () => {
    const { dir, pd } = setup(autonomous({ autonomy: { mode: "supervised" } }));
    task(pd, "t-001", "from the phone");
    const out = JSON.parse(fire(dir));
    expect(out.reason).toContain("from the phone");
    expect(out.reason).not.toContain("autonomous loop");
    expect(fire(dir)).toBe("");
    expect(received(pd)).toHaveLength(1);
  });

  it("no inbox, a finished run, and an unwritable cursor change nothing (false-positive fixtures)", () => {
    const quiet = setup(autonomous({ autonomy: { mode: "supervised" } }));
    expect(fire(quiet.dir)).toBe("");
    const done = setup(autonomous({ phase: "done" }));
    task(done.pd, "t-001", "x");
    expect(fire(done.dir)).toBe("");
    const stuck = setup(autonomous({ autonomy: { mode: "supervised" } }));
    task(stuck.pd, "t-001", "x");
    mkdirSync(join(stuck.pd, "inbox.cursor")); // a directory where the cursor goes
    expect(fire(stuck.dir)).toBe(""); // cannot advance the cursor → would repeat forever → does not block
  });

  it("records the pane for `parity task add` to wake", () => {
    const { dir, pd } = setup(autonomous());
    fire(dir, {}, { TMUX_PANE: "%9", TMUX: "/tmp/tmux-1/default,123,0" });
    expect(JSON.parse(readFileSync(join(pd, "pane.json"), "utf8"))).toMatchObject({
      pane: "%9",
      socket: "/tmp/tmux-1/default",
    });
  });
});

describe("Stop hook — owner budget requests", () => {
  const budget = (pd: string, id: string, fixRounds: number) =>
    appendFileSync(
      join(pd, "inbox.jsonl"),
      `${JSON.stringify({ id, ts: "x", text: `raise to ${fixRounds}`, kind: "budget", fixRounds, from: "owner", via: "hub" })}\n`,
    );

  it("tells the orchestrator to apply a raise, and a spent budget no longer ends the run", () => {
    const { dir, pd } = setup(autonomous({ phase: "triage", round: 7, budget: { fixRounds: 6 } }));
    expect(fire(dir)).toBe(""); // control: fix-round-budget stop
    budget(pd, "b-001", 10);
    const reason = JSON.parse(fire(dir)).reason as string;
    expect(reason).toContain("BUDGET request [b-001]");
    expect(reason).toContain("budget-change");
    expect(reason).toContain('"to":10');
    expect(reason).toContain("back to `triage`");
    expect(received(pd).map((e) => e.task)).toEqual(["b-001"]);
  });

  it("refuses a request at or below the rounds used", () => {
    const { dir, pd } = setup(autonomous({ phase: "triage", round: 7, budget: { fixRounds: 6 } }));
    budget(pd, "b-001", 7);
    const reason = JSON.parse(fire(dir)).reason as string;
    expect(reason).toContain("refuse it");
    expect(reason).not.toContain("Apply it");
  });
});
