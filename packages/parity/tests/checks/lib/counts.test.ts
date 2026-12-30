import { describe, expect, it } from "vitest";
import {
  addWithheld,
  describeCounts,
  describeModuleCounts,
  recountPassed,
  sumByUnit,
  unitCounts,
} from "../../../src/checks/lib/counts.ts";
import { applyAcceptedFindings } from "../../../src/diff/expected-divergence.ts";
import { computeModuleVerdicts } from "../../../src/engine/verdict.ts";
import { moduleTableLines } from "../../../src/commands/pr.ts";
import { buildSummary, formatSummary } from "../../../src/commands/summary.ts";
import { buildDeckModel } from "../../../src/report/deck-model.ts";
import { renderHtmlReport } from "../../../src/report/render.ts";
import { CheckResult, Run } from "../../../src/types/schema.ts";
import { makeIssue, makeRun } from "../../helpers/make-run.ts";

const issue = (page: string, over = {}) =>
  makeIssue({ id: `x:${page}:${Math.random()}`, page, ...over });
const check = (over: Partial<CheckResult> = {}): CheckResult => ({
  name: "html-structural-diff",
  status: "pass",
  severity: "high",
  durationMs: 1,
  summary: "s",
  issues: [],
  ...over,
});

describe("unitCounts", () => {
  it("counts a unit with several issues once", () => {
    const c = unitCounts({
      unit: "page-pair",
      judged: ["a", "b", "c"],
      issues: [issue("a"), issue("a"), issue("a")],
    });
    expect(c).toEqual({ unit: "page-pair", compared: 3, passed: 2, inconclusive: 0 });
  });

  it("moves a unit whose only issues are inconclusive to the inconclusive bucket, never passed", () => {
    const c = unitCounts({
      unit: "page-pair",
      judged: ["a", "b"],
      issues: [issue("a", { inconclusive: true })],
    });
    expect(c).toEqual({ unit: "page-pair", compared: 1, passed: 1, inconclusive: 1 });
  });

  it("an inconclusive issue next to a live one leaves the unit judged and failed", () => {
    const c = unitCounts({
      unit: "page-pair",
      judged: ["a"],
      issues: [issue("a", { inconclusive: true }), issue("a")],
    });
    expect(c).toEqual({ unit: "page-pair", compared: 1, passed: 0, inconclusive: 0 });
  });

  it("keeps a unit judged when its inconclusive issue is declared informational", () => {
    const note = issue("a", { inconclusive: true, id: "note:a" });
    const c = unitCounts({
      unit: "page-pair",
      judged: ["a"],
      issues: [note],
      informational: (i) => i.id.startsWith("note:"),
    });
    expect(c).toEqual({ unit: "page-pair", compared: 1, passed: 1, inconclusive: 0 });
  });

  it("does not let an accepted issue fail its unit", () => {
    const c = unitCounts({
      unit: "page-pair",
      judged: ["a"],
      issues: [issue("a", { accepted: { note: "decided" } })],
    });
    expect(c.passed).toBe(1);
  });

  it("counts unjudged units as inconclusive and a live finding on one as judged-and-failed", () => {
    const c = unitCounts({
      unit: "page-pair",
      judged: ["a"],
      unjudged: ["a", "b", "c"],
      issues: [issue("c")],
    });
    expect(c).toEqual({ unit: "page-pair", compared: 2, passed: 1, inconclusive: 1 });
    expect(c.compared! + c.inconclusive!).toBeLessThanOrEqual(3);
  });

  it("zero units compared is compared 0, which describes as 'nothing compared'", () => {
    const c = unitCounts({ unit: "page-pair", judged: [], issues: [] });
    expect(c).toEqual({ unit: "page-pair", compared: 0, passed: 0, inconclusive: 0 });
    expect(describeCounts(c)).toBe("nothing compared");
    expect(describeCounts(c)).not.toMatch(/0\/0/);
  });

  it("returns NO counts when a live issue cannot be attributed to a unit (would read as clean)", () => {
    expect(
      unitCounts({ unit: "page-pair", judged: ["a"], issues: [makeIssue({ page: undefined })] }),
    ).toEqual({});
    expect(unitCounts({ unit: "page-pair", judged: ["a"], issues: [issue("zzz")] })).toEqual({});
  });
});

