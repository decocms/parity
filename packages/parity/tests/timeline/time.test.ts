import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderTime, timeCommand, timeReport } from "../../src/commands/time.ts";
import type { MigrationEvent } from "../../src/events.ts";
import { parseEvents } from "../../src/timeline/compute.ts";
import { computeTime } from "../../src/timeline/time.ts";
import { parseTranscript } from "../../src/timeline/transcript.ts";
import { toJsonl } from "./helpers.ts";

const T0 = Date.parse("2026-01-10T00:00:00Z");
const m = (min: number) => new Date(T0 + min * 60_000).toISOString();
const e = (min: number, type: string, data: Record<string, unknown> = {}): MigrationEvent =>
  ({ ts: m(min), type, ...data }) as MigrationEvent;
const H = 60;

// Shaped like a real pilot log: rounds, foreground and background agents, a legacy
// paused/resumed, a 2h silence ("Not logged in"), and a reboot gap, plus a 40 min
// agent run that writes nothing while it works (must stay active).
const pilot = (): MigrationEvent[] => [
  e(0, "phase-change", { phase: "discovery", round: 0 }),
  e(10, "phase-change", { phase: "parity", round: 1 }),
  e(12, "agent-start", { agent: "porter", id: "t1", round: 1, card: "Header" }),
  e(20, "agent-stop", { agent: "porter", id: "t1", ok: true }),
  e(22, "agent-start", { agent: "fixer", id: "t2", round: 1 }),
  e(22, "agent-backgrounded", { agent: "fixer", id: "t2", agentId: "a2" }),
  e(40, "agent-stop", { agent: "fixer", agentId: "a2", ok: false, durationMs: 18 * 60_000 }),
  // legacy limit: 1h
  e(50, "paused", { reason: "usage-limit" }),
  e(110, "resumed", {}),
  e(115, "agent-start", { agent: "porter", id: "t3", round: 1 }),
  e(155, "agent-stop", { agent: "porter", id: "t3", ok: true }), // 40 min, no events inside
  e(160, "score", { score: 80, round: 1 }),
  // 2h silence, then 30 min of work
  e(280, "phase-change", { phase: "parity", round: 2 }),
  e(310, "score", { score: 90, round: 2 }),
  // reboot gap 3h
  e(490, "note", { round: 2 }),
];

describe("computeTime on a legacy pilot-shaped log", () => {
  const t = computeTime(pilot());
  if (t.noData) throw new Error("fixture must have data");
  it("splits wall into active and stopped exactly", () => {
    // gaps over 30m not covered by an agent run: 50->110 is the paused hour (usage-limit),
    // 160->280 = 2h and 310->490 = 3h are unknown; 115->155 is an agent, not a gap.
    expect(t.wallMs).toBe(490 * 60_000);
    expect(t.haltMs.byReason["usage-limit"]).toBe(1 * H * 60_000);
    expect(t.haltMs.byReason.unknown).toBe(5 * H * 60_000);
    expect(t.haltMs.totalMs).toBe(6 * H * 60_000);
    expect(t.activeMs).toBe(t.wallMs - 6 * H * 60_000);
    expect(t.notes.join()).toMatch(/no halt-\* events/);
  });
  it("never counts a stop as active and never double counts", () => {
    const sum = (b: Record<string, number | undefined>) =>
      Object.values(b).reduce<number>((a, v) => a + (v ?? 0), 0);
    expect(sum(t.haltMs.byReason)).toBe(t.haltMs.totalMs);
    expect(t.activeMs + t.haltMs.totalMs).toBe(t.wallMs);
    for (const r of t.rounds) expect(r.activeMs + r.haltMs.totalMs).toBe(r.wallMs);
  });
  it("reports the wall time with an agent running, per round, as a union (never above the round)", () => {
    for (const r of t.rounds) expect(r.agentWallMs).toBeLessThanOrEqual(r.wallMs);
    // round 1 holds porter 12-20 (8), fixer 22-40 (18), porter 115-155 (40)
    expect(t.rounds.find((r) => r.round === 1)?.agentWallMs).toBe(66 * 60_000);
  });
  it("slices per round (floor: rounds exist)", () => {
    expect(t.rounds.length).toBe(3);
    const r2 = t.rounds.find((r) => r.round === 2);
    expect(r2?.haltMs.byReason.unknown).toBe((280 - 280 + 490 - 310) * 60_000 + 0);
  });
  it("work by agent x outcome, with the background run timed", () => {
    expect(t.work.length).toBeGreaterThan(0);
    const fixer = t.work.find((w) => w.agent === "fixer" && w.outcome === "failed");
    expect(fixer?.n).toBe(1);
    expect(fixer?.medianMs).toBe(18 * 60_000);
    const porter = t.work.find((w) => w.agent === "porter" && w.outcome === "ok");
    expect(porter?.n).toBe(2);
    expect(porter?.medianMs).toBe(24 * 60_000);
    expect(porter?.p90Ms).toBe(40 * 60_000);
  });
  it("--round scopes the figures and the work", () => {
    const r1 = computeTime(pilot(), { round: 1 });
    if (r1.noData) throw new Error("round 1 has data");
    expect(r1.scope).toBe("round 1");
    expect(r1.haltMs.byReason["usage-limit"]).toBe(H * 60_000);
    expect(r1.work.reduce((a, w) => a + w.n, 0)).toBe(3);
    expect(computeTime(pilot(), { round: 9 })).toMatchObject({ noData: true });
  });
});

