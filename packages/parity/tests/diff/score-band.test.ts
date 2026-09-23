import { describe, expect, it } from "vitest";
import {
  type PriorRun,
  computeScoreBand,
  formatScoreBand,
  scoreBandCaveat,
} from "../../src/diff/score-band.ts";
import type { CheckResult, Run } from "../../src/types/schema.ts";
import { makeRun } from "../helpers/make-run.ts";

const check = (name: string, status: CheckResult["status"]): CheckResult => ({
  name,
  status,
  severity: "medium",
  durationMs: 1,
  summary: name,
  issues: [],
});

const current = (score: number, checks: CheckResult[]): Pick<Run, "verdict" | "checks"> => ({
  verdict: { ...makeRun().verdict, score },
  checks,
});

const prior = (score: number, checks: CheckResult[]): PriorRun => ({
  score,
  checks: checks.map((c) => ({ name: c.name, status: c.status })),
});

describe("computeScoreBand", () => {
  it("says nothing worth showing on a first run", () => {
    const b = computeScoreBand(current(54, [check("a", "pass")]), []);
    expect(b.priorRuns).toBe(0);
    expect(b.worthShowing).toBe(false);
    expect(formatScoreBand(b)).toBeNull();
  });

  it("stays quiet when the score is steady", () => {
    const checks = [check("a", "pass")];
    const b = computeScoreBand(current(90, checks), [prior(90, checks), prior(89, checks)]);
    expect(b.spread).toBe(1);
    expect(b.worthShowing).toBe(false);
  });

  // The case that made this exist: a nine-point swing on a change that cannot
  // cost nine points. The spread alone is blunt — it mixes real improvement
  // with noise — so the flipping check is the finding.
  it("reports the spread and names the check that flipped", () => {
    const b = computeScoreBand(
      current(53, [check("visual-regression", "fail"), check("http-status", "pass")]),
      [
        prior(62, [check("visual-regression", "warn"), check("http-status", "pass")]),
        prior(57, [check("visual-regression", "fail"), check("http-status", "pass")]),
      ],
    );
    expect(b.spread).toBe(9);
    expect(b.flipping).toEqual([{ name: "visual-regression", statuses: ["fail", "warn"] }]);
    const line = formatScoreBand(b) ?? "";
    expect(line).toContain("53–62");
    expect(line).toContain("spread 9");
    expect(line).toContain("visual-regression");
  });

  // A flip means the number is not measuring the code, which a reader needs to
  // know however small the spread happens to be this time.
  it("is worth showing on a flip even inside the spread threshold", () => {
    const b = computeScoreBand(current(90, [check("a", "fail")]), [prior(90, [check("a", "pass")])]);
    expect(b.spread).toBe(0);
    expect(b.worthShowing).toBe(true);
    expect(scoreBandCaveat(b)).toContain("do not track the code");
  });

  it("has no caveat when nothing flipped", () => {
    const checks = [check("a", "pass")];
    const b = computeScoreBand(current(80, checks), [prior(70, checks)]);
    expect(b.spread).toBe(10);
    expect(b.worthShowing).toBe(true);
    expect(scoreBandCaveat(b)).toBeNull();
  });

  // A check added or removed between runs differs for a reason that is not
  // instability. Calling it a flip would send someone to debug working code —
  // the same failure mode the states verdicts exist to avoid.
  it("ignores a check that is not present in every compared run", () => {
    const b = computeScoreBand(current(90, [check("a", "pass"), check("new", "fail")]), [
      prior(90, [check("a", "pass")]),
    ]);
    expect(b.flipping).toEqual([]);
  });

  it("ignores a check the current run no longer reports", () => {
    const b = computeScoreBand(current(90, [check("a", "pass")]), [
      prior(90, [check("a", "pass"), check("removed", "fail")]),
    ]);
    expect(b.flipping).toEqual([]);
  });

  it("orders flipping checks by name so two runs print identically", () => {
    const b = computeScoreBand(current(90, [check("z", "fail"), check("a", "fail")]), [
      prior(90, [check("z", "pass"), check("a", "pass")]),
    ]);
    expect(b.flipping.map((f) => f.name)).toEqual(["a", "z"]);
  });

  it("puts the current score first, so the band reads against it", () => {
    const b = computeScoreBand(current(54, []), [prior(53, []), prior(62, [])]);
    expect(b.scores[0]).toBe(54);
  });
});
