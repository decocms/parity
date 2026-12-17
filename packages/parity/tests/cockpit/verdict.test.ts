import { describe, expect, it } from "vitest";
import type { HubOverview, MilestonesReport } from "../../../cockpit/src/lib/hub.ts";
import { buildVerdict } from "../../../cockpit/src/lib/verdict.ts";

const NOW = Date.parse("2026-11-19T06:00:00Z");
const hub = (over: Partial<HubOverview> = {}): Pick<HubOverview, "runState" | "state" | "round" | "stepSince" | "scores"> => ({
  runState: { status: "stopped", lastEventAt: "2026-11-19T02:47:00Z", ageMin: 193, reason: "parado esperando o dono", halts: [] },
  state: { phase: "go-live", round: 10, budget: { fixRounds: 10, used: 10 } },
  round: null,
  stepSince: null,
  scores: [{ ts: "a", score: 93 }, { ts: "b", score: 94 }],
  ...over,
});
const ms = (estimate: unknown): MilestonesReport =>
  ({ source: "x", hasPlan: true, active: "m1", capacity: {}, milestones: [{ id: "m1", name: "Fluxo de compra", estimate }] }) as unknown as MilestonesReport;

describe("verdict strip data", () => {
  it("answers 1: a stopped run says how long, the last event, phase and round", () => {
    const v = buildVerdict(hub(), 0, null, NOW);
    expect(v.run).toMatchObject({ status: "stopped", label: "Parado", since: "3h13", phase: "go-live", round: 10, total: 10, tone: "bad" });
  });
  it("an open halt's own clock wins over the age of the last event", () => {
    const v = buildVerdict(hub({ runState: { status: "paused", lastEventAt: null, ageMin: 999, reason: null, halts: [{ reason: "usage-limit", sinceMin: 42, sentence: "limite de uso" }] }, state: { round: 3, budget: { fixRounds: 10, used: 3 } } }), 0, null, NOW);
    expect(v.run.since).toBe("42min");
    expect(v.blockers.map((b) => b.label)).toEqual(["limite de uso"]);
  });
  it("answers 2: questions and a spent budget are named together", () => {
    const v = buildVerdict(hub(), 5, null, NOW);
    expect(v.blockers.map((b) => b.kind)).toEqual(["questions", "budget"]);
    expect(v.blockTitle).toBe("5 perguntas e o orçamento");
  });
  it("nothing blocking says so, and one question is singular", () => {
    const ok = buildVerdict(hub({ state: { phase: "x", round: 2, budget: { fixRounds: 10, used: 2 } } }), 0, null, NOW);
    expect(ok.blockers).toEqual([]);
    expect(ok.blockTitle).toBe("Nada te bloqueia");
    expect(buildVerdict(hub({ state: { round: 1, budget: { fixRounds: 10, used: 1 } } }), 1, null, NOW).blockTitle).toBe("1 pergunta");
  });
  it("a waiting-owner halt is the questions again, not a second blocker", () => {
    const v = buildVerdict(hub({ runState: { status: "stopped", lastEventAt: null, ageMin: 5, reason: null, halts: [{ reason: "waiting-owner", sinceMin: 5, sentence: "" }] }, state: { round: 1, budget: { fixRounds: 10, used: 1 } } }), 2, null, NOW);
    expect(v.blockers.map((b) => b.kind)).toEqual(["questions"]);
  });
  it("answers 3: a range is two numbers and says it starts after the owner unblocks", () => {
    const v = buildVerdict(hub(), 5, ms({ status: "range", lowMs: 53 * 60000, highMs: 88 * 60000, slots: 4, batches: 5, timedRuns: 3, pooled: [] }), NOW);
    expect(v.eta).toMatchObject({ kind: "range", text: "53min a 1h28", milestone: "Fluxo de compra", batches: "5 lotes de trabalho, 4 agentes em paralelo" });
    expect(v.eta.qualifier).toContain("depois que você destravar");
    expect(v.score).toEqual({ value: 94, delta: 1 });
  });
  it("no estimate is never rendered as a number", () => {
    expect(buildVerdict(hub(), 0, undefined, NOW).eta.kind).toBe("loading");
    // A failed read is "no estimate", not "calculating" forever.
    expect(buildVerdict(hub(), 0, null, NOW).eta).toMatchObject({ kind: "none", text: "—", qualifier: "Sem previsão" });
    const none = buildVerdict(hub(), 0, ms({ status: "none", reason: "sem execuções medidas", timedRuns: 0 }), NOW).eta;
    expect(none.kind).toBe("none");
    expect(none.text).toBe("—");
    expect(none.qualifier).toContain("sem execuções medidas");
  });
  it("the last round running is not a spent budget; only consumed rounds with the run not working are", () => {
    const running = { status: "running" as const, lastEventAt: null, ageMin: 1, reason: null, halts: [] };
    const last = { phase: "fix", round: 10, budget: { fixRounds: 10, used: 9 } };
    expect(buildVerdict(hub({ runState: running, state: last }), 0, undefined, NOW).blockers).toEqual([]);
    // Every round consumed but still working in it: not blocked.
    expect(buildVerdict(hub({ runState: running, state: { ...last, budget: { fixRounds: 10, used: 10 } } }), 0, undefined, NOW).blockers).toEqual([]);
    // round == total but used < total (the old false alarm), run stopped: not spent.
    expect(buildVerdict(hub({ state: last }), 0, undefined, NOW).blockers).toEqual([]);
    expect(buildVerdict(hub({ state: { ...last, budget: { fixRounds: 10, used: 10 } } }), 0, undefined, NOW).blockers.map((b) => b.kind)).toEqual(["budget"]);
  });
  it("'in the phase for X' only when the phase clock gave X; otherwise it is the last event's age", () => {
    const running = { status: "running" as const, lastEventAt: "2026-11-19T05:50:00Z", ageMin: 10, reason: null, halts: [] };
    expect(buildVerdict(hub({ runState: running, stepSince: "2026-11-19T05:30:00Z" }), 0, undefined, NOW).run).toMatchObject({ since: "30min", sinceKind: "phase" });
    expect(buildVerdict(hub({ runState: running, stepSince: null }), 0, undefined, NOW).run).toMatchObject({ since: "10min", sinceKind: "event" });
  });
});
