import { PNG } from "pngjs";

/** Pixel size straight from the PNG IHDR. */
export function pngSize(png: Uint8Array): { width: number; height: number } {
  const v = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: v.getUint32(16), height: v.getUint32(20) };
}

/**
 * The PNG composited over a solid colour (alpha removed). A design node with no fill of its own is
 * transparent where the page shows through; the candidate's screenshot shows the page there. Judged
 * as-is, a transparent card on a beige page differs on every background pixel.
 */
export function flattenPng(png: Uint8Array, rgb: readonly [number, number, number]): Uint8Array {
  const img = PNG.sync.read(Buffer.from(png));
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const a = (d[i + 3] as number) / 255;
    for (let c = 0; c < 3; c++) d[i + c] = Math.round((d[i + c] as number) * a + (rgb[c] as number) * (1 - a));
    d[i + 3] = 255;
  }
  return new Uint8Array(PNG.sync.write(img));
}
