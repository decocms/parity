import { PNG } from "pngjs";
import { describe, expect, it } from "vitest";
import { approve } from "../../src/design/approve.ts";
import { shiftCheck } from "../../src/design/shift.ts";

type Shape = { x0: number; y0: number; x1: number; y1: number; rgb: [number, number, number] };

/**
 * Rasterise axis-aligned shapes on white with exact fractional coverage, the way an
 * antialiasing renderer would: `dx`/`dy` move every shape by a sub-pixel amount, which is
 * exactly what two engines disagreeing about the same outline looks like.
 */
function draw(
  w: number,
  h: number,
  shapes: Shape[],
  dx = 0,
  dy = 0,
  transparentBg = false,
): Uint8Array {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const px: number[] = transparentBg ? [0, 0, 0, 0] : [255, 255, 255, 255];
      for (const s of shapes) {
        const cx = Math.max(0, Math.min(x + 1, s.x1 + dx) - Math.max(x, s.x0 + dx));
        const cy = Math.max(0, Math.min(y + 1, s.y1 + dy) - Math.max(y, s.y0 + dy));
        const a = cx * cy;
        if (!a) continue;
        if (transparentBg && px[3] === 0) px.splice(0, 4, ...s.rgb, Math.round(255 * a));
        else for (let k = 0; k < 3; k++) px[k] = Math.round(s.rgb[k]! * a + px[k]! * (1 - a));
      }
      png.data.set(px, (y * w + x) * 4);
    }
  return new Uint8Array(PNG.sync.write(png));
}

const W = 200;
const H = 120;
// A "text line" block, a flat-colour panel and a 2px stem — the three things a real frame has.
const textBlock: Shape = { x0: 40, y0: 30, x1: 120, y1: 60, rgb: [20, 30, 90] };
const panel: Shape = { x0: 130, y0: 20, x1: 190, y1: 100, rgb: [200, 200, 200] };
const stem: Shape = { x0: 20, y0: 20, x1: 22, y1: 100, rgb: [0, 0, 0] };
const design = [textBlock, panel, stem];

describe("approve", () => {
  it("identical pictures are identical, with nothing accepted as an edge either", () => {
    const r = approve(draw(W, H, design), draw(W, H, design));
    expect(r).toMatchObject({ verdict: "identical", real: 0, edge: 0, diff: 0, compared: W * H });
    expect(r.heatmap).toBeDefined();
  });

  it("FALSE-POSITIVE FIXTURE: a pure antialiasing shift (half a pixel) is still identical", () => {
    const r = approve(draw(W, H, design), draw(W, H, design, 0.5, 0.5));
    // the outlines really differ pixel-wise…
    expect(r.diff).toBeGreaterThan(100);
    // …and every one of those pixels is classified as an antialiased edge, none as an error
    expect(r.edge).toBe(r.diff);
    expect(r.real).toBe(0);
    expect(r.verdict).toBe("identical");
  });

  it("a transparent render background compares as white", () => {
    const r = approve(draw(W, H, design, 0, 0, true), draw(W, H, design));
    expect(r.verdict).toBe("identical");
    expect(r.real).toBe(0);
  });

  it("INJECTED ERROR: a 1 CSS px (2 device px) element shift differs", () => {
    const moved = [{ ...textBlock, x0: textBlock.x0 + 2, x1: textBlock.x1 + 2 }, panel, stem];
    const r = approve(draw(W, H, design), draw(W, H, moved));
    expect(r.verdict).toBe("differs");
    expect(r.real).toBeGreaterThan(0);
    // the error sits on the two vertical edges of the block (30 rows x 2 px x 2 edges; the
    // corner rows sit next to white and are read as edges)
    expect(r.real).toBeGreaterThan(100);
    expect(r.real).toBeLessThanOrEqual(2 * 2 * 30);
  });

  it("INJECTED ERROR: a flat colour change differs, even a subtle one", () => {
    const r = approve(
      draw(W, H, design),
      draw(W, H, [textBlock, { ...panel, rgb: [188, 188, 188] }, stem]),
    );
    expect(r.verdict).toBe("differs");
    expect(r.real).toBeGreaterThanOrEqual(58 * 78); // the whole panel interior
  });

  it("INJECTED ERROR: a missing glyph region differs, and is counted inside the text box", () => {
    const r = approve(draw(W, H, design), draw(W, H, [panel, stem]), {
      texts: [[40, 30, 120, 60]],
    });
    expect(r.verdict).toBe("differs");
    expect(r.realText).toBeGreaterThan(0);
    expect(r.realText).toBe(r.real);
  });

  it("nothing compared is inconclusive, never a pass", () => {
    const r = approve(draw(W, H, design), draw(W, H + 20, design));
    expect(r).toMatchObject({ verdict: "inconclusive", compared: 0, real: 0, diff: 0 });
    expect(r.reason).toMatch(/size mismatch/);
    expect(r.heatmap).toBeUndefined();
  });

  it("a size off by a rounding pixel is still compared over the overlap", () => {
    const r = approve(draw(W, H, design), draw(W + 1, H + 1, design));
    expect(r.verdict).toBe("identical");
    expect(r.compared).toBe(W * H);
    expect(r.compared).toBeGreaterThan(0);
  });

  it("the heatmap is design | candidate | diff side by side", () => {
    const r = approve(draw(W, H, design), draw(W, H, [panel, stem]));
    const out = PNG.sync.read(Buffer.from(r.heatmap!));
    expect([out.width, out.height]).toEqual([W * 3 + 32, H]);
    const hot = (2 * (W + 16) + 80) * 4 + 45 * out.width * 4; // inside the missing block, heat panel
    expect([...out.data.subarray(hot, hot + 3)]).toEqual([230, 30, 30]);
  });
});

describe("shiftCheck", () => {
  // Stripes: displacement is measurable (a flat block shifted by 2 px barely changes inside).
  const stripes: Shape[] = Array.from({ length: 12 }, (_, i) => ({
    x0: 40 + i * 6,
    y0: 40,
    x1: 43 + i * 6,
    y1: 70,
    rgb: [0, 0, 0] as [number, number, number],
  }));
  const item = {
    kind: "text" as const,
    label: "headline",
    box: [36, 36, 116, 74] as [number, number, number, number],
  };

  it("flags an element displaced by 2 device px and says which way", () => {
    const flags = shiftCheck(draw(W, H, stripes), draw(W, H, stripes, 2, 0), [item]);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ kind: "text", label: "headline", dx: 2, dy: 0 });
    expect(flags[0]!.explains).toBeGreaterThan(30);
  });

  it("does not flag an element in place, nor antialiasing noise", () => {
    expect(shiftCheck(draw(W, H, stripes), draw(W, H, stripes), [item])).toEqual([]);
    expect(shiftCheck(draw(W, H, stripes), draw(W, H, stripes, 0.5, 0), [item])).toEqual([]);
  });

  it("does not flag an element that is simply wrong (a shift cannot fix it)", () => {
    expect(shiftCheck(draw(W, H, stripes), draw(W, H, []), [item])).toEqual([]);
  });
});
