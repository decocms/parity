import { describe, expect, it } from "vitest";
import { computeVariance, formatVariance, isStable } from "../../src/diff/variance.ts";
import type { CheckResult, Run } from "../../src/types/schema.ts";
import { makeIssue, makeRun } from "../helpers/make-run.ts";

const check = (name: string, status: CheckResult["status"], issues = 0): CheckResult => ({
  name,
  status,
  severity: "medium",
  durationMs: 1,
  summary: name,
  issues: Array.from({ length: issues }, (_, i) => makeIssue({ id: `${name}-${i}` })),
});

const run = (id: string, score: number, checks: CheckResult[], over: Partial<Run> = {}): Run =>
  makeRun({
    id,
    checks,
    ...over,
    verdict: { ...makeRun().verdict, score, scoreVersion: 2, ...(over.verdict ?? {}) },
  });

describe("computeVariance", () => {
  it("needs at least two runs", () => {
    const r = computeVariance([run("a", 90, [])]);
    expect(r.comparable).toBe(false);
    expect(r.incomparableReason).toContain("at least two");
  });

  // A spread between two different sites is not variance, it is a mistake.
  // Averaging it would manufacture a reassuring number out of an error.
  it("refuses runs of different host pairs instead of calling them unstable", () => {
    const r = computeVariance([
      run("a", 90, []),
      run("b", 40, [], { candUrl: "https://other.example.com" }),
    ]);
    expect(r.comparable).toBe(false);
    expect(r.incomparableReason).toContain("different host pairs");
    expect(r.unstable).toEqual([]);
  });

  it("refuses runs scored by different formula versions", () => {
    const r = computeVariance([
      run("a", 90, []),
      run("b", 90, [], { verdict: { ...makeRun().verdict, score: 90, scoreVersion: 1 } }),
    ]);
    expect(r.comparable).toBe(false);
    expect(r.incomparableReason).toContain("score versions");
  });

  it("reports the score spread", () => {
    const r = computeVariance([run("a", 90, []), run("b", 87, []), run("c", 91.5, [])]);
    expect(r.scores).toEqual([90, 87, 91.5]);
    expect(r.scoreSpread).toBe(4.5);
  });

  it("is clean when every check reported identically", () => {
    const checks = [check("http-status", "pass"), check("console-errors", "warn", 2)];
    const r = computeVariance([run("a", 90, checks), run("b", 90, structuredClone(checks))]);
    expect(r.unstable).toEqual([]);
    expect(isStable(r)).toBe(true);
  });

  it("names a check whose status flipped", () => {
    const r = computeVariance([
      run("a", 90, [check("spa-navigation", "pass")]),
      run("b", 84, [check("spa-navigation", "fail")]),
    ]);
    expect(r.unstable).toHaveLength(1);
    expect(r.unstable[0]).toMatchObject({ name: "spa-navigation", flipsStatus: true });
    expect(isStable(r)).toBe(false);
  });

  it("names a check whose issue count wobbled without flipping", () => {
    const r = computeVariance([
      run("a", 90, [check("network-summary", "warn", 3)]),
      run("b", 90, [check("network-summary", "warn", 5)]),
    ]);
    expect(r.unstable[0]).toMatchObject({ name: "network-summary", flipsStatus: false });
    expect(r.unstable[0]?.issueCounts).toEqual([3, 5]);
  });

  // A flip changes the verdict; a count wobble only nudges the score. Ordering
  // them the other way round buries the finding that matters.
  it("ranks a status flip above a count wobble", () => {
    const r = computeVariance([
      run("a", 90, [check("wobbler", "warn", 1), check("flipper", "pass")]),
      run("b", 90, [check("wobbler", "warn", 9), check("flipper", "fail")]),
    ]);
    expect(r.unstable.map((u) => u.name)).toEqual(["flipper", "wobbler"]);
  });

  // A check that ran in one run and not another behaved correctly — it was a
  // module-selection or precondition difference. Calling it flaky sends
  // someone debugging working code.
  it("separates inconsistently-run checks from unstable ones", () => {
    const r = computeVariance([
      run("a", 90, [check("stable", "pass"), check("only-in-a", "pass")]),
      run("b", 90, [check("stable", "pass")]),
    ]);
    expect(r.inconsistentlyRun).toEqual(["only-in-a"]);
    expect(r.unstable).toEqual([]);
  });

  it("is stable within the score budget and unstable outside it", () => {
    const r = computeVariance([run("a", 90, []), run("b", 87, [])]);
    expect(isStable(r, 1)).toBe(false);
    expect(isStable(r, 5)).toBe(true);
  });

  // A flip is disqualifying at any budget: the verdict changed, not the score.
  it("is never stable while a check flips, however generous the budget", () => {
    const r = computeVariance([
      run("a", 90, [check("x", "pass")]),
      run("b", 90, [check("x", "fail")]),
    ]);
    expect(isStable(r, 100)).toBe(false);
  });
});

describe("formatVariance", () => {
  it("explains an incomparable pair rather than printing a spread", () => {
    const out = formatVariance(
      computeVariance([run("a", 90, []), run("b", 40, [], { candUrl: "https://x.example.com" })]),
    );
    expect(out).toContain("cannot compare");
    expect(out).not.toContain("spread");
  });

  it("states whether a score change can be attributed to the code", () => {
    const clean = formatVariance(computeVariance([run("a", 90, []), run("b", 90, [])]));
    expect(clean).toContain("STABLE");
    expect(clean).toContain("attributed to the code");

    const dirty = formatVariance(
      computeVariance([
        run("a", 90, [check("x", "pass")]),
        run("b", 90, [check("x", "fail")]),
      ]),
    );
    expect(dirty).toContain("UNSTABLE");
    expect(dirty).toContain("FLIP");
  });

  it("labels inconsistently-run checks as selection, not noise", () => {
    const out = formatVariance(
      computeVariance([run("a", 90, [check("only-a", "pass")]), run("b", 90, [])]),
    );
    expect(out).toContain("not noise");
  });
});