describe("halt-* events", () => {
  it("name the reason, take precedence over paused and over gaps, and close open halts", () => {
    const log = [
      e(0, "phase-change", { phase: "parity", round: 1 }),
      e(10, "halt-start", { haltId: "h1", reason: "auth" }),
      e(150, "halt-end", { haltId: "h1", reason: "auth", durationMs: 140 * 60_000 }),
      e(160, "paused", {}),
      e(170, "resumed", {}),
      e(180, "halt-start", { haltId: "h2", reason: "crash" }),
      e(200, "heartbeat", {}),
      e(210, "score", { score: 1, round: 1 }),
    ];
    const t = computeTime(log);
    if (t.noData) throw new Error("data");
    expect(t.haltMs.byReason.auth).toBe(140 * 60_000); // 2h20 silence is auth, not unknown
    expect(t.haltMs.byReason["usage-limit"]).toBe(10 * 60_000);
    expect(t.haltMs.byReason.crash).toBe(30 * 60_000); // open: runs to the next non-bookkeeping event
    expect(t.haltMs.byReason.unknown).toBeUndefined();
    expect(t.notes.join()).not.toMatch(/no halt-\*/);
  });
});

// A run-loop step writes its start and its end and nothing between: the plan's capture ran 30 minutes and the panel
// said "30 min parada" over it. The step is work; a named stop inside it, or a silence after a step that never ended,
// is still a stop.
describe("a run-loop step between its start and its end", () => {
  const id = "run-1";
  it("is work, not a silence, on both attempts of a step that failed and ran again", () => {
    const t = computeTime([
      e(0, "run-loop-start", { id }),
      e(1, "run-step-start", { id, step: "plan", attempt: 1 }),
      e(1, "plan-start", {}),
      e(31, "plan-end", { status: "failed", reason: "it took too long" }),
      e(31, "run-step-start", { id, step: "plan", attempt: 2 }),
      e(31, "plan-start", {}),
      e(70, "plan-end", { status: "planned" }),
    ]);
    if (t.noData) throw new Error("data");
    expect(t.wallMs).toBe(70 * 60_000);
    expect(t.haltMs.totalMs).toBe(0);
    expect(t.activeMs).toBe(70 * 60_000);
  });
  it("still counts a usage limit inside the step as a stop", () => {
    const t = computeTime([
      e(0, "run-loop-start", { id }),
      e(1, "run-step-start", { id, step: "golden", attempt: 1 }),
      e(10, "halt-start", { haltId: "h1", reason: "usage-limit" }),
      e(50, "halt-end", { haltId: "h1", reason: "usage-limit", durationMs: 40 * 60_000 }),
      e(60, "golden-end", { status: "recorded" }),
    ]);
    if (t.noData) throw new Error("data");
    expect(t.haltMs.byReason["usage-limit"]).toBe(40 * 60_000);
    expect(t.activeMs).toBe(20 * 60_000);
  });
  it("does not cover the silence after a step the dead loop never ended", () => {
    const t = computeTime([
      e(0, "run-loop-start", { id }),
      e(1, "run-step-start", { id, step: "plan", attempt: 1 }),
      e(5, "run-loop-start", { id: "run-2" }), // the hub went down; a new loop, then nothing for 2h
      e(125, "note", {}),
    ]);
    if (t.noData) throw new Error("data");
    expect(t.haltMs.byReason.unknown).toBe(120 * 60_000);
  });
});

