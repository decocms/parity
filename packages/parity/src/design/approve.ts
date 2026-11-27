// The approval judge: is a candidate render the SAME picture as the design, yes / no /
// cannot tell. Edge-tolerant on purpose: two rasterizers (Figma's, Chrome's) draw the same
// outline with different antialiasing, so a byte-exact compare (`parity heatmap`) fails
// forever on text and curves. What must never pass is a real error — a moved element, a
// wrong colour, a missing glyph — and what must never fail is a pure antialiasing shift.
//
// How a differing pixel is classified (device px, 0-255 per channel):
//  - flat area (no contrast around it in either image): any difference > FLAT is real.
//  - edge pixel: its colour lies between the colours found within R px around the same spot in
//    the OTHER image (per channel, ±MATCH) — a blend the same outline shifted by a fraction of a
//    pixel would produce. A wrong colour or a moved glyph fails this. Thin strokes (1px stems,
//    0.7px rules) get ±THIN, but only where both neighbourhoods are high-contrast.
//  - anything else that differs by more than DIFF is real.
// R=1 device px is half a CSS px at 2x: a 1 CSS px shift (2 device px) is therefore real.
import { PNG } from "pngjs";

export type Box = [left: number, top: number, right: number, bottom: number];

export type ApproveOptions = {
  /** Text boxes in device px: only used to split the counts into text / non-text. */
  texts?: Box[];
  /** Max |Δw| and |Δh| (device px) still compared, over the overlap. Default 2. */
  sizeTolerance?: number;
  /** Boxes in device px (design layers): real error px are counted per box, in `regionReal`. */
  regions?: Box[];
};

export type ApproveResult = {
  /** identical: no real error · differs: at least one · inconclusive: nothing was compared. */
  verdict: "identical" | "differs" | "inconclusive";
  reason?: string;
  /** Pixels compared (overlap area). Zero is always inconclusive, never a pass. */
  compared: number;
  width: number;
  height: number;
  /** Differing pixels over the tolerance, edge + real. */
  diff: number;
  /** Differing pixels accepted as antialiasing edges. */
  edge: number;
  /** Differing pixels that are real errors. */
  real: number;
  edgeText: number;
  realText: number;
  /** real / compared, in percent. */
  pct: number;
  /** Real error px inside each of `opts.regions`, same order. A pixel under two boxes counts in both. */
  regionReal?: number[];
  /** PNG: design | candidate | heatmap (red = real, yellow = accepted edge). */
  heatmap?: Uint8Array;
};

const DIFF = 24;
const FLAT = 6;
const MATCH = 24;
const THIN = 64;
const R = 1;
const PAD = 2;

type Img = { w: number; h: number; rgb: Uint8Array };

/** PNG → RGB over white (a transparent render background is white on a page). */
export function readPng(bytes: Uint8Array): Img & { png: PNG } {
  const png = PNG.sync.read(Buffer.from(bytes));
  const rgb = new Uint8Array(png.width * png.height * 3);
  for (let i = 0, j = 0; i < png.data.length; i += 4, j += 3) {
    const a = png.data[i + 3]! / 255;
    for (let c = 0; c < 3; c++) rgb[j + c] = Math.round(png.data[i + c]! * a + 255 * (1 - a));
  }
  return { w: png.width, h: png.height, rgb, png };
}

