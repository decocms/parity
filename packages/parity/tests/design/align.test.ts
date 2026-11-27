import { describe, expect, it } from "vitest";
import { align } from "../../src/design/align.ts";
import { approve } from "../../src/design/approve.ts";
import { solidPng } from "./fixture.ts";

const W = 320;
const H = 640;
type Px = [number, number, number, number];
const RED: Px = [240, 60, 50, 255];
const BLACK: Px = [0, 0, 0, 255];
const WHITE: Px = [255, 255, 255, 255];
// A page: a red background with three different "sections" of black marks, so no band looks like another.
const page = (x: number, y: number): Px => {
  if (y >= 40 && y < 120 && x >= 20 && x < 200 && (x + y) % 9 < 4) return BLACK; // hatch
  if (y >= 260 && y < 330 && x >= 40 && x < 300 && x % 23 < 11) return BLACK; // bars
  if (y >= 480 && y < 560 && x >= 100 && x < 180 && (y * 3 + x) % 17 < 6) return WHITE;
  return RED;
};
const design = solidPng(W, H, page);
/** The same page with `n` extra rows inserted at `from`: everything under it sits n lower. */
const pushed = (n: number, from: number, mark?: (x: number, y: number) => Px | null) =>
  solidPng(W, H + n, (x, y) => mark?.(x, y) ?? (y < from ? page(x, y) : y < from + n ? RED : page(x, y - n)));

describe("align", () => {
  it("a page pushed down is one offset, and nothing is wrong once it is compensated", () => {
    const cand = pushed(14, 0);
    // The strict judge cannot even compare (taller page); the offset is the whole story.
    expect(approve(design, cand).verdict).toBe("inconclusive");
    const a = align(design, cand)!;
    expect(a.offsets.filter((o) => o.dy !== 0).map((o) => o.dy)).toEqual([14]);
    expect(a.rows).toBe(H);
    expect(a.result).toMatchObject({ verdict: "identical", real: 0 });
    expect(a.result.compared).toBe(W * H); // floor: the pass has the whole page behind it
  });

  it("an offset that starts mid-page leaves the part above it at zero", () => {
    const a = align(design, pushed(10, 200))!;
    expect(a.offsets[0]).toMatchObject({ fromY: 0, dy: 0 });
    expect(a.offsets.at(-1)).toMatchObject({ dy: 10 });
    expect(a.result.verdict).toBe("identical");
  });

  it("FALSE POSITIVE: a wrong section with nothing displaced is not explained away as an offset", () => {
    // Same geometry, the bars section drawn white instead of black.
    const cand = solidPng(W, H, (x, y) => (y >= 260 && y < 330 && x >= 40 && x < 300 && x % 23 < 11 ? WHITE : page(x, y)));
    const bars: [number, number, number, number] = [40, 260, 300, 330];
    const hatch: [number, number, number, number] = [20, 40, 200, 120];
    const a = align(design, cand, [bars, hatch])!;
    expect(a.offsets.every((o) => o.dy === 0)).toBe(true);
    expect(a.result.verdict).toBe("differs");
    // …and the error is pinned on the layer that holds it, not on its neighbour.
    expect(a.result.regionReal![0]).toBeGreaterThan(1000);
    expect(a.result.regionReal![1]).toBe(0);
  });

  it("FALSE POSITIVE: a flat page has nothing to align on and never invents an offset", () => {
    const flat = solidPng(W, H, () => RED);
    const a = align(flat, solidPng(W, H + 30, () => RED))!;
    expect(a.offsets).toEqual([{ fromY: 0, toY: H, dy: 0 }]);
  });

  it("a candidate shorter than the design is judged on the rows it has, and says how many", () => {
    const short = solidPng(W, 400, page);
    const a = align(design, short)!;
    expect(a.rows).toBe(400);
    expect(a.result.compared).toBe(W * 400);
  });

  it("a different width is a different layout, not an offset", () => {
    expect(align(design, solidPng(W - 40, H, () => RED))).toBeNull();
  });
});