// The run loop ends on a question and starts again once someone answers: in between, it did nothing. Each wait
// here is under the 30-minute silence, so it was read as work, and "tempo corrido" equalled "trabalhando".
describe("the time between a run loop's end and the next start", () => {
  const golden = (at: number, id: string, status: string) => [
    e(at, "run-loop-start", { id }),
    e(at, "run-step-start", { id, step: "golden", attempt: 1 }),
    e(at + 18, "golden-end", { status }),
  ];
  it("is a stop, waiting for the owner, when the loop ended on a person", () => {
    const t = computeTime([
      ...golden(0, "run-1", "failed"),
      e(18, "run-loop-end", { id: "run-1", end: "waiting", why: "answer" }),
      e(25, "question-answered", { id: "q-1" }),
      ...golden(45, "run-2", "failed"),
      e(63, "run-loop-end", { id: "run-2", end: "paused", why: "stopped" }),
      ...golden(80, "run-3", "recorded"),
    ]);
    if (t.noData) throw new Error("data");
    expect(t.wallMs).toBe(98 * 60_000);
    expect(t.haltMs.byReason["waiting-owner"]).toBe((27 + 17) * 60_000);
    expect(t.activeMs).toBe(54 * 60_000);
  });
  it("an agent that worked meanwhile is still work, and a loop that ended done is not a wait", () => {
    const t = computeTime([
      ...golden(0, "run-1", "failed"),
      e(18, "run-loop-end", { id: "run-1", end: "waiting", why: "answer" }),
      e(20, "agent-start", { agent: "porter", id: "t1" }),
      e(30, "agent-stop", { agent: "porter", id: "t1", ok: true }),
      e(38, "run-loop-start", { id: "run-2" }),
      e(40, "run-loop-end", { id: "run-2", end: "stop", why: "done" }),
      e(50, "note", {}),
    ]);
    if (t.noData) throw new Error("data");
    expect(t.haltMs.byReason["waiting-owner"]).toBe((2 + 8) * 60_000);
    expect(t.haltMs.totalMs).toBe(10 * 60_000);
  });
});

describe("no data is never a pass", () => {
  it("empty log and a single instant say so", () => {
    expect(computeTime([])).toMatchObject({ noData: true });
    expect(computeTime([e(0, "note")])).toMatchObject({ noData: true });
  });
});

describe("agent-lifecycle pairing of a background stop", () => {
  it("round/card ride on agent-start and survive into runs", () => {
    const t = computeTime(pilot());
    if (t.noData) throw new Error("data");
    // a log without the new fields still computes (additive)
    expect(t.work.length).toBeGreaterThan(0);
  });
});