export function approve(
  designPng: Uint8Array,
  candPng: Uint8Array,
  opts: ApproveOptions = {},
): ApproveResult {
  const A = readPng(designPng);
  const B = readPng(candPng);
  const tol = opts.sizeTolerance ?? 2;
  const empty = (reason: string): ApproveResult => ({
    verdict: "inconclusive",
    reason,
    compared: 0,
    width: 0,
    height: 0,
    diff: 0,
    edge: 0,
    real: 0,
    edgeText: 0,
    realText: 0,
    pct: 0,
  });
  if (!A.w || !A.h || !B.w || !B.h) return empty("an image is empty");
  if (Math.abs(A.w - B.w) > tol || Math.abs(A.h - B.h) > tol)
    return empty(
      `size mismatch: design ${A.w}x${A.h} vs candidate ${B.w}x${B.h} (tolerance ${tol}px)`,
    );

  const W = Math.min(A.w, B.w);
  const H = Math.min(A.h, B.h);
  const at = (img: Img, x: number, y: number, k: number) => img.rgb[(y * img.w + x) * 3 + k]!;
  const dist = (x: number, y: number) =>
    Math.max(
      Math.abs(at(A, x, y, 0) - at(B, x, y, 0)),
      Math.abs(at(A, x, y, 1) - at(B, x, y, 1)),
      Math.abs(at(A, x, y, 2) - at(B, x, y, 2)),
    );
  // Per-channel min/max over the (2R+1)² neighbourhood, and its contrast.
  const range = (img: Img, x: number, y: number) => {
    const lo = [255, 255, 255];
    const hi = [0, 0, 0];
    for (let dy = -R; dy <= R; dy++)
      for (let dx = -R; dx <= R; dx++) {
        const xx = x + dx;
        const yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        for (let k = 0; k < 3; k++) {
          const v = at(img, xx, yy, k);
          if (v < lo[k]!) lo[k] = v;
          if (v > hi[k]!) hi[k] = v;
        }
      }
    return { lo, hi, contrast: Math.max(hi[0]! - lo[0]!, hi[1]! - lo[1]!, hi[2]! - lo[2]!) };
  };
  const within = (img: Img, x: number, y: number, r: ReturnType<typeof range>, tol_: number) =>
    [0, 1, 2].every(
      (k) => at(img, x, y, k) >= r.lo[k]! - tol_ && at(img, x, y, k) <= r.hi[k]! + tol_,
    );
  const isEdge = (
    x: number,
    y: number,
    ra: ReturnType<typeof range>,
    rb: ReturnType<typeof range>,
  ) =>
    (within(A, x, y, rb, MATCH) && within(B, x, y, ra, MATCH)) ||
    (ra.contrast >= 96 &&
      rb.contrast >= 96 &&
      within(A, x, y, rb, THIN) &&
      within(B, x, y, ra, THIN));

  const text = new Uint8Array(W * H);
  for (const [l, t, r, b] of opts.texts ?? [])
    for (let y = Math.max(0, Math.floor(t - PAD)); y < Math.min(H, Math.ceil(b + PAD)); y++)
      for (let x = Math.max(0, Math.floor(l - PAD)); x < Math.min(W, Math.ceil(r + PAD)); x++)
        text[y * W + x] = 1;

  // Real error px per row prefix, so a box sum is two lookups per row instead of a second pass.
  const regions = opts.regions;
  const rowReal = regions?.length ? new Uint32Array((W + 1) * H) : null;

  const heat = new PNG({ width: W, height: H });
  let diff = 0;
  let edge = 0;
  let edgeText = 0;
  let real = 0;
  let realText = 0;
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const g = 255 - (255 - (at(A, x, y, 0) + at(A, x, y, 1) + at(A, x, y, 2)) / 3) * 0.15; // faded design as backdrop
      let c = [g, g, g];
      // Both thresholds are >= FLAT, so a pixel within FLAT is never a difference: skip the
      // neighbourhood scan for the (vast) identical majority.
      if (dist(x, y) > FLAT) {
        const ra = range(A, x, y);
        const rb = range(B, x, y);
        const flat = ra.contrast < 16 && rb.contrast < 16;
        if (dist(x, y) > (flat ? FLAT : DIFF)) {
          diff++;
          if (!flat && isEdge(x, y, ra, rb)) {
            edge++;
            if (text[y * W + x]) edgeText++;
            c = [255, 200, 0];
          } else {
            real++;
            if (text[y * W + x]) realText++;
            c = [230, 30, 30];
          }
        }
      }
      if (rowReal) rowReal[y * (W + 1) + x + 1] = rowReal[y * (W + 1) + x]! + (c[0] === 230 && c[1] === 30 ? 1 : 0);
      heat.data.set([c[0]!, c[1]!, c[2]!, 255], i);
    }
  const regionReal = rowReal
    ? (regions as Box[]).map(([l, t, r, b]) => {
        const [x0, x1] = [Math.max(0, Math.floor(l)), Math.min(W, Math.ceil(r))];
        let n = 0;
        if (x1 > x0)
          for (let y = Math.max(0, Math.floor(t)); y < Math.min(H, Math.ceil(b)); y++)
            n += rowReal[y * (W + 1) + x1]! - rowReal[y * (W + 1) + x0]!;
        return n;
      })
    : undefined;

  const gap = 16;
  const out = new PNG({ width: W * 3 + gap * 2, height: H });
  out.data.fill(255);
  PNG.bitblt(A.png, out, 0, 0, W, H, 0, 0);
  PNG.bitblt(B.png, out, 0, 0, W, H, W + gap, 0);
  PNG.bitblt(heat, out, 0, 0, W, H, 2 * (W + gap), 0);
  const compared = W * H;
  return {
    verdict: real === 0 ? "identical" : "differs",
    compared,
    width: W,
    height: H,
    diff,
    edge,
    real,
    edgeText,
    realText,
    pct: (100 * real) / compared,
    ...(regionReal ? { regionReal } : {}),
    heatmap: new Uint8Array(PNG.sync.write(out)),
  };
}
