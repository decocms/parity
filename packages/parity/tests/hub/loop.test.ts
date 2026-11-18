import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MigrationEvent } from "../../src/events.ts";
import { foldLoop, sourceOfCard } from "../../src/hub/loop.ts";
import { parseQueue } from "../../src/hub/queue.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const ev = (ts: string, type: string, rest: Record<string, unknown> = {}) =>
  ({ ts, type, ...rest }) as MigrationEvent;
const steps = [
  "discovery",
  "reconcile",
  "repo-setup",
  "template",
  "workflows",
  "port",
  "build-green",
  "nav-strategy",
  "triage",
].map((id) => ({ id, label: id, state: "upcoming" }));
const input = (dir: string, over: Partial<Parameters<typeof foldLoop>[0]> = {}) => ({
  dir,
  events: [],
  state: { phase: "fix", round: 2, budget: { fixRounds: 4 } },
  queue: [],
  agents: [],
  summaries: [],
  setupSteps: steps,
  ...over,
});

describe("foldLoop", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  beforeEach(() => {
    tmp = makeTmpDir("hub-loop-");
    dir = tmp.path;
    mkdirSync(join(dir, "hunt"), { recursive: true });
    mkdirSync(join(dir, "qa"), { recursive: true });
  });
  afterEach(() => tmp.cleanup());

  const events = [
    ev("2026-01-01T00:00:00Z", "phase-change", { phase: "triage", round: 1 }),
    ev("2026-01-01T00:10:00Z", "phase-change", { phase: "fix", round: 1 }),
    ev("2026-01-01T01:10:00Z", "phase-change", { phase: "parity" }),
    ev("2026-01-01T01:20:00Z", "score", { score: 80 }),
    ev("2026-01-01T01:30:00Z", "agent-start", { agent: "parity:hunter", task: "hunt" }),
    ev("2026-01-01T02:00:00Z", "phase-change", { phase: "triage", round: 2 }),
  ];

  it("derives, per round, which sources ran from phases, scores and agents", () => {
    const v = foldLoop(input(dir, { events }));
    const r1 = v.rounds[0]!;
    expect(r1.ran).toMatchObject({
      measure: true,
      hunt: true,
      performance: false,
      benchmark: false,
      "qa-sweep": false,
      drift: false,
    });
    expect(r1.score).toBe(80);
    expect(r1.minutes).toEqual({ triage: 10, fix: 60, verify: 50 });
    expect(v.rounds).toHaveLength(4); // the budget, upcoming rounds included
    expect(v.rounds.map((r) => r.state)).toEqual(["done", "current", "upcoming", "upcoming"]);
  });

  it("a round whose window cannot be placed is not-recorded (null), never 'did not run'", () => {
    const v = foldLoop(
      input(dir, { events, state: { phase: "fix", round: 3, budget: { fixRounds: 3 } } }),
    );
    expect(Object.values(v.rounds[2]!.ran)).toEqual([null, null, null, null, null, null]);
  });

  it("reads found counts from hunt and sweep files, and a zero-finding hunt is 0 not absent", () => {
    writeFileSync(join(dir, "hunt", "round-1.json"), JSON.stringify({ findings: [{}, {}] }));
    writeFileSync(join(dir, "hunt", "round-2.json"), JSON.stringify({ findings: [] }));
    writeFileSync(join(dir, "qa", "sweep-r1.json"), JSON.stringify({ issues: [{}] }));
    const v = foldLoop(input(dir, { events }));
    expect(v.rounds[0]!.found).toEqual({ hunt: 2, "qa-sweep": 1 });
    expect(v.rounds[1]!.found.hunt).toBe(0);
    expect(v.rounds[0]!.ran["qa-sweep"]).toBe(true);
  });

  it("reads source-run events and the round-summary's sources: ran, and found even when 0", () => {
    const withRuns = [
      ...events,
      ev("2026-01-01T00:50:00Z", "source-run", { round: 1, source: "benchmark", found: 0 }),
      ev("2026-01-01T00:51:00Z", "source-run", { round: 1, source: "drift", found: 3 }),
    ];
    const v = foldLoop(
      input(dir, {
        events: withRuns,
        summaries: [{ round: 1, sources: [{ id: "qa-sweep", ran: true, found: 5 }, { id: "performance", ran: false }] }],
      }),
    );
    const r1 = v.rounds[0]!;
    expect(r1.ran).toMatchObject({ benchmark: true, drift: true, "qa-sweep": true, performance: false });
    expect(r1.found).toMatchObject({ benchmark: 0, drift: 3, "qa-sweep": 5 });
    expect(r1.found.performance).toBeUndefined();
  });

  it("the current step and source follow the phase; a live sub-agent names the source", () => {
    expect(foldLoop(input(dir, { state: { phase: "triage", round: 2 } })).current).toEqual({
      round: 2,
      step: 0,
      source: null,
    });
    expect(foldLoop(input(dir, { state: { phase: "parity", round: 2 } })).current).toMatchObject({
      step: 2,
      source: "measure",
    });
    expect(
      foldLoop(
        input(dir, { state: { phase: "parity", round: 2 }, agents: [{ agent: "parity:hunter" }] }),
      ).current,
    ).toMatchObject({ source: "hunt" });
    expect(foldLoop(input(dir, { state: { phase: "done", round: 4 } })).current).toBeNull();
  });

  describe("setup", () => {
    it("is collapsed (done) once any loop phase was entered, even if the stepper still shows upcoming", () => {
      const v = foldLoop(input(dir));
      expect(v.setup.done).toBe(true);
      expect(v.setup.phases).toHaveLength(8);
      expect(v.setup.phases.every((p) => p.state === "done")).toBe(true);
    });
    it("stays open, with the stepper's own states, while the run is in setup", () => {
      const v = foldLoop(
        input(dir, {
          state: { phase: "porting" },
          setupSteps: steps.map((s, i) => ({
            ...s,
            state: i < 5 ? "done" : i === 5 ? "current" : "upcoming",
          })),
        }),
      );
      expect(v.setup.done).toBe(false);
      expect(v.setup.phases[5]!.state).toBe("current");
      expect(v.current).toBeNull();
    });
  });

  describe("cards and routes", () => {
    const queue = parseQueue([
      {
        id: "hunt:a",
        title: "Header gap",
        status: "in_progress",
        round: 2,
        component: "Header",
        page: "/",
        route: [{ step: "fixer" }, { step: "review", agent: "reviewer" }, { step: "merge" }],
        pr: 7,
      },
      { id: "triage:visual:/:b", title: "Hero", status: "done", round: 2, component: "Hero" },
      { id: "x", title: "Other round", round: 3 },
    ]);
    it("uses the queue route, else the card-route event, else null (never invented)", () => {
      const evs = [
        ...events,
        ev("2026-01-01T02:05:00Z", "card-route", {
          card: "triage:visual:/:b",
          route: [{ step: "fallbacker" }, { step: "merge" }],
        }),
      ];
      const [a, b] = foldLoop(input(dir, { events: evs, queue })).rounds[1]!.cards;
      expect(a!.route?.map((s) => s.step)).toEqual(["fixer", "review", "merge"]);
      expect(b!.route?.map((s) => s.step)).toEqual(["fallbacker", "merge"]);
      expect(b!.at).toBe(2); // done: past the last step
      const [, b2] = foldLoop(input(dir, { queue })).rounds[1]!.cards;
      expect(b2!.route).toBeNull();
      expect(b2!.at).toBe(-1);
    });
    it("origin comes from the id prefix; gate cycles become a back-edge to the doer", () => {
      expect(sourceOfCard({ id: "hunt:a" })).toBe("hunt");
      expect(sourceOfCard({ id: "triage:visual:/:b" })).toBe("measure");
      expect(sourceOfCard({ id: "triage:perf-regression:/x" })).toBe("performance");
      expect(sourceOfCard({ id: "zzz", from: "client" })).toBe("client");
      const state = {
        phase: "fix",
        round: 2,
        budget: { fixRounds: 3 },
        gates48: { pr: 7, cycles: 3 },
      };
      const [a] = foldLoop(input(dir, { queue, state })).rounds[1]!.cards;
      expect(a!.backs).toEqual([{ gate: "gate", n: 2, doer: "fixer" }]);
      expect(a!.from).toBe("hunt");
    });
    it("a running agent on the card's component sets the current step", () => {
      const [a] = foldLoop(
        input(dir, { queue, agents: [{ agent: "parity:reviewer", component: "Header" }] }),
      ).rounds[1]!.cards;
      expect(a!.at).toBe(1);
    });
    it("with no queue cards the round's triage drafts are listed with an unknown status", () => {
      writeFileSync(
        join(dir, "qa", "triage-round-2.json"),
        JSON.stringify({ issues: [{ id: "d1", summary: "Draft one", page: "/p" }] }),
      );
      const [d] = foldLoop(input(dir)).rounds[1]!.cards;
      expect(d).toMatchObject({ title: "Draft one", status: "unknown", route: null });
    });
  });
});
