import { describe, expect, it } from "vitest";
import type { MigrationEvent } from "../../src/events.ts";
import { sessionsView } from "../../src/hub/sessions.ts";

const NOW = Date.parse("2026-12-03T12:00:00Z");
const ev = (min: number, type: string, extra: Record<string, unknown> = {}): MigrationEvent => ({
  ts: new Date(NOW - min * 60000).toISOString(),
  type,
  ...extra,
});

describe("sessionsView", () => {
  it("says an agent a pause stopped was interrupted, and only that one", () => {
    const stop = (id: string, status: string) => [
      ev(9, "agent-start", { agent: "parity:porter", id, task: `port ${id}` }),
      ev(5, "agent-stop", { agent: "parity:porter", id, ok: false, status, reason: "why" }),
    ];
    const v = sessionsView([...stop("paused", "aborted"), ...stop("broken", "failed")], NOW);
    const by = (k: string) => v.groups.flatMap((g) => g.entries).find((e) => e.key === k);
    expect(by("paused")?.aborted).toBe(true);
    expect(by("broken")).toMatchObject({ ok: false });
    expect(by("broken")?.aborted).toBeUndefined();
  });

  it("groups agents by role with their own events, running first", () => {
    const v = sessionsView(
      [
        ev(30, "phase-change", { phase: "fix", session: "s1" }),
        ev(20, "agent-start", {
          agent: "parity:porter",
          id: "a",
          task: "port Header",
          session: "s1",
          transcript: "~/t/s1.jsonl",
        }),
        ev(19, "agent-start", { agent: "fixer", id: "b", task: "fix Footer", session: "s1" }),
        ev(15, "status", { agent: "fixer", kind: "component", name: "Footer" }),
        ev(10, "agent-stop", {
          agent: "fixer",
          id: "b",
          ok: true,
          agentTranscript: "~/t/sub-b.jsonl",
        }),
        ev(5, "agent-start", {
          agent: "general-purpose",
          id: "c",
          task: "look around",
          session: "s1",
        }),
        ev(4, "halt-start", { haltId: "h1", reason: "usage-limit" }),
        ev(3, "halt-end", { haltId: "h1" }),
      ],
      NOW,
    );
    const entries = v.groups.flatMap((g) => g.entries);
    expect(entries.length).toBeGreaterThan(3); // floor: the scan found something
    expect(v.groups.map((g) => g.role)).toEqual([
      "orchestrator",
      "porter",
      "fixer",
      "other",
      "system",
    ]);
    const by = (k: string) => entries.find((e) => e.key === k);
    expect(by("a")?.state).toBe("running");
    // s1.jsonl is the dispatcher's file: it is the orchestrator's, never the porter's.
    expect(by("a")?.transcript).toBeUndefined();
    expect(by("orchestrator")?.transcript).toBe("~/t/s1.jsonl");
    expect(by("b")?.state).toBe("finished");
    // The subagent's own transcript wins over the dispatcher's; the status event is the fixer's.
    expect(by("b")?.transcript).toBe("~/t/sub-b.jsonl");
    expect(by("b")?.timeline.map((e) => e.type)).toEqual(["agent-start", "status", "agent-stop"]);
    expect(by("system")?.timeline.map((e) => e.type)).toEqual(["halt-start", "halt-end"]);
    expect(by("system")?.state).toBe("finished");
    expect(by("orchestrator")?.task).toBe("phase: fix");
    expect(v.running).toBe(2);
  });

  it("an agent on a joined computer is listed while it works, and ends with its own events or with the task", () => {
    const handed = ev(6, "worker-task-start", {
      ...{ id: "d-1", worker: "joined-1", workerKind: "joined", name: "Laptop" },
      ...{ agent: "parity:porter", component: "Hero" },
    });
    const of = (...rest: MigrationEvent[]) => {
      const v = sessionsView([ev(9, "phase-change", { phase: "porting" }), handed, ...rest], NOW);
      const all = v.groups.flatMap((g) => g.entries).filter((e) => e.key === "d-1");
      expect(all).toHaveLength(1);
      return { ...all[0], running: v.running };
    };
    expect(of()).toMatchObject({
      ...{ state: "running", running: 1, role: "porter", component: "Hero", machine: "Laptop" },
    });
    // Its own record came back with the result: that one counts, with its own start.
    const own = { agent: "parity:porter", id: "d-1", task: "target: Hero" };
    expect(
      of(
        ev(5, "agent-start", own),
        ev(1, "agent-stop", { ...own, ok: true }),
        ev(1, "worker-task", { id: "d-1", status: "done" }),
      ),
    ).toMatchObject({ state: "finished", ok: true, task: "target: Hero", machine: "Laptop" });
    // Its computer was lost: no record, and it is not running.
    expect(of(ev(1, "worker-task", { id: "d-1", status: "lost" }))).toMatchObject({
      ...{ state: "finished", ok: false, running: 0 },
    });
    // A command handed over is no agent.
    const command = sessionsView(
      [ev(6, "worker-task-start", { id: "b-1", worker: "joined-1" })],
      NOW,
    );
    expect(command.running).toBe(0);
  });

  it("an agent of a joined computer ends no session: the hub's own beside it still run", () => {
    const away = { session: "hub-away", worker: "joined-1", workerKind: "joined" };
    const view = sessionsView(
      [
        ev(20, "agent-start", { agent: "parity:porter", id: "d-1", session: "hub-1" }),
        ev(10, "agent-start", { agent: "parity:porter", id: "d-2", ...away }),
        ev(5, "agent-stop", { agent: "parity:porter", id: "d-2", ok: true, ...away }),
      ],
      NOW,
    );
    const states = view.groups.flatMap((g) => g.entries.map((e) => e.state));
    expect(states.sort()).toEqual(["finished", "running"]);
    expect(view.running).toBe(1);
  });

  it("an unmatched start from a dead session is lost, not running", () => {
    const v = sessionsView(
      [
        ev(40, "agent-start", { agent: "porter", id: "old", task: "t", session: "dead" }),
        ev(2, "phase-change", { phase: "fix", session: "live" }),
      ],
      NOW,
    );
    const porter = v.groups.find((g) => g.role === "porter")?.entries[0];
    expect(porter?.state).toBe("lost");
    expect(v.running).toBe(0);
  });

  it("no events is an empty view, distinct from one where everything finished", () => {
    const empty = sessionsView([], NOW);
    expect(empty).toEqual({ unpublishedReadAt: null, running: 0, total: 0, groups: [] });
    const idle = sessionsView(
      [
        ev(10, "agent-start", { agent: "runner", id: "r" }),
        ev(9, "agent-stop", { agent: "runner", id: "r" }),
      ],
      NOW,
    );
    expect(idle.running).toBe(0);
    expect(idle.total).toBeGreaterThan(0);
  });

  it("an open halt makes the system entry halted", () => {
    const v = sessionsView([ev(5, "halt-start", { haltId: "h", reason: "usage-limit" })], NOW);
    const sys = v.groups.find((g) => g.role === "system")?.entries[0];
    expect(sys?.state).toBe("halted");
    expect(sys?.task).toBe("usage-limit");
  });

  it("watch heartbeats do not crowd the orchestrator's own events out of the cap", () => {
    const real = ["phase-change", "decision", "dispatch", "round-start", "round-end"];
    const events: MigrationEvent[] = [];
    for (let i = 0; i < 300; i++) events.push(ev(400 - i, "heartbeat"));
    real.forEach((type, i) => events.push(ev(300 - i * 50, type, { phase: "fix" })));
    events.sort((a, b) => a.ts.localeCompare(b.ts));
    const orch = sessionsView(events, NOW).groups.find((g) => g.role === "orchestrator")
      ?.entries[0];
    expect(orch?.timeline.length).toBe(5); // floor: the real events survived the cap
    expect(orch?.hidden).toEqual({ heartbeat: 300 });
    expect(orch?.timeline.map((e) => e.type)).toEqual(real);
  });

  it("an orchestrator with only noise is still listed, its hidden count intact", () => {
    const orch = sessionsView([ev(3, "heartbeat"), ev(2, "heartbeat")], NOW).groups[0]?.entries[0];
    expect(orch?.key).toBe("orchestrator");
    expect(orch?.timeline).toEqual([]);
    expect(orch?.hidden).toEqual({ heartbeat: 2 });
  });

  it("reviewers, QA and hunters get their own groups; an unknown agent is still other", () => {
    const start = (id: string, agent: string) =>
      ev(10, "agent-start", { agent, id, task: id, session: "s1" });
    const v = sessionsView(
      [
        start("a", "parity:security"),
        start("b", "parity:card-reviewer"),
        start("c", "parity:sweeper"),
        start("d", "parity:scout"),
        start("e", "general-purpose"),
      ],
      NOW,
    );
    const roleOf = (k: string) => v.groups.flatMap((g) => g.entries).find((e) => e.key === k)?.role;
    expect(["a", "b", "c", "d", "e"].map(roleOf)).toEqual([
      "reviewer",
      "reviewer",
      "qa",
      "hunter",
      "other",
    ]);
  });

  it("two agents of one type running together each keep their own events when the events name the dispatch", () => {
    const v = sessionsView(
      [
        ev(20, "agent-start", {
          agent: "parity:fixer",
          id: "d-1",
          task: "menu",
          source: "dispatch",
        }),
        ev(19, "agent-start", {
          agent: "parity:fixer",
          id: "d-2",
          task: "footer",
          source: "dispatch",
        }),
        ev(15, "status", { by: "fixer", kind: "component", name: "Menu", dispatchId: "d-1" }),
        ev(14, "approval-resolved", { id: "q-1", agent: "parity:fixer", dispatchId: "d-2" }),
        // An older line, from before events named their dispatch: the window rule, shared by both.
        ev(13, "feedback", { agent: "parity:fixer" }),
        ev(12, "phase-change", { phase: "fix" }),
      ],
      NOW,
    );
    const entries = v.groups.flatMap((g) => g.entries);
    expect(entries).toHaveLength(3);
    const types = (k: string) => entries.find((e) => e.key === k)?.timeline.map((e) => e.type);
    expect(types("d-1")).toEqual(["agent-start", "status", "feedback"]);
    expect(types("d-2")).toEqual(["agent-start", "approval-resolved", "feedback"]);
    // A dispatched agent's command writes no `agent`: it is not the orchestrator speaking.
    expect(types("orchestrator")).toEqual(["phase-change"]);
  });
});