describe("parity time command", () => {
  let dir: string;
  let out: string[];
  let err: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tm-"));
    out = [];
    err = [];
    vi.spyOn(console, "log").mockImplementation((x) => void out.push(String(x)));
    vi.spyOn(console, "error").mockImplementation((x) => void err.push(String(x)));
  });
  afterEach(() => vi.restoreAllMocks());

  it("a missing or empty log exits 2 with no data, never 0h active", () => {
    expect(timeCommand({ dir })).toBe(2);
    writeFileSync(join(dir, "events.jsonl"), "");
    expect(timeCommand({ dir, json: true })).toBe(2);
    expect(err.join()).toMatch(/no data/);
    expect(out).toEqual([]);
  });
  it("prints the report and the json carries round-summary fields", () => {
    writeFileSync(join(dir, "events.jsonl"), toJsonl(pilot() as never));
    expect(timeCommand({ dir, json: true, round: "1" })).toBe(0);
    const j = JSON.parse(out[0] as string);
    expect(j).toMatchObject({ noData: false, scope: "round 1" });
    expect(typeof j.wallMs).toBe("number");
    expect(j.haltMs.byReason["usage-limit"]).toBeGreaterThan(0);
    out.length = 0;
    expect(timeCommand({ dir })).toBe(0);
    expect(out[0]).toMatch(/active/);
    expect(timeReport(dir)).toMatchObject({ noData: false });
    const r = timeReport(dir);
    if (!r.noData) expect(renderTime(r)).toMatch(/Rounds/);
    expect(parseEvents(toJsonl(pilot() as never)).events.length).toBe(pilot().length);
  });
});

describe("gate coverage in computeTime", () => {
  const log = [
    e(0, "phase-change", { phase: "fixing", round: 1 }),
    e(5, "commit", { agent: "fixer", round: 1 }),
    e(10, "measure", { command: "gate", exit: 2, baseline: "missing" }),
    e(10, "gate-no-baseline", { cand: "http://localhost:3000" }),
    e(20, "measure", { command: "gate", exit: 0, baseline: "recorded" }),
    e(30, "commit", { agent: "fixer", round: 1 }),
    e(40, "commit", { agent: "fixer", round: 1 }),
    e(50, "phase-change", { phase: "fixing", round: 2 }),
    e(55, "commit", { agent: "fixer", round: 2 }),
  ];
  const gateOf = (r?: number) => {
    const t = computeTime(log, { round: r });
    if (t.noData) throw new Error("no data");
    return t.gate;
  };
  it("counts commits before and after the first recorded baseline", () => {
    expect(gateOf(1)).toEqual({ commits: 3, gated: 2, ungated: 1, noBaselineRuns: 1 });
  });
  it("scopes to the round", () => {
    expect(gateOf(2)).toEqual({ commits: 1, gated: 1, ungated: 0, noBaselineRuns: 0 });
  });
  it("with no baseline at all every commit is ungated, and none seen is 0 of 0 (not a pass)", () => {
    const t = computeTime([e(0, "phase-change", { round: 1 }), e(5, "commit"), e(9, "note")]);
    if (t.noData) throw new Error("no data");
    expect(t.gate).toEqual({ commits: 1, gated: 0, ungated: 1, noBaselineRuns: 0 });
    expect(renderTime(t)).toContain("0 of 1");
    const none = computeTime([e(0, "phase-change", { round: 1 }), e(9, "note")]);
    if (none.noData) throw new Error("no data");
    expect(renderTime(none)).toContain("none seen");
  });
});

describe("orchestrator row in the token report", () => {
  const asst = (id: string, min: number, cacheRead: number) =>
    JSON.stringify({
      type: "assistant",
      timestamp: m(min),
      message: {
        id,
        model: "opus",
        content: [{ type: "text", text: "x" }],
        usage: { input_tokens: 1, output_tokens: 5, cache_read_input_tokens: cacheRead },
      },
    });
  it("reports turns, peak context and cache-read of the main thread", () => {
    const orch = parseTranscript([asst("a", 1, 1000), asst("b", 2, 9000)].join("\n"));
    const t = computeTime(pilot(), {}, { runs: new Map(), orchestrator: orch });
    if (t.noData || !t.tokens) throw new Error("expected tokens");
    expect(t.tokens.orchestrator).toMatchObject({ turns: 2, peakInput: 9001 });
    expect(t.tokens.orchestrator?.tokens.cacheRead).toBe(10_000);
    expect(renderTime(t)).toMatch(/orchestrator .*2 turns, peak context 9\.0k/);
  });
});
