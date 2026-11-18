// Image pipeline step (what an image CDN would do): deliver every image fill already cropped,
// scaled and positioned on the element's exact device-pixel grid, so the browser draws it 1:1
// and never resamples. Filters match Figma: exact-area box average when shrinking, nearest
// neighbour when enlarging — in ONE pass with the fractional position kept. Two passes
// (resize, then shift) blur; that was the bug that made 3 of 5 photos fail an exact compare.
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { fromFig, invert, mul } from "../fig/render-svg.ts";
import { type Scene, type VNode, expand, findNode } from "../fig/scene.ts";

export type Rgba = { data: Uint8Array; width: number; height: number };
/** Where the image is drawn inside its element, in CSS px. */
export type Rect = { x: number; y: number; w: number; h: number };

export function decodeImage(bytes: Uint8Array): Rgba {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) {
    const p = PNG.sync.read(Buffer.from(bytes));
    return { data: new Uint8Array(p.data), width: p.width, height: p.height };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    const j = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true });
    return { data: j.data, width: j.width, height: j.height };
  }
  throw new Error("unsupported image format (only PNG and JPEG fills are baked)");
}

export const encodePng = (img: Rgba): Uint8Array => {
  const p = new PNG({ width: img.width, height: img.height });
  p.data = Buffer.from(img.data);
  return new Uint8Array(PNG.sync.write(p));
};

/**
 * Resample `src` so that its box `draw` (CSS px, relative to the element) lands on a
 * `ew`x`eh` CSS px element rendered at `scale`. Pixels outside the image are transparent;
 * `bg` composites over a solid colour afterwards.
 */
export function bakeImage(
  src: Rgba,
  ew: number,
  eh: number,
  draw: Rect,
  scale = 2,
  bg?: [number, number, number],
): { image: Rgba; filter: "box" | "nearest" } {
  const EW = Math.round(ew * scale);
  const EH = Math.round(eh * scale);
  const kx = src.width / (draw.w * scale);
  const ky = src.height / (draw.h * scale);
  // Source-space coordinate of output pixel edge ox: (ox - drawX*scale) * kx.
  const sx = (ox: number) => (ox - draw.x * scale) * kx;
  const sy = (oy: number) => (oy - draw.y * scale) * ky;
  const nearest = draw.w * scale > src.width;
  const out = new Uint8Array(EW * EH * 4);
  const px = (x: number, y: number, ch: number) => src.data[(y * src.width + x) * 4 + ch]!;

  for (let oy = 0; oy < EH; oy++)
    for (let ox = 0; ox < EW; ox++) {
      const o = (oy * EW + ox) * 4;
      if (nearest) {
        // PIL's NEAREST: the source pixel under the output pixel's centre.
        const x = Math.floor(sx(ox + 0.5));
        const y = Math.floor(sy(oy + 0.5));
        if (x < 0 || y < 0 || x >= src.width || y >= src.height) continue;
        for (let c = 0; c < 4; c++) out[o + c] = px(x, y, c);
        continue;
      }
      // Exact area: every source pixel weighted by how much of it falls in this output pixel.
      const [x0, x1, y0, y1] = [sx(ox), sx(ox + 1), sy(oy), sy(oy + 1)];
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let y = Math.max(0, Math.floor(y0)); y < Math.min(src.height, Math.ceil(y1)); y++) {
        const wy = Math.min(y + 1, y1) - Math.max(y, y0);
        for (let x = Math.max(0, Math.floor(x0)); x < Math.min(src.width, Math.ceil(x1)); x++) {
          const w = wy * (Math.min(x + 1, x1) - Math.max(x, x0));
          const al = px(x, y, 3) * w; // premultiplied: transparent pixels must not tint the edge
          r += px(x, y, 0) * al;
          g += px(x, y, 1) * al;
          b += px(x, y, 2) * al;
          a += al;
        }
      }
      if (a <= 0) continue;
      out[o] = Math.round(r / a);
      out[o + 1] = Math.round(g / a);
      out[o + 2] = Math.round(b / a);
      out[o + 3] = Math.round(a / ((x1 - x0) * (y1 - y0)));
    }
  if (bg)
    for (let i = 0; i < out.length; i += 4) {
      const al = out[i + 3]! / 255;
      for (let c = 0; c < 3; c++) out[i + c] = Math.round(out[i + c]! * al + bg[c]! * (1 - al));
      out[i + 3] = 255;
    }
  return { image: { data: out, width: EW, height: EH }, filter: nearest ? "nearest" : "box" };
}

/** Draw rect of an image fill; undefined when the transform is not axis-aligned or tiled. */
export function drawRect(
  paint: any,
  ew: number,
  eh: number,
  iw: number,
  ih: number,
): Rect | undefined {
  if (paint.imageScaleMode === "TILE") return undefined;
  if (paint.imageScaleMode === "STRETCH") {
    // paint.transform maps the node's unit square onto the image's; invert it for the draw box.
    const [a, b, c, d, e, f] = mul([ew, 0, 0, eh, 0, 0], invert(fromFig(paint.transform)));
    return Math.abs(b) > 1e-6 || Math.abs(c) > 1e-6 ? undefined : { x: e, y: f, w: a, h: d };
  }
  const s =
    paint.imageScaleMode === "FIT" ? Math.min(ew / iw, eh / ih) : Math.max(ew / iw, eh / ih);
  return { x: (ew - iw * s) / 2, y: (eh - ih * s) / 2, w: iw * s, h: ih * s };
}

export type ImageUse = { name: string; hash: string; ew: number; eh: number; paint: any };

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "image";

/** Every visible image fill under a node (instances expanded), one per distinct hash+box. */
export function collectImages(scene: Scene, id: string): ImageUse[] {
  const root = findNode(scene, id);
  if (!root) throw new Error(`node ${id} not found`);
  const uses: ImageUse[] = [];
  const seen = new Set<string>();
  const visit = (n: VNode) => {
    if (n.visible === false) return;
    for (const p of n.fillPaints ?? []) {
      const hash =
        p.type === "IMAGE" &&
        p.visible !== false &&
        p.image?.hash &&
        Buffer.from(p.image.hash).toString("hex");
      if (!hash) continue;
      const [ew, eh] = [n.size?.x ?? 0, n.size?.y ?? 0];
      const key = `${hash}:${ew}x${eh}:${p.imageScaleMode}:${JSON.stringify(p.transform ?? "")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      uses.push({ name: `${slug(n.name ?? "image")}-${hash.slice(0, 8)}`, hash, ew, eh, paint: p });
    }
    for (const k of n.kids) visit(k);
  };
  visit(expand(scene, root));
  return uses;
}