describe("addWithheld / recountPassed", () => {
  it("adds guard-withheld units to inconclusive only for a counting check", () => {
    const counted = check({ compared: 2, passed: 2, inconclusive: 0, unit: "page-pair" });
    expect(addWithheld(counted, 3).inconclusive).toBe(3);
    expect(addWithheld(counted, 3).compared).toBe(2);
    expect(addWithheld(check(), 3).inconclusive).toBeUndefined();
  });

  it("recounts passed once a finding is accepted, via applyAcceptedFindings", () => {
    const failing = issue("a", { check: "html-structural-diff", id: "i-1" });
    const c = check({
      compared: 2,
      passed: 1,
      unit: "page-pair",
      issues: [failing],
      status: "fail",
    });
    applyAcceptedFindings([c], [{ check: "html-structural-diff", note: "decided" }]);
    expect(failing.accepted).toBeDefined();
    expect(c.passed).toBe(2);
    expect(c.compared).toBe(2);
  });

  it("recountPassed leaves `passed` alone when nothing was accepted, even if keys collide", () => {
    const c = check({
      compared: 3,
      passed: 1,
      unit: "flow-step",
      issues: [issue("same", { id: "a" }), issue("same", { id: "b" })],
    });
    recountPassed(c);
    expect(c.passed).toBe(1);
  });

  it("recountPassed never over-counts: two live issues sharing a page, one accepted", () => {
    // Custom unit (purchase-journey style): two failing steps carry the same `page`.
    const keep = issue("same", { id: "a" });
    const gone = issue("same", { id: "b", accepted: { note: "decided" } });
    const c = check({ compared: 3, passed: 1, unit: "flow-step", issues: [keep, gone] });
    recountPassed(c);
    expect(c.passed).toBe(1);
  });

  it("recountPassed: every issue on a page-pair check accepted makes the unit pass again", () => {
    const c = check({
      compared: 2,
      passed: 1,
      unit: "page-pair",
      issues: [
        issue("a", { id: "a1", accepted: { note: "d" } }),
        issue("a", { id: "a2", accepted: { note: "d" } }),
      ],
    });
    recountPassed(c);
    expect(c.passed).toBe(2);
  });

  it("recountPassed ignores a check with no counts", () => {
    const c = check({ issues: [issue("a")] });
    recountPassed(c);
    expect(c.passed).toBeUndefined();
  });
});

describe("module aggregation", () => {
  const counting = (name: string, unit: string, compared: number, passed: number, inc = 0) =>
    check({ name, compared, passed, inconclusive: inc, unit });

  it("sums per unit, never across units, and says how many checks do not count", () => {
    const checks = [
      counting("html-structural-diff", "page-pair", 10, 8, 1),
      counting("image-loading-health", "page-pair", 10, 10),
      counting("purchase-journey-flow", "flow-step", 9, 9),
      check({ name: "cache-coverage" }), // no natural unit
    ];
    const rows = sumByUnit(checks.slice(0, 3));
    expect(rows.rows).toEqual([
      { unit: "page-pair", compared: 20, passed: 18, inconclusive: 1, checks: 2 },
      { unit: "flow-step", compared: 9, passed: 9, inconclusive: 0, checks: 1 },
    ]);

    const mv = computeModuleVerdicts(checks, []);
    const html = mv.find((m) => m.module === "html");
    expect(html?.counts).toEqual([
      { unit: "page-pair", compared: 20, passed: 18, inconclusive: 1, checks: 2 },
    ]);
    // html has 2 counting checks of the 2 present here; cache has 0 of 1.
    expect(html?.checksCounting).toBe(2);
    const cache = mv.find((m) => m.module === "cache");
    expect(cache?.counts).toBeUndefined();
    expect(cache?.checksCounting).toBeUndefined();
  });

  it("a module with counting and non-counting checks states the coverage", () => {
    const mv = computeModuleVerdicts(
      [
        counting("html-structural-diff", "page-pair", 5, 4),
        check({ name: "image-loading-health" }),
      ],
      [],
    ).find((m) => m.module === "html");
    expect(mv?.checksRun).toBe(2);
    expect(mv?.checksCounting).toBe(1);
    expect(describeModuleCounts(mv?.counts, mv?.checksCounting, mv!.checksRun)).toBe(
      "4/5 page-pair judgements (1 of 2 checks count)",
    );
  });

  it("two checks over the same two pages sum to 4 judgements, and the text cannot read as 4 pages", () => {
    const checks = [
      counting("html-structural-diff", "page-pair", 2, 2),
      counting("image-loading-health", "page-pair", 2, 1),
    ];
    const mv = computeModuleVerdicts(checks, []).find((m) => m.module === "html")!;
    expect(mv.counts).toEqual([
      { unit: "page-pair", compared: 4, passed: 3, inconclusive: 0, checks: 2 },
    ]);
    const text = describeModuleCounts(mv.counts, mv.checksCounting, mv.checksRun)!;
    expect(text).toBe("3/4 page-pair judgements (2 of 2 checks count)");
    expect(text).not.toMatch(/4 page-pairs/);
    expect(text).toMatch(/judgements/);
  });

  it("does not change status or score of a module (reporting only)", () => {
    const base = computeModuleVerdicts([check({ name: "html-structural-diff" })], [])[0]!;
    const counted = computeModuleVerdicts(
      [counting("html-structural-diff", "page-pair", 5, 0)],
      [],
    )[0]!;
    expect(counted.score).toBe(base.score);
    expect(counted.status).toBe(base.status);
  });
});

