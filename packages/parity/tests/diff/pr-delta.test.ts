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
