import { describe, expect, it } from "vitest";
import type { MigrationEvent } from "../../src/events.ts";
import { sessionChat } from "../../src/hub/chat.ts";
import { sessionsView } from "../../src/hub/sessions.ts";

const NOW = Date.parse("2027-01-01T02:40:00.000Z");
const ev = (ts: string, type: string, extra: Record<string, unknown> = {}): MigrationEvent => ({
  ts: `2027-01-01T${ts}.000Z`,
  type,
  ...extra,
});
const agent = [
  ev("01:51:21", "agent-start", {
    agent: "parity:scout",
    id: "d-1",
    task: "t",
    source: "dispatch",
  }),
  ev("01:51:43", "agent-stop", { agent: "parity:scout", id: "d-1", ok: true, status: "done" }),
];
const orchestratorOf = (events: MigrationEvent[]) =>
  sessionsView(events, NOW)
    .groups.flatMap((g) => g.entries)
    .find((e) => e.key === "orchestrator");

describe("the migration's own entry in a run the hub drives", () => {
  const hubRun = [
    ev("01:51:21", "run-loop-start", { id: "run-1" }),
    ev("01:51:21", "run-step-start", { id: "run-1", step: "inventory", attempt: 1 }),
    ...agent,
    ev("01:51:43", "phase-change", { phase: "reconcile", from: "discovery", by: "run-loop" }),
    ev("02:32:01", "run-step-start", { id: "run-1", step: "golden", attempt: 1 }),
  ];

  it("is the migration (loop), with no raw phase for a task", () => {
    const e = orchestratorOf(hubRun);
    expect(e).toMatchObject({ role: "orchestrator", loop: true, task: "" });
    expect(e?.task).not.toMatch(/phase/);
  });

  it("has no conversation to read, and does not claim it dispatched nothing", () => {
    expect(sessionChat(hubRun, "orchestrator").reason).toBe("loop");
  });

  it("a Claude Code orchestrator (no run-loop-start) keeps its old shape", () => {
    const plugin = [ev("01:50:00", "phase-change", { phase: "porting" }), ...agent];
    const e = orchestratorOf(plugin);
    expect(e?.loop).toBeUndefined();
    expect(e?.task).toBe("phase: porting");
    expect(sessionChat(plugin, "orchestrator").reason).toBe("no-dispatch");
  });
});
