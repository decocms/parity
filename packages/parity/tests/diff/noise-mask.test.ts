import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_MASK_COVERAGE, applyMask, buildNoiseMask } from "../../src/diff/noise-mask.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

function png(
  path: string,
  w: number,
  h: number,
  fill: [number, number, number],
  patch?: { x: number; y: number; w: number; h: number },
): void {
  const p = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (w * y + x) << 2;
      const inside =
        patch !== undefined &&
        x >= patch.x &&
        x < patch.x + patch.w &&
        y >= patch.y &&
        y < patch.y + patch.h;
      p.data[i] = inside ? 255 - fill[0] : fill[0];
      p.data[i + 1] = inside ? 255 - fill[1] : fill[1];
      p.data[i + 2] = inside ? 255 - fill[2] : fill[2];
      p.data[i + 3] = 255;
    }
  }
  writeFileSync(path, PNG.sync.write(p));
}

describe("buildNoiseMask", () => {
  let dir: { path: string; cleanup: () => void };
  let a: string;
  let b: string;
  beforeEach(() => {
    dir = makeTmpDir();
    a = join(dir.path, "a.png");
    b = join(dir.path, "b.png");
  });
  afterEach(() => dir.cleanup());

  it("masks nothing when the page reproduces itself", () => {
    png(a, 40, 40, [10, 10, 10]);
    png(b, 40, 40, [10, 10, 10]);
    const m = buildNoiseMask(a, b);
    expect(m?.masked).toBe(0);
    expect(m?.coverage).toBe(0);
  });

  it("masks the region that moved, and dilates past its anti-aliased edge", () => {
    // 10x10 moved; with a 2px dilation the mask is 14x14. Without the dilation
    // the fringe of a moving element stays in the comparison and produces a
    // one-pixel failure nobody can fix.
    png(a, 40, 40, [10, 10, 10]);
    png(b, 40, 40, [10, 10, 10], { x: 10, y: 10, w: 10, h: 10 });
    const m = buildNoiseMask(a, b);
    expect(m?.masked).toBe(14 * 14);
  });

  it("reports coverage as a fraction of the frame", () => {
    png(a, 100, 100, [10, 10, 10]);
    png(b, 100, 100, [10, 10, 10], { x: 0, y: 0, w: 50, h: 50 });
    const m = buildNoiseMask(a, b, 0);
    expect(m?.coverage).toBeCloseTo(0.25, 5);
  });

  it("returns null when the two captures are not the same size", () => {
    // A page that changed dimensions between reads has a problem the mask
    // cannot express, and pretending otherwise would mask the wrong pixels.
    png(a, 40, 60, [10, 10, 10]);
    png(b, 40, 40, [10, 10, 10]);
    expect(buildNoiseMask(a, b)).toBeNull();
  });

  it("the coverage ceiling is a real fraction, not 0 or 1", () => {
    // The floor on the constant itself: a ceiling of 0 masks nothing and a
    // ceiling of 1 accepts a frame that was entirely excluded.
    expect(MAX_MASK_COVERAGE).toBeGreaterThan(0);
    expect(MAX_MASK_COVERAGE).toBeLessThan(1);
  });
});

describe("applyMask", () => {
  let dir: { path: string; cleanup: () => void };
  beforeEach(() => (dir = makeTmpDir()));
  afterEach(() => dir.cleanup());

  it("flattens the masked pixels and leaves the rest untouched", () => {
    const a = join(dir.path, "a.png");
    const b = join(dir.path, "b.png");
    const target = join(dir.path, "t.png");
    const out = join(dir.path, "o.png");
    png(a, 40, 40, [10, 10, 10]);
    png(b, 40, 40, [10, 10, 10], { x: 10, y: 10, w: 4, h: 4 });
    png(target, 40, 40, [99, 99, 99]);
    const mask = buildNoiseMask(a, b);
    applyMask(target, mask as NonNullable<typeof mask>, out);

    const result = PNG.sync.read(readFileSync(out));
    const at = (x: number, y: number) => {
      const i = (40 * y + x) << 2;
      return [result.data[i], result.data[i + 1], result.data[i + 2]];
    };
    expect(at(12, 12)).toEqual([0, 0, 0]); // inside the mask
    expect(at(0, 0)).toEqual([99, 99, 99]); // outside it
  });

  it("refuses an image the mask does not fit", () => {
    const a = join(dir.path, "a.png");
    const b = join(dir.path, "b.png");
    const target = join(dir.path, "t.png");
    png(a, 40, 40, [10, 10, 10]);
    png(b, 40, 40, [10, 10, 10]);
    png(target, 80, 80, [10, 10, 10]);
    const mask = buildNoiseMask(a, b);
    expect(() =>
      applyMask(target, mask as NonNullable<typeof mask>, join(dir.path, "o.png")),
    ).toThrow(/mask is 40x40/);
  });
});
