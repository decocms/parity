import { describe, expect, it } from "vitest";
import type { MigrationEvent } from "../../src/events.ts";
import { type StepsReport, compareSteps, computeSteps } from "../../src/timeline/steps.ts";

const T0 = Date.parse("2026-12-01T10:00:00Z");
const ev = (min: number, type: string, data: Record<string, unknown> = {}): MigrationEvent => ({
  ts: new Date(T0 + min * 60_000).toISOString(),
  type,
  ...data,
});
const M = 60_000;
const report = (events: MigrationEvent[]): StepsReport => {
  const r = computeSteps(events);
  if (r.noData) throw new Error(r.reason);
  return r;
};

describe("parity time --steps", () => {
  it("keeps wall and summed time apart when agents run in parallel on several workers", () => {
    const r = report([
      ev(0, "agent-start", { id: "a", agent: "parity:fixer", card: "c1" }),
      ev(0, "agent-start", { id: "b", agent: "parity:fixer", card: "c2" }),
      ev(5, "agent-start", { id: "c", agent: "parity:porter", card: "c3" }),
      ev(10, "agent-stop", { id: "a", ok: true }),
      ev(10, "agent-stop", { id: "b", ok: true }),
      ev(20, "agent-stop", { id: "c", ok: true }),
    ]);
    expect(r.kinds).toHaveLength(1);
    expect(r.kinds[0]).toMatchObject({
      kind: "agent",
      n: 3,
      totalMs: 35 * M,
      medianMs: 10 * M,
      p90Ms: 15 * M,
    });
    expect(r.work).toEqual({ wallMs: 20 * M, summedMs: 35 * M });
  });

  it("does not sum a page-loop step's worker pieces twice", () => {
    const r = report([
      ev(0, "step-start", { id: "s1", step: "build", page: "/", sha: "abc" }),
      ev(1, "span-start", { spanId: "x", kind: "task", task: "s1" }),
      ev(1, "span", { kind: "checkout", task: "s1", ms: M }),
      ev(5, "span", { kind: "install", task: "s1", ms: 3 * M }),
      ev(9, "span", { kind: "command", task: "s1", ms: 4 * M }),
      ev(9, "span-stop", { spanId: "x", kind: "task", ms: 8 * M, result: "done" }),
      ev(10, "step-stop", { id: "s1", step: "build", page: "/", outcome: "ok" }),
    ]);
    expect(r.kinds.map((k) => k.kind).sort()).toEqual(["build", "checkout", "command", "install"]);
    // The step's 10 minutes hold the pieces: summed is the step, not step + pieces + task.
    expect(r.work).toEqual({ wallMs: 10 * M, summedMs: 10 * M });
  });

  it("finds the same build twice on one commit, and the time of attempts that failed and were done again", () => {
    const r = report([
      ev(0, "span", { kind: "build", sha: "abc", ms: 4 * M }),
      ev(10, "span", { kind: "build", sha: "abc", ms: 5 * M }),
      // Not done again: another commit.
      ev(20, "span", { kind: "build", sha: "def", ms: 6 * M }),
      ev(30, "agent-start", { id: "f1", agent: "parity:fixer", card: "c1" }),
      ev(37, "agent-stop", { id: "f1", ok: false, signal: "failed: tests" }),
      ev(40, "agent-start", { id: "f2", agent: "parity:fixer", card: "c1" }),
      ev(43, "agent-stop", { id: "f2", ok: true }),
      // A last attempt that failed is the open problem, not work lost to a retry.
      ev(50, "agent-start", { id: "g1", agent: "parity:fixer", card: "c2" }),
      ev(52, "agent-stop", { id: "g1", ok: false }),
    ]);
    expect(r.redone.sameCommit).toEqual([{ kind: "build", sha: "abc", n: 2, extraMs: 5 * M }]);
    expect(r.redone.afterFailure).toEqual([{ kind: "agent", on: "c1", failed: 1, lostMs: 7 * M }]);
    expect(r.redone.totalMs).toBe(12 * M);
  });

  it("gives the share that was waiting by reason, one reason's overlaps once", () => {
    const r = report([
      ev(0, "phase-change", { phase: "porting" }),
      ev(10, "halt-start", { haltId: "h1", reason: "waiting-owner" }),
      ev(15, "question-parked", { id: "q1", kind: "hard-stop" }),
      ev(30, "halt-end", { haltId: "h1" }),
      ev(40, "question-answered", { id: "q1" }),
      ev(50, "halt-start", { haltId: "h2", reason: "usage-limit" }),
      ev(60, "halt-end", { haltId: "h2" }),
      ev(100, "note"),
    ]);
    expect(r.waiting.byReason).toHaveLength(2);
    expect(r.waiting.byReason[0]).toMatchObject({
      reason: "person",
      n: 2,
      wallMs: 30 * M,
      summedMs: 45 * M,
    });
    expect(r.waiting.byReason[1]).toMatchObject({ reason: "usage-limit", wallMs: 10 * M });
    expect(r.waiting.wallMs).toBe(40 * M);
    expect(r.waiting.share).toBeCloseTo(0.4);
  });

  it("lists a span that was never closed and adds none of it up", () => {
    const r = report([
      ev(0, "span-start", { spanId: "k", kind: "install", task: "t" }),
      ev(1, "span", { kind: "checkout", ms: M }),
      ev(500, "note"),
    ]);
    const install = r.kinds.find((k) => k.kind === "install");
    expect(install).toMatchObject({ n: 0, totalMs: 0, open: 1 });
    expect(r.open.count).toBe(1);
    expect(r.work.summedMs).toBe(M);
  });

  it("says nothing was measured instead of an empty report", () => {
    expect(computeSteps([])).toMatchObject({ noData: true });
    expect(computeSteps([ev(0, "note"), ev(5, "commit")])).toMatchObject({ noData: true });
  });

  it("compares two runs kind by kind, and a kind on one side only is not a zero", () => {
    const a = report([
      ev(0, "span", { kind: "build", ms: 10 * M }),
      ev(1, "span", { kind: "install", ms: M }),
    ]);
    const b = report([
      ev(0, "span", { kind: "build", ms: 4 * M }),
      ev(1, "span", { kind: "capture", ms: 2 * M }),
    ]);
    const c = compareSteps(a, b);
    expect(c.kinds).toHaveLength(3);
    expect(c.kinds.find((k) => k.kind === "build")?.deltaMs).toBe(-6 * M);
    expect(c.kinds.find((k) => k.kind === "install")).toMatchObject({ b: null, deltaMs: null });
    expect(c.kinds.find((k) => k.kind === "capture")).toMatchObject({ a: null, deltaMs: null });
  });
});
