import { describe, expect, it } from "vitest";
import {
  computeTimeline,
  pairRuns,
  parseEvents,
  parseSince,
  selectEvents,
} from "../../src/timeline/compute.ts";
import { ev, fixtureLog, toJsonl } from "./helpers.ts";

const MIN = 60_000;

describe("computeTimeline", () => {
  const events = parseEvents(toJsonl(fixtureLog())).events;

  it("floor: the fixture holds the events the assertions rely on", () => {
    const count = (t: string) => events.filter((e) => e.type === t).length;
    expect(count("agent-start")).toBe(4);
    expect(count("agent-stop")).toBe(4);
    expect(count("measure")).toBe(2);
    expect(count("phase-change")).toBe(2);
  });

  it("pairs foreground by id, background through agent-backgrounded, collapsing duplicate stops", () => {
    const { runs, orphanStops } = pairRuns(events);
    const d = Object.fromEntries(runs.map((r) => [r.id, r.durationMs]));
    expect(d.t1).toBe(10 * MIN); // PostToolUse + SubagentStop stop collapse to one
    expect(d.t2).toBe(10 * MIN);
    expect(d.t4).toBe(20 * MIN); // only SubagentStop knew agentId a4
    expect(d.t3).toBeUndefined(); // the runner never reported: unmatched, not 0
    expect(orphanStops).toBe(0);
  });

  const t = computeTimeline(events);

  it("lists the unmatched start instead of counting it as zero", () => {
    expect(t.agents.unmatched.map((r) => r.agent)).toEqual(["runner"]);
    const runner = t.agents.byType.find((b) => b.agent === "runner");
    expect(runner).toMatchObject({ count: 1, finished: 0, unmatched: 1, totalMs: 0 });
  });

  it("buckets concurrency across overlapping agents", () => {
    const c = t.concurrency;
    expect(c?.peak).toBe(2);
    // 5-60 window. 2 agents: 10-15 (t1,t2). 1 agent: 5-10, 15-20, 30-50. 0: 20-30, 50-60.
    expect(c).toMatchObject({ twoMs: 5 * MIN, oneMs: 30 * MIN, zeroMs: 20 * MIN, threePlusMs: 0 });
    expect(t.notes.join()).toMatch(/unmatched agent-start/);
  });

  it("says agent timing is not recorded before the first agent-start", () => {
    expect(t.notes.join()).toMatch(/agent timing not recorded before 2026-03-01T10:05:00/);
  });

  it("splits phases, measurement, pauses and score", () => {
    expect(t.phases.map((p) => [p.phase, p.ms / MIN])).toEqual([
      ["porting", 30],
      ["fixing", 30],
    ]);
    expect(t.measure).toEqual({ run: { count: 1, seconds: 300 }, gate: { count: 1, seconds: 20 } });
    expect(t.pauses).toMatchObject({ totalMs: 5 * MIN });
    expect(t.score.perPage[0]).toMatchObject({ points: 20, minutes: 30, minutesPerPoint: 1.5 });
  });

  it("prints the number of events it was computed from", () => {
    expect(t.events).toEqual({ used: events.length, total: events.length });
  });

  it("an old log without lifecycle events says so and shows no agent table", () => {
    const old = computeTimeline([
      ev(0, "phase-change", { phase: "porting" }),
      ev(10, "commit", {}),
    ]);
    expect(old.notes).toContain("agent timing not recorded in this log (no agent-start events)");
    expect(old.agents.total).toBe(0);
    expect(old.concurrency).toBeNull();
    expect(old.tokens).toBeNull();
  });

  it("keeps working with event types it has never heard of", () => {
    const x = computeTimeline([
      ev(0, "something-new", { a: 1 }),
      ev(5, "agent-start", { agent: "porter", id: "z" }),
    ]);
    expect(x.events.used).toBe(2);
  });

  it("an open pause is reported without a duration, not as zero-length", () => {
    const x = computeTimeline([ev(0, "paused"), ev(5, "commit")]);
    expect(x.pauses.list[0]?.ms).toBeUndefined();
  });
});

describe("filters and parsing", () => {
  it("--round keeps one round's events", () => {
    const e = [
      ev(0, "work", { round: 0 }),
      ev(10, "work", { round: 1 }),
      ev(20, "work", { round: 1 }),
      ev(30, "work", { round: 2 }),
    ];
    expect(selectEvents(e, { round: 1 })).toHaveLength(2);
    expect(selectEvents(e, { round: 9 })).toEqual([]);
  });
  it("--since takes ISO or a duration", () => {
    const now = Date.parse("2026-03-01T12:00:00Z");
    expect(parseSince("90m", now)).toBe(now - 90 * MIN);
    expect(parseSince("2026-03-01T11:00:00Z", now)).toBe(now - 60 * MIN);
    expect(parseSince("soon", now)).toBeNull();
  });
  it("skips unreadable lines and counts them", () => {
    const r = parseEvents(`${JSON.stringify(ev(0, "a"))}\nnot json\n{"type":"x","ts":"bad"}\n`);
    expect(r).toMatchObject({ skipped: 2 });
    expect(r.events).toHaveLength(1);
  });
});

describe("minutesPerCard by kind", () => {
  it("joins card-route kinds to agent runs by component; uses the latest kind; skips cards with no finished run", () => {
    const t = computeTimeline([
      ev(0, "card-route", { card: "R1", kind: "style", component: "Header", route: ["fixer"] }),
      ev(0, "card-route", { card: "R2", kind: "logic", component: "Cart" }),
      ev(0, "card-route", { card: "R3", kind: "style", component: "Footer" }),
      ev(1, "agent-start", { agent: "fixer", id: "a", component: "Header" }),
      ev(6, "agent-stop", { agent: "fixer", id: "a" }),
      ev(1, "agent-start", { agent: "fixer", id: "b", component: "Cart" }),
      ev(21, "agent-stop", { agent: "fixer", id: "b" }),
      ev(22, "agent-start", { agent: "qa", id: "c", component: "Cart" }),
      ev(32, "agent-stop", { agent: "qa", id: "c" }),
    ]);
    expect(t.agents.minutesPerCard).toEqual([
      { kind: "style", cards: 1, minutesPerCard: 5 },
      { kind: "logic", cards: 1, minutesPerCard: 30 },
    ]);
  });

  it("is empty when no card-route was recorded", () => {
    expect(
      computeTimeline([ev(0, "phase-change", { phase: "fix" })]).agents.minutesPerCard,
    ).toEqual([]);
  });
});

describe("agent-stop-detail", () => {
  it("fills fields of the one stop, never closes a run or counts as a stray", () => {
    const { runs, orphanStops } = pairRuns([
      ev(0, "agent-start", { agent: "porter", id: "t1" }),
      // SubagentStop fired first for a foreground agent: a detail with the agentId and the real result
      ev(5, "agent-stop-detail", { agent: "porter", agentId: "a1", ok: true, signal: "ported" }),
      ev(6, "agent-stop", { agent: "porter", id: "t1", agentId: "a1", ok: false, signal: "no-result", reason: "no-result" }),
      ev(7, "agent-stop-detail", { agent: "porter", agentId: "zz" }),
      ev(8, "agent-start", { agent: "fixer", id: "t2" }),
      ev(9, "agent-stop-detail", { agent: "fixer", id: "t2", ok: true }),
    ]);
    expect(orphanStops).toBe(0);
    expect(runs[0]).toMatchObject({ key: "t1", ok: true, signal: "ported", durationMs: 6 * MIN });
    expect(runs[0]?.reason).toBeUndefined();
    expect(runs[1]?.stopMs).toBeUndefined();
  });
});
