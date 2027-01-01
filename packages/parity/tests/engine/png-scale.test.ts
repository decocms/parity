import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { afterAll, describe, expect, it } from "vitest";
import { pngHead, scaledJpegs } from "../../src/engine/png-scale.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const t = makeTmpDir("png-scale-");
afterAll(() => t.cleanup());

/** A page `w` x `h`: red above the middle, blue below; its left half darker. Every filter type is used (`filterType: -1`). */
function page(name: string, w: number, h: number, colorType: 0 | 2 | 6 = 2, noise = 0): string {
  const p = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const dark = x < w / 2 ? 0.5 : 1 - Math.random() * noise;
      p.data[i] = y < h / 2 ? 220 * dark : 10;
      p.data[i + 1] = 20;
      p.data[i + 2] = y < h / 2 ? 10 : 220 * dark;
      p.data[i + 3] = 255;
    }
  const file = join(t.path, name);
  writeFileSync(file, PNG.sync.write(p, { colorType, filterType: -1 }));
  return file;
}
const px = (d: { width: number; data: Uint8Array }, x: number, y: number) =>
  Array.from(d.data.subarray((y * d.width + x) * 4, (y * d.width + x) * 4 + 3));
const near = (got: number[], want: number[]) =>
  got.every((v, i) => Math.abs(v - (want[i] as number)) <= 12);

describe("scaledJpegs", () => {
  it("makes a long page small, in bands, and keeps where its colours are", async () => {
    const file = page("long.png", 800, 4000);
    const bands = (
      await scaledJpegs(file, { width: 200, maxRows: 10_000, band: 300, quality: 90 })
    ).map((b) => jpeg.decode(b));
    // 800 wide to 200: a quarter, so 1000 rows, in bands of 300.
    expect(bands.map((b) => [b.width, b.height])).toEqual([
      [200, 300],
      [200, 300],
      [200, 300],
      [200, 100],
    ]);
    expect(near(px(bands[0]!, 20, 10), [110, 20, 10])).toBe(true);
    expect(near(px(bands[0]!, 180, 10), [220, 20, 10])).toBe(true);
    // Row 600 of 1000 is below the middle: blue.
    expect(near(px(bands[2]!, 180, 0), [10, 20, 220])).toBe(true);
  });

  it("stops reading at the rows a thumbnail needs, with RGBA and grey pictures alike", async () => {
    for (const colorType of [6, 0] as const) {
      // Noisy, so it is as large as a real page's picture and read in many chunks.
      const whole = page(`thumb-${colorType}.png`, 600, 4000, colorType, 0.5);
      // The bytes after the first 40% are gone: a thumbnail of the top tenth never reads them.
      const bytes = readFileSync(whole);
      const cut = join(t.path, `thumb-${colorType}-cut.png`);
      writeFileSync(cut, bytes.subarray(0, Math.floor(bytes.length * 0.4)));
      expect(bytes.length).toBeGreaterThan(500_000);
      const [one, ...rest] = await scaledJpegs(cut, {
        width: 100,
        maxRows: 60,
        band: 60,
        quality: 80,
      });
      expect(rest).toHaveLength(0);
      expect(jpeg.decode(one as Buffer)).toMatchObject({ width: 100, height: 60 });
      // The whole page from the same file: it is cut, and that is said.
      await expect(
        scaledJpegs(cut, { width: 100, maxRows: 10_000, band: 60, quality: 80 }),
      ).rejects.toThrow();
    }
  });

  it("never makes a picture wider than it is", async () => {
    const file = page("narrow.png", 120, 90);
    const [b] = await scaledJpegs(file, { width: 720, maxRows: 1000, band: 1000, quality: 80 });
    expect(jpeg.decode(b as Buffer)).toMatchObject({ width: 120, height: 90 });
  });

  it("refuses a picture cut short (one still being written), and one that is not a PNG", async () => {
    const whole = page("whole.png", 400, 3000);
    const cut = join(t.path, "cut.png");
    writeFileSync(cut, readFileSync(whole).subarray(0, 4_000));
    await expect(
      scaledJpegs(cut, { width: 100, maxRows: 10_000, band: 500, quality: 80 }),
    ).rejects.toThrow();
    const text = join(t.path, "text.png");
    writeFileSync(text, "not a picture");
    expect(await pngHead(text)).toBeNull();
    await expect(
      scaledJpegs(text, { width: 100, maxRows: 100, band: 100, quality: 80 }),
    ).rejects.toThrow();
  });
});
