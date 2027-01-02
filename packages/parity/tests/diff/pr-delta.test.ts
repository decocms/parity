import { describe, expect, it } from "vitest";
import type { HeatmapViewportResult } from "../../src/commands/heatmap.ts";
import type { HotspotFinding } from "../../src/diff/hotspot-findings.ts";
import { findingKey, viewportDelta } from "../../src/diff/pr-delta.ts";

const finding = (
  key: string,
  prop: string,
  over: Partial<HotspotFinding> = {},
): HotspotFinding => ({
  type: "color",
  hotspot: { x: 0, y: 0, width: 10, height: 10, pixelCount: 1 },
  nodes: [
    {
      key,
      label: null,
      tag: "div",
      rect: { x: 0, y: 0, width: 10, height: 10 },
      deltas: [{ key, label: null, prop, prod: "a", cand: "b", deltaPx: 0, weight: 1 }],
    },
  ],
  summary: `${key} ${prop}`,
  truncated: false,
  ...over,
});

const vp = (verdict: HeatmapViewportResult["verdict"], findings: HotspotFinding[] = []) =>
  ({
    label: "mobile",
    verdict,
    reason: verdict === "inconclusive" ? "prod unstable" : undefined,
    findings,
  }) as HeatmapViewportResult;

describe("viewportDelta", () => {
  it("is identical when base and cand are the same picture, though neither fits prod's size", () => {
    const d = viewportDelta(vp("inconclusive"), vp("inconclusive"), true);
    expect(d.verdict).toBe("identical");
    expect(d.reason).toContain("prod unstable");
    // Without that proof, two unread sides say nothing about the PR.
    expect(viewportDelta(vp("inconclusive"), vp("inconclusive")).verdict).toBe("inconclusive");
  });
  const themeColor = finding("main>p[0]", "color");
  const fontFace = finding("h1", "font-family", { type: "typography" });

  it("a pre-existing diff main already carries is not blamed on the PR", () => {
    const d = viewportDelta(vp("differs", [themeColor]), vp("differs", [themeColor]));
    expect(d).toMatchObject({ verdict: "identical", preExisting: 1, introduced: [] });
  });

  const moved = (key: string, prop: string, deltaPx: number, type: HotspotFinding["type"] = "offset") =>
    finding(key, prop, {
      type,
      nodes: [
        {
          ...{ key, label: null, tag: "div", rect: { x: 0, y: 0, width: 10, height: 10 } },
          deltas: [{ key, label: null, prop, prod: "0", cand: `${deltaPx}`, deltaPx, weight: 1 }],
        },
      ],
    });

  it("the 1px a reorder leaves was in the base's bigger difference on that element (false positive)", () => {
    const before = moved("main>div[1]", "rect.offsetY", 400);
    before.nodes[0]?.deltas.push({ ...moved("main>div[1]", "rect.width", -1).nodes[0]!.deltas[0]! });
    const left = moved("main>div[1]", "rect.width", -1, "size");
    expect(findingKey(left)).not.toBe(findingKey(before));
    const d = viewportDelta(vp("differs", [before]), vp("differs", [left]));
    expect(d).toMatchObject({ verdict: "identical", preExisting: 1, introduced: [] });
    // The same 1px on an element the base had right is the PR's.
    const other = moved("main>div[2]", "rect.width", -1, "size");
    expect(viewportDelta(vp("differs", [before]), vp("differs", [other]))).toMatchObject({
      ...{ verdict: "differs", introduced: [other] },
    });
  });

  it("a difference the PR made bigger is the PR's; one it made smaller is not", () => {
    const by = (px: number) => vp("differs", [moved("h1", "rect.offsetX", px)]);
    expect(viewportDelta(by(1), by(40)).verdict).toBe("differs");
    expect(viewportDelta(by(-1), by(40)).verdict).toBe("differs");
    expect(viewportDelta(by(40), by(1)).verdict).toBe("identical");
    // Under a pixel more is how the edge was drawn, not a move.
    expect(viewportDelta(by(3), by(3.4)).verdict).toBe("identical");
  });

  it("a component pushed out of its place is the PR's, though no finding shows it in the crop", () => {
    const at = (x: number, findings = [themeColor]) =>
      ({
        ...vp("differs", findings),
        placement: {
          ...{ prod: { x: 0, width: 100 }, cand: { x, width: 100 }, named: [] },
          judged: Math.abs(x) > 1 ? [`it starts ${x}px right`] : [],
        },
      }) as unknown as HeatmapViewportResult;
    expect(viewportDelta(at(0), at(24))).toMatchObject({ verdict: "differs", preExisting: 1 });
    expect(viewportDelta(at(24), at(24)).verdict).toBe("identical");
  });

  it("a finding only cand has is the PR's, next to a pre-existing one", () => {
    const d = viewportDelta(vp("differs", [themeColor]), vp("differs", [themeColor, fontFace]));
    expect(d.verdict).toBe("differs");
    expect(d.introduced).toEqual([fontFace]);
    expect(d.preExisting).toBe(1);
  });

  it("base clean and cand differs: everything is the PR's", () => {
    const d = viewportDelta(vp("identical"), vp("differs", [themeColor]));
    expect(d).toMatchObject({ verdict: "differs", introduced: [themeColor] });
  });

  it("an unreadable base is inconclusive, never a pass", () => {
    expect(viewportDelta(vp("inconclusive"), vp("differs", [themeColor])).verdict).toBe(
      "inconclusive",
    );
  });

  it("a pixel diff with no finding cannot be called pre-existing", () => {
    expect(viewportDelta(vp("differs", [themeColor]), vp("differs", [])).verdict).toBe(
      "inconclusive",
    );
  });

  it("an unreadable cand is inconclusive; a clean cand is identical", () => {
    expect(viewportDelta(vp("identical"), vp("inconclusive")).verdict).toBe("inconclusive");
    expect(viewportDelta(vp("differs", [themeColor]), vp("identical")).verdict).toBe("identical");
  });

  it("a node-less finding keeps its identity across a small drift", () => {
    const a = finding("x", "y", {
      nodes: [],
      hotspot: { x: 100, y: 200, width: 5, height: 5, pixelCount: 1 },
    });
    const b = finding("x", "y", {
      nodes: [],
      hotspot: { x: 104, y: 197, width: 5, height: 5, pixelCount: 1 },
    });
    expect(findingKey(a)).toBe(findingKey(b));
  });
});
