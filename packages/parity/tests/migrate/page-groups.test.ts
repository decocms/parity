import { describe, expect, it } from "vitest";
import {
  attainment,
  averageOf,
  belowTarget,
  gapsText,
  groupsSaid,
  measuredBelow,
} from "../../src/migrate/milestones.ts";
import { scored } from "../helpers/page-groups.ts";

const names = (r: Parameters<typeof belowTarget>[0], visual = 95) =>
  belowTarget(r, visual).map((g) => g.group);

describe("a page against its target: every group at its own, never the average", () => {
  it("95/100/100 is at target, 100/100/92 is not although its average is above 95", () => {
    expect(names(scored(95))).toEqual([]);
    const short = scored(100, 100, 92);
    expect(short.score).toBeGreaterThan(95);
    expect(names(short)).toEqual(["seo"]);
    expect(names(scored(94))).toEqual(["visual"]);
    expect(names(scored(100, 99, 100))).toEqual(["behaviour"]);
  });

  it("the one recorded number moves the visual target only", () => {
    expect(names(scored(80), 80)).toEqual([]);
    expect(names(scored(80, 90, 100), 80)).toEqual(["behaviour"]);
  });

  it("a group not measured is not at target, did not fall, and counts 0 in the average", () => {
    const r = scored(99, 100, null);
    expect(belowTarget(r, 95)).toEqual([{ group: "seo", score: null, target: 100 }]);
    expect(measuredBelow(r, 95)).toEqual([]);
    expect(r.score).toBe(66);
    expect(names(null)).toEqual(["visual", "behaviour", "seo"]);
    expect(averageOf(scored(null).groups)).toBeNull();
    // 99.67 is not a 100.
    expect(averageOf({ visual: 99, behaviour: 100, seo: 100 })).toBe(99);
  });

  it("says each group, for the log and for a person", () => {
    const r = scored(85, null, 92);
    expect(gapsText(belowTarget(r, 95))).toBe(
      "visual 85 of 95, behaviour not measured, seo 92 of 100",
    );
    expect(groupsSaid(r.groups, 95)).toBe(
      "Visual 85 de 95 · Funcionamento não medido · SEO 92 de 100",
    );
    expect(groupsSaid(scored(96).groups, 95)).toBe("Visual 96 · Funcionamento 100 · SEO 100");
  });

  it("a milestone counts by the same rule", () => {
    const m = { id: "m", name: "M", pages: [], flows: [], missing: [], resolved: ["/", "/b"] };
    const readings = new Map([
      ["/", { ...scored(95), runId: "r" }],
      ["/b", { ...scored(100, 100, 92), runId: "r" }],
    ]);
    const a = attainment({ ...m, target: 95 }, readings, { runId: "r", atTarget: 1, total: 2 });
    expect(a.pages.map((p) => p.atTarget)).toEqual([true, false]);
    expect(a.pages[1]?.said).toContain("SEO 92 de 100");
    expect(a).toMatchObject({ complete: { atTarget: 1, measured: 2 }, done: false });
  });

  it("a page read against the store's previous recording is shown with its number and is not at target", () => {
    const m = { id: "m", name: "M", pages: [], flows: [], missing: [], resolved: ["/", "/b"] };
    const readings = new Map([
      ["/", { ...scored(99), runId: "r" }],
      ["/b", { ...scored(99), runId: "r", beforeRecording: true as const }],
    ]);
    const a = attainment({ ...m, target: 95 }, readings, { runId: "r", atTarget: 2, total: 2 });
    expect(a.pages).toHaveLength(2);
    expect(a.pages.map((p) => [p.atTarget, p.beforeRecording])).toEqual([
      [true, undefined],
      [false, true],
    ]);
    expect(a.pages[1]?.score).toBe(99);
    expect(a).toMatchObject({ complete: { atTarget: 1, measured: 2 }, done: false });
  });
});
