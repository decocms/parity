import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentsCommand } from "../../src/commands/agents.ts";
import { agentsReport } from "../../src/timeline/agents.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const T0 = Date.parse("2026-01-01T10:00:00Z");
const iso = (min: number) => new Date(T0 + min * 60_000).toISOString();
const jl = (rows: unknown[]) => `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;

describe("parity agents", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  let clock = 0;
  const ev = (rows: unknown[]) => appendFileSync(join(dir, "events.jsonl"), jl(rows));
  /** One dispatch: start (+ attempt for producers) and a stop `min` minutes later. */
  const run = (
    id: string,
    agent: string,
    o: {
      card?: string;
      page?: string;
      attempt?: number;
      round?: number;
      phase?: string;
      min?: number;
    } = {},
  ) => {
    const start = clock;
    clock += o.min ?? 5;
    ev([
      {
        type: "agent-start",
        ts: iso(start),
        id,
        agent: `parity:${agent}`,
        task: "t",
        round: o.round ?? 1,
        phase: o.phase ?? "fix",
        card: o.card,
        page: o.page,
        attempt: o.attempt,
      },
      { type: "agent-stop", ts: iso(clock), id, agentId: `ag-${id}`, ok: true },
    ]);
  };
  const verdict = (
    id: string,
    by: string,
    card: string,
    v: "approve" | "changes" | "inconclusive",
    attempt?: number,
  ) =>
    ev([
      {
        type: "review-verdict",
        ts: iso(clock),
        card,
        verdict: v,
        by,
        reasons: v === "changes" ? ["Hero.tsx:12 — widths dropped"] : [],
        attempt,
        id,
        round: 1,
      },
    ]);
  const tokens = (
    id: string,
    agent: string,
    t: [number, number, number, number],
    model = "model-a",
  ) =>
    appendFileSync(
      join(dir, "llm-usage.jsonl"),
      jl([
        {
          ts: iso(clock),
          kind: "agent",
          feature: `agent:${agent}`,
          provider: "claude-code",
          model,
          input: t[0],
          output: t[1],
          cacheRead: t[2],
          cacheWrite: t[3],
          costUsd: null,
          ms: 1,
          outcome: "ok",
          agent,
          dispatchId: id,
          models: { [model]: { input: t[0], output: t[1], cacheRead: t[2], cacheWrite: t[3] } },
        },
      ]),
    );
  const row = (r: ReturnType<typeof agentsReport>, a: string) => {
    const x = r.agents.find((y) => y.agent === a);
    if (!x) throw new Error(`no row for ${a}`);
    return x;
  };

  beforeEach(() => {
    tmp = makeTmpDir("agents-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir);
    clock = 0;
    writeFileSync(join(dir, "events.jsonl"), "");
  });
  afterEach(() => tmp.cleanup());

  /** C1: porter#1 sent back, fixer#2 approved. C2: porter#1 approved. C3: porter#1, never judged. */
  const scenario = () => {
    run("p1", "porter", { card: "C1", attempt: 1 });
    run("r1", "reviewer", { card: "C1" });
    verdict("r1", "reviewer", "C1", "changes", 1);
    run("f2", "fixer", { card: "C1", attempt: 2 });
    run("r2", "reviewer", { card: "C1" });
    verdict("r2", "reviewer", "C1", "approve", 2);
    run("p3", "porter", { card: "C2", attempt: 1 });
    run("r3", "reviewer", { card: "C2" });
    verdict("r3", "reviewer", "C2", "approve", 1);
    run("p4", "porter", { card: "C3", attempt: 1 });
    run("t1", "triager", { card: "C3" });
    tokens("p1", "porter", [10, 1000, 50_000, 2000]);
    tokens("p3", "porter", [30, 3000, 70_000, 4000], "model-b");
    tokens("f2", "fixer", [5, 500, 10_000, 1000]);
  };

  it("first-attempt approval counts only attempt-1 dispatches a gate judged; rework counts attempts above 1", () => {
    scenario();
    const r = agentsReport(dir);
    expect(r.agents.length).toBeGreaterThanOrEqual(4); // floor: porter, fixer, reviewer, triager were read
    expect(row(r, "porter").firstAttemptApproval).toEqual({ judged: 2, approved: 1, rate: 0.5 });
    expect(row(r, "porter").rework).toMatchObject({ runs: 0, of: 3, pct: 0 });
    // fixer's only run was approved, but on attempt 2: it is not a first-attempt approval, and not "100%".
    expect(row(r, "fixer").firstAttemptApproval).toEqual({ judged: 0, approved: 0, rate: null });
    expect(row(r, "fixer").rework).toMatchObject({ runs: 1, of: 1, pct: 1 });
    expect(r.unattributedVerdicts).toBe(0);
  });

  it("an agent with no verdict has approval null, a gate has rework null, and gates report what they decided", () => {
    scenario();
    const r = agentsReport(dir);
    expect(row(r, "triager").firstAttemptApproval.rate).toBeNull();
    expect(row(r, "triager").rework.pct).toBeNull();
    expect(row(r, "reviewer").firstAttemptApproval.rate).toBeNull();
    expect(row(r, "reviewer").rework.pct).toBeNull();
    expect(row(r, "reviewer").verdicts).toEqual({ approve: 2, changes: 1 });
    // porter's third dispatch (C3) was never judged: it is in no rate.
    expect(row(r, "porter").firstAttemptApproval.judged).toBe(2);
  });

  it("minutes and tokens are per run over the measured runs; models and rework tokens are named", () => {
    scenario();
    const r = agentsReport(dir);
    const porter = row(r, "porter");
    expect(porter.avgMinutes).toBe(5);
    expect(porter.tokens).toEqual({
      measured: 2,
      avgOutput: 2000,
      avgInputCacheWrite: 3020,
      avgCacheRead: 60_000,
    });
    expect(porter.models).toEqual({ "model-a": 1, "model-b": 1 });
    // p4 has no ledger line: counted as a run, not as zero tokens.
    expect(porter.runs).toBe(3);
    expect(r.notes.join(" ")).toContain("tokens not measured for");
    expect(row(r, "fixer").rework.tokens).toBe(5 + 500 + 10_000 + 1000);
    expect(row(r, "fixer").rework.tokensPct).toBe(1);
    expect(row(r, "triager").tokens.avgOutput).toBeNull();
  });

  it("cost needs a price table; an unpriced model is listed and its runs are not costed", () => {
    scenario();
    expect(row(agentsReport(dir), "porter").costUsd).toBeNull();
    const prices = { "model-a": { input: 1, output: 2, cacheRead: 0.5, cacheCreation: 3 } };
    const r = agentsReport(dir, { prices });
    expect(row(r, "porter").costUsd).toBeCloseTo((10 + 2000 + 25_000 + 6000) / 1e6, 10);
    expect(row(r, "porter").unpricedRuns).toBe(1);
    expect(r.unpriced).toEqual(["model-b"]);
  });

  it("a verdict with no attempt names no dispatch: counted aside, in nobody's rate; one verdict recorded twice counts once", () => {
    run("p1", "porter", { card: "C1", attempt: 1 });
    run("r1", "reviewer", { card: "C1" });
    verdict("r1", "reviewer", "C1", "approve"); // an older log: no attempt
    verdict("r1", "reviewer", "C1", "approve"); // PostToolUse and SubagentStop both wrote it
    const r = agentsReport(dir);
    expect(r.unattributedVerdicts).toBe(1);
    expect(row(r, "porter").firstAttemptApproval).toEqual({ judged: 0, approved: 0, rate: null });
    expect(row(r, "reviewer").verdicts).toEqual({ approve: 1, changes: 0 });
    expect(r.notes.join(" ")).toContain("name no producer dispatch");
  });

  it("a gate that could not judge is counted apart: no approval and no refusal, on old records too", () => {
    run("p1", "porter", { card: "C1", attempt: 1 });
    verdict("q1", "qa", "C1", "inconclusive", 1);
    // As it was written before: a refusal that names nothing.
    ev([
      {
        ...{ type: "review-verdict", ts: iso(9), card: "C1", verdict: "changes", by: "qa" },
        ...{ reasons: [], attempt: 1, id: "q2", round: 1 },
      },
    ]);
    const of = (name: string) => agentsReport(dir).agents.find((a) => a.agent === name);
    expect(of("qa")?.verdicts).toEqual({ approve: 0, changes: 0, inconclusive: 2 });
    expect(of("porter")?.firstAttemptApproval).toMatchObject({ judged: 0 });
  });

  it("any gate asking for changes makes the attempt a failure, even when another approves it", () => {
    run("p1", "porter", { card: "C1", attempt: 1 });
    run("r1", "reviewer", { card: "C1" });
    run("s1", "security", { card: "C1" });
    verdict("r1", "reviewer", "C1", "approve", 1);
    verdict("s1", "security", "C1", "changes", 1);
    expect(row(agentsReport(dir), "porter").firstAttemptApproval).toEqual({
      judged: 1,
      approved: 0,
      rate: 0,
    });
  });

  it("a verdict on one component is not attributed to another component's porter on the same page", () => {
    const start = (id: string, component: string, min: number) => ({
      type: "agent-start",
      ts: iso(min),
      id,
      agent: "parity:porter",
      round: 1,
      phase: "fix",
      component,
      page: "/cart",
      attempt: 1,
    });
    ev([
      start("h", "Hero", 0),
      { type: "agent-stop", ts: iso(1), id: "h", ok: true },
      start("f", "Footer", 2),
      { type: "agent-stop", ts: iso(3), id: "f", ok: true },
      {
        type: "review-verdict",
        ts: iso(4),
        component: "Hero",
        page: "/cart",
        verdict: "changes",
        by: "reviewer",
        reasons: ["Hero.tsx:12 — widths dropped"],
        attempt: 1,
        id: "g",
        round: 1,
      },
    ]);
    const porter = agentsReport(dir).agents.find((a) => a.agent === "porter");
    // Both are attempt 1: no rework. Only Hero was judged, and it asked for changes.
    expect(porter?.rework).toMatchObject({ runs: 0, of: 2 });
    expect(porter?.firstAttemptApproval).toMatchObject({ judged: 1, approved: 0, rate: 0 });
  });

  it("a run that died is not counted in the rework denominator", () => {
    ev([
      {
        type: "agent-start",
        ts: iso(0),
        id: "x",
        agent: "parity:fixer",
        round: 1,
        phase: "fix",
        card: "C",
        attempt: 1,
      },
      { type: "agent-stop", ts: iso(1), id: "x", ok: false, signal: "boom" },
      {
        type: "agent-start",
        ts: iso(2),
        id: "y",
        agent: "parity:fixer",
        round: 1,
        phase: "fix",
        card: "C",
        attempt: 1,
      },
      { type: "agent-stop", ts: iso(3), id: "y", ok: true },
    ]);
    expect(agentsReport(dir).agents.find((a) => a.agent === "fixer")?.rework).toMatchObject({
      runs: 0,
      of: 1,
    });
  });

  it("cost is a floor (`costPartial`) when a run is unpriced or its cache-write rate is unconfirmed", () => {
    run("p1", "porter");
    run("p2", "porter");
    tokens("p1", "porter", [1_000_000, 0, 0, 0], "claude-sonnet-5-5");
    tokens("p2", "porter", [0, 0, 0, 5], "some-future-model");
    const a = row(agentsReport(dir), "porter");
    expect(a.costUsd).toBeCloseTo(2);
    expect(a.costPartial).toBe(true);
    // False positive: every run priced in full is not a floor.
    run("f1", "fixer");
    tokens("f1", "fixer", [1_000_000, 0, 0, 0], "claude-sonnet-5-5");
    expect(row(agentsReport(dir), "fixer").costPartial).toBe(false);
  });

  it("a run with no ledger line yet makes the agent's cost a floor", () => {
    run("u1", "porter");
    run("u2", "porter");
    tokens("u1", "porter", [1_000_000, 0, 0, 0], "claude-sonnet-5-5");
    const a = row(agentsReport(dir), "porter");
    expect(a.costUsd).toBeCloseTo(2);
    expect(a.costPartial).toBe(true); // u2 is not measured: its cost is not in the sum
    tokens("u2", "porter", [1_000_000, 0, 0, 0], "claude-sonnet-5-5");
    expect(row(agentsReport(dir), "porter").costPartial).toBe(false);
    // A refused dispatch never ran and cost nothing: the sum is whole.
    ev([
      { type: "agent-start", ts: iso(500), id: "u3", agent: "parity:porter", task: "t" },
      { type: "agent-stop", ts: iso(500), id: "u3", agent: "parity:porter", ok: false, signal: "denied" },
    ]);
    expect(row(agentsReport(dir), "porter")).toMatchObject({ costPartial: false, denied: 1 });
  });

  it("--round and --phase narrow the dispatches, and the verdicts with them", () => {
    run("p1", "porter", { card: "C1", attempt: 1, round: 1, phase: "porting" });
    run("r1", "reviewer", { card: "C1", round: 1, phase: "porting" });
    verdict("r1", "reviewer", "C1", "changes", 1);
    run("f2", "fixer", { card: "C1", attempt: 2, round: 2, phase: "fix" });
    run("r2", "reviewer", { card: "C1", round: 2, phase: "fix" });
    verdict("r2", "reviewer", "C1", "approve", 2);
    const r1 = agentsReport(dir, { round: 1 });
    expect(r1.agents.map((a) => a.agent).sort()).toEqual(["porter", "reviewer"]);
    expect(row(r1, "reviewer").verdicts).toEqual({ approve: 0, changes: 1 });
    expect(row(r1, "porter").firstAttemptApproval.rate).toBe(0);
    const fix = agentsReport(dir, { phase: "fix" });
    expect(fix.agents.map((a) => a.agent).sort()).toEqual(["fixer", "reviewer"]);
    expect(row(fix, "reviewer").verdicts).toEqual({ approve: 1, changes: 0 });
    expect(agentsReport(dir, { round: 9 }).agents).toEqual([]);
  });

  it("the command prints JSON and a table, and exits 2 on nothing to report or a bad flag", () => {
    scenario();
    const out: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((s: string) => void out.push(s));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(agentsCommand({ dir, json: true, noCollect: true })).toBe(0);
      expect(
        JSON.parse(out[0] as string).agents.find((a: { agent: string }) => a.agent === "porter")
          .runs,
      ).toBe(3);
      expect(agentsCommand({ dir, noCollect: true })).toBe(0);
      expect(out[1]).toContain("1st-try ok");
      expect(out[1]).toMatch(/porter\s+3\s+5\s/);
      expect(agentsCommand({ dir, round: "x", noCollect: true })).toBe(2);
      expect(agentsCommand({ dir, round: "9", noCollect: true })).toBe(2);
      expect(agentsCommand({ dir: join(tmp.path, "none"), noCollect: true })).toBe(2);
    } finally {
      spy.mockRestore();
      errSpy.mockRestore();
    }
  });
});
