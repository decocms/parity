import { describe, expect, it } from "vitest";
import { buildSummary, formatSummary } from "../../src/commands/summary.ts";
import type { Issue } from "../../src/types/schema.ts";
import { makeIssue, makeRun } from "../helpers/make-run.ts";

const verdict = (over: object = {}) => ({ ...makeRun().verdict, ...over });

describe("buildSummary", () => {
  const issues = [
    makeIssue({
      id: "a1",
      check: "seo",
      severity: "high",
      page: "/a",
      summary: "title missing on /a",
    }),
    makeIssue({
      id: "a2",
      check: "seo",
      severity: "high",
      page: "/b",
      summary: "title missing on /b",
    }),
    makeIssue({ id: "b1", check: "cls", severity: "low", page: "/a", summary: "shift 0.2" }),
  ];

  it("counts per check and folds one root cause into a row", () => {
    const s = buildSummary(makeRun({ id: "r2", issues }));
    expect(s.byCheck[0]).toEqual({ check: "seo", count: 2, worst: "high" });
    expect(s.top).toHaveLength(2);
    expect(s.top[0]).toMatchObject({ check: "seo", count: 2, pages: 2 });
  });

  it("diffs by issue id", () => {
    const prev = makeRun({ id: "r1", issues: [issues[0] as Issue, makeIssue({ id: "gone" })] });
    const s = buildSummary(makeRun({ id: "r2", issues }), prev);
    expect(s.delta).toMatchObject({
      vs: "r1",
      fixed: ["gone"],
      added: ["a2", "b1"],
      persisting: 1,
    });
  });

  it("gives no score and no score delta for an inconclusive run (the 0 means nothing)", () => {
    const run = makeRun({ verdict: verdict({ status: "inconclusive", score: 0 }) });
    const s = buildSummary(run, makeRun({ id: "p" }));
    expect(s.score).toBeNull();
    expect(s.delta?.score).toBeNull();
    expect(formatSummary(s)).toContain("INCONCLUSIVE");
    expect(formatSummary(s)).not.toContain("score 0");
  });

  it("refuses a score delta across score formulas", () => {
    const a = makeRun({ verdict: verdict({ scoreVersion: 2, score: 80 }) });
    const b = makeRun({ id: "p", verdict: verdict({ scoreVersion: 1, score: 30 }) });
    expect(buildSummary(a, b).delta?.score).toBeNull();
    const c = makeRun({ id: "p", verdict: verdict({ scoreVersion: 2, score: 30 }) });
    expect(buildSummary(a, c).delta?.score).toBe(50);
  });
});
