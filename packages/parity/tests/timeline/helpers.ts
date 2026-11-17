import type { MigrationEvent } from "../../src/events.ts";

const T0 = Date.parse("2026-03-01T10:00:00Z");
/** An event `min` minutes after the fixture's start. */
export const ev = (
  min: number,
  type: string,
  data: Record<string, unknown> = {},
): MigrationEvent => ({
  ts: new Date(T0 + min * 60_000).toISOString(),
  type,
  ...data,
});
export const T0_MS = T0;
export const toJsonl = (events: MigrationEvent[]) =>
  `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;

/**
 * 60 minutes: porting (0-30) then fixing (30-60). Two porters overlap 5-15
 * and 10-20, a fixer runs 30-50, one runner never reports. One pause 40-45.
 */
export function fixtureLog(): MigrationEvent[] {
  return [
    ev(0, "phase-change", { phase: "porting" }),
    ev(5, "agent-start", {
      agent: "porter",
      id: "t1",
      task: "port hero",
      page: "/",
      transcript: "/x/s1.jsonl",
    }),
    ev(10, "agent-start", { agent: "porter", id: "t2", task: "port footer", page: "/" }),
    ev(15, "agent-stop", {
      agent: "porter",
      id: "t1",
      agentId: "a1",
      ok: true,
      signal: "hero done",
    }),
    ev(15, "agent-stop", { agent: "porter", agentId: "a1", source: "SubagentStop" }),
    ev(20, "agent-stop", { agent: "porter", id: "t2", agentId: "a2", ok: false }),
    ev(22, "agent-start", { agent: "runner", id: "t3", task: "measure" }),
    ev(25, "measure", { command: "run", seconds: 300, pages: 5, viewports: 2, score: 60, exit: 1 }),
    ev(30, "phase-change", { phase: "fixing" }),
    ev(30, "agent-start", { agent: "fixer", id: "t4", task: "fix round", page: "/" }),
    ev(31, "agent-backgrounded", { agent: "fixer", id: "t4", agentId: "a4" }),
    ev(30, "score", { page: "/", score: 60 }),
    ev(40, "paused", {}),
    ev(45, "resumed", {}),
    ev(50, "agent-stop", { agent: "fixer", agentId: "a4", source: "SubagentStop", ok: true }),
    ev(55, "measure", { command: "gate", seconds: 20, exit: 0 }),
    ev(60, "score", { page: "/", score: 80 }),
  ];
}