describe("rendering", () => {
  const run = (checks: CheckResult[]): Run =>
    makeRun({ checks, moduleVerdicts: computeModuleVerdicts(checks, []) });

  it("renders `—` for a check and a module that do not count, never 0/0", () => {
    const r = run([check({ name: "cache-coverage" })]);
    const html = renderHtmlReport(r, "/tmp/run");
    expect(html).toContain(">—</td>");
    expect(html).not.toMatch(/0\/0/);
    const pr = moduleTableLines(r).join("\n");
    expect(pr).toMatch(/\| cache \| .* \| — \|/);
    expect(pr).not.toMatch(/0\/0/);
  });

  it("renders counts, and 'nothing compared' for compared 0", () => {
    const r = run([
      check({
        name: "html-structural-diff",
        compared: 147,
        passed: 142,
        inconclusive: 3,
        unit: "page-pair",
      }),
      check({
        name: "network-summary-delta",
        compared: 0,
        passed: 0,
        inconclusive: 0,
        unit: "page-pair",
      }),
    ]);
    const html = renderHtmlReport(r, "/tmp/run");
    expect(html).toContain("142/147 page-pairs · 3 inconclusive");
    expect(html).toContain("nothing compared");
    expect(moduleTableLines(r).join("\n")).toContain("142/147 page-pair judgements");
  });
});

describe("a module that measured nothing is named on every surface, with no number", () => {
  const base = makeRun({ moduleVerdicts: [] });
  const r: Run = { ...base, verdict: { ...base.verdict, modulesNotMeasured: ["scenarios"] } };

  it("HTML, PR table, deck and summary", () => {
    expect(renderHtmlReport(r, "/tmp/run")).toContain(
      "Modules not measured (out of the score): scenarios",
    );
    expect(moduleTableLines(r)).toContain("| scenarios | — | not measured | — |");
    expect(buildDeckModel(r).modules).toEqual([
      { module: "scenarios", score: null, status: "not measured", tone: "neutral" },
    ]);
    expect(formatSummary(buildSummary(r))).toContain(
      "modules not measured (out of the score): scenarios",
    );
  });

  it("survives the report schema", () => {
    expect(Run.parse(r).verdict.modulesNotMeasured).toEqual(["scenarios"]);
  });
});

describe("old-shape reports still parse", () => {
  it("a CheckResult without any count field is valid", () => {
    const parsed = CheckResult.parse({
      name: "x",
      status: "pass",
      severity: "low",
      durationMs: 1,
      summary: "s",
      issues: [],
    });
    expect(parsed.compared).toBeUndefined();
    expect(parsed.unit).toBeUndefined();
  });

  it("a Run whose moduleVerdicts carry no counts is valid", () => {
    const base = makeRun({
      moduleVerdicts: [
        {
          module: "html",
          score: 90,
          status: "pass",
          critical: 0,
          high: 0,
          medium: 0,
          low: 0,
          checksRun: 1,
          pagesAnalyzed: 1,
        },
      ],
    });
    expect(Run.safeParse(JSON.parse(JSON.stringify(base))).success).toBe(true);
  });

  it("the new fields round-trip", () => {
    const c = CheckResult.parse(
      check({ compared: 3, passed: 2, inconclusive: 1, unit: "page-pair" }),
    );
    expect(c).toMatchObject({ compared: 3, passed: 2, inconclusive: 1, unit: "page-pair" });
  });
});
