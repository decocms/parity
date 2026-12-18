import { describe, expect, it } from "vitest";
import type { MigrationEvent } from "../../src/events.ts";
import { lostCause, runningAgents } from "../../src/hub/data.ts";
import { sessionsView } from "../../src/hub/sessions.ts";

const T0 = Date.parse("2026-12-18T10:00:00Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const ev = (min: number, type: string, o: Record<string, unknown> = {}) =>
  ({ ts: at(min), type, ...o }) as MigrationEvent;
const NOW = T0 + 120 * 60_000;

/** A porter dispatched from session s1; later events come from s2 (the resumed run), so s1's agent is a ghost. */
const base = [
  ev(0, "agent-start", {
    agent: "porter",
    id: "a1",
    task: "port Header",
    component: "Header",
    session: "s1",
  }),
  ev(30, "phase-change", { phase: "porting", session: "s2" }),
];

/** The log's own order: the halt lands while s1 is still the session, before s2's first event. */
const during = (...halts: MigrationEvent[]) => [
  base[0] as MigrationEvent,
  ...halts,
  base[1] as MigrationEvent,
];

describe("a lost agent says why when the log recorded a halt", () => {
  it("a usage-limit halt that began after the agent explains it, with when the limit lifts", () => {
    const events = during(
      ev(10, "halt-start", { haltId: "h1", reason: "usage-limit", resetAt: at(200) }),
    );
    const lost = runningAgents(events, NOW).lost;
    expect(lost).toHaveLength(1); // floor: the assertions below read lost[0]
    expect(lost[0]?.halt).toMatchObject({ reason: "usage-limit", resetAt: at(200) });
    expect(lost[0]?.halt?.resumedAt).toBeUndefined();
    const entry = sessionsView(events, NOW)
      .groups.flatMap((g) => g.entries)
      .find((e) => e.role === "porter");
    expect(entry).toMatchObject({ state: "lost", halt: { reason: "usage-limit" } });
  });

  it("a closed halt says when the loop resumed; waiting-owner is its own reason", () => {
    const events = during(
      ev(10, "halt-start", { haltId: "h2", reason: "waiting-owner" }),
      ev(25, "halt-end", { haltId: "h2", reason: "waiting-owner", durationMs: 15 * 60_000 }),
    );
    const h = lostCause(events, { id: "a1", startMs: T0, session: "s1" });
    expect(h).toMatchObject({ reason: "waiting-owner", resumedAt: at(25) });
  });

  it("false positive: no halt, a halt from before the agent, or one past the ghost bound, is NOT a reason", () => {
    expect(runningAgents(base, NOW).lost).toHaveLength(1);
    expect(runningAgents(base, NOW).lost[0]?.halt).toBeUndefined();
    const before = [ev(-30, "halt-start", { haltId: "h0", reason: "usage-limit" }), ...base];
    expect(runningAgents(before, NOW).lost[0]?.halt).toBeUndefined();
    const weeks = during(ev(60 * 24 * 7, "halt-start", { haltId: "h3", reason: "ci" }));
    expect(runningAgents(weeks, T0 + 60 * 24 * 8 * 60_000).lost[0]?.halt).toBeUndefined();
  });

  it("a halt the log wrote after another session had taken over is not this agent's", () => {
    // s2 is already writing when the halt lands: by position it is the new session's stop, not the one that killed s1's agent.
    const late = [...base, ev(40, "halt-start", { haltId: "h7", reason: "waiting-owner" })];
    expect(runningAgents(late, NOW).lost).toHaveLength(1);
    expect(runningAgents(late, NOW).lost[0]?.halt).toBeUndefined();
    // the same halt, written before s2's first event, is
    const early = [
      base[0] as MigrationEvent,
      ev(10, "halt-start", { haltId: "h7", reason: "waiting-owner" }),
      base[1] as MigrationEvent,
    ];
    expect(runningAgents(early, NOW).lost[0]?.halt?.reason).toBe("waiting-owner");
  });

  it("a running agent has no halt, and the earliest of several halts wins", () => {
    const running = [
      ev(0, "agent-start", { agent: "porter", id: "a2", session: "s1" }),
      ev(5, "halt-start", { haltId: "h4", reason: "ci" }),
    ];
    expect(runningAgents(running, T0 + 10 * 60_000).running).toHaveLength(1);
    expect(runningAgents(running, T0 + 10 * 60_000).lost).toHaveLength(0);
    const two = during(
      ev(10, "halt-start", { haltId: "h5", reason: "usage-limit" }),
      ev(20, "halt-start", { haltId: "h6", reason: "ci" }),
    );
    expect(lostCause(two, { id: "a1", startMs: T0, session: "s1" })?.reason).toBe("usage-limit");
  });
});
