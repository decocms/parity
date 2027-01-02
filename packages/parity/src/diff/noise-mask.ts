import { readFileSync, writeFileSync } from "node:fs";
import { PNG } from "pngjs";
import { TOLERANCES } from "../checks/tolerances.ts";

/**
 * Exclude the pixels prod cannot hold still on, so the rest can be held to zero.
 *
 * The self-check already measures a page's own instability: capture prod twice
 * and diff the two. Stopping there — reporting `inconclusive` and going home —
 * is correct but useless on a real storefront. One animated tipbar and three
 * rotating shelves made a live home page differ from itself by 1.8M pixels,
 * which under a wall-shaped rule means that page is never measurable again, and
 * a gate that can never pass gets switched off.
 *
 * So the same measurement becomes a mask instead. Pixels that moved on their
 * own are struck out of the comparison; everything else is still held to zero.
 * The mask is DERIVED, not granted — which is what keeps this from being the
 * tolerance knob the gate deliberately does not have. Nobody chose those
 * pixels; prod nominated them by failing to reproduce them.
 *
 * Two floors keep it honest:
 *  - Coverage. Masking most of the frame and declaring the remainder identical
 *    is the empty-read failure in a new costume, so past a ceiling the verdict
 *    is `inconclusive` and the number is the reason.
 *  - Dilation. Anti-aliased edges of a moving element land a pixel or two
 *    outside the pixels that actually changed between two frames, and leaving
 *    that fringe in produces a permanent one-pixel failure nobody can fix.
 */

export interface NoiseMask {
  /** 1 = this pixel moved on its own in prod and is excluded. */
  data: Uint8Array;
  width: number;
  height: number;
  /** Pixels excluded, after dilation. */
  masked: number;
  /** Fraction of the frame excluded, 0–1. */
  coverage: number;
}

/**
 * Anti-aliasing puts the true edge of a moving element just outside the pixels
 * that differed between two captures of it. Two pixels is enough for the text
 * and border cases that produce this; more starts swallowing real defects
 * adjacent to a noisy region.
 */
const DEFAULT_DILATE = TOLERANCES.visual.maskDilatePx.value;

/**
 * Above this share of the frame, the remainder is not worth a verdict. Set at a
 * fifth: a page whose fifth is in motion has not been compared in any sense a
 * reader would accept, and saying `identical` about the other four fifths would
 * be a pass produced by not looking.
 */
export const MAX_MASK_COVERAGE = TOLERANCES.visual.maxMaskCoverage.value;

/**
 * Build the mask from two captures of the same page. `null` when the two are
 * not the same size — a page that changed dimensions between reads has a
 * problem the mask cannot express.
 */
export function buildNoiseMask(
  firstPng: string,
  secondPng: string,
  dilate = DEFAULT_DILATE,
): NoiseMask | null {
  const a = PNG.sync.read(readFileSync(firstPng));
  const b = PNG.sync.read(readFileSync(secondPng));
  if (a.width !== b.width || a.height !== b.height) return null;

  const { width, height } = a;
  const raw = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < a.data.length; i += 4, p++) {
    if (
      a.data[i] !== b.data[i] ||
      a.data[i + 1] !== b.data[i + 1] ||
      a.data[i + 2] !== b.data[i + 2] ||
      a.data[i + 3] !== b.data[i + 3]
    ) {
      raw[p] = 1;
    }
  }

  const data = dilate > 0 ? dilateMask(raw, width, height, dilate) : raw;
  let masked = 0;
  for (let p = 0; p < data.length; p++) if (data[p]) masked++;
  const total = width * height;
  return { data, width, height, masked, coverage: total > 0 ? masked / total : 0 };
}

/**
 * Grow the mask by `radius` using two separable passes. A square kernel done
 * directly is O(r²) per pixel; horizontal-then-vertical is O(r), which matters
 * because these frames run to tens of megapixels.
 */
function dilateMask(src: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  const pass = (input: Uint8Array, horizontal: boolean): Uint8Array => {
    const out = new Uint8Array(input.length);
    const outer = horizontal ? height : width;
    const inner = horizontal ? width : height;
    for (let o = 0; o < outer; o++) {
      for (let i = 0; i < inner; i++) {
        const idx = horizontal ? o * width + i : i * width + o;
        if (!input[idx]) continue;
        const from = Math.max(0, i - radius);
        const to = Math.min(inner - 1, i + radius);
        for (let k = from; k <= to; k++) {
          out[horizontal ? o * width + k : k * width + o] = 1;
        }
      }
    }
    return out;
  };
  return pass(pass(src, true), false);
}

/**
 * A fixed element's shadow and the small buttons on its edge are drawn outside its box, by an amount the recording
 * does not hold.
 */
const COVER_EDGE_PX = 12;

/** Adds rectangles to the mask, for what floated over the subject. Returns how many pixels they added. */
export function maskRects(
  mask: NoiseMask,
  rects: readonly { x: number; y: number; width: number; height: number }[],
): number {
  let added = 0;
  for (const r of rects) {
    const x1 = Math.min(mask.width, Math.ceil(r.x + r.width) + COVER_EDGE_PX);
    const y1 = Math.min(mask.height, Math.ceil(r.y + r.height) + COVER_EDGE_PX);
    for (let y = Math.max(0, Math.floor(r.y) - COVER_EDGE_PX); y < y1; y++)
      for (let x = Math.max(0, Math.floor(r.x) - COVER_EDGE_PX); x < x1; x++) {
        const p = y * mask.width + x;
        if (mask.data[p]) continue;
        mask.data[p] = 1;
        added++;
      }
  }
  return added;
}

/**
 * Neutralise the masked pixels in a copy of both images, so a plain pixelmatch
 * run over the copies ignores exactly those pixels.
 *
 * Done by rewriting rather than by teaching the differ about masks: pixelmatch
 * has no mask parameter, and every caller already knows how to diff two files.
 * The copies are written beside the originals, which also means the artefact a
 * human opens is the one the verdict was computed from.
 */
export function applyMask(pngPath: string, mask: NoiseMask, outPath: string): void {
  const png = PNG.sync.read(readFileSync(pngPath));
  if (png.width !== mask.width || png.height !== mask.height) {
    throw new Error(
      `applyMask: image is ${png.width}x${png.height} but the mask is ${mask.width}x${mask.height}`,
    );
  }
  for (let p = 0; p < mask.data.length; p++) {
    if (!mask.data[p]) continue;
    const i = p * 4;
    png.data[i] = 0;
    png.data[i + 1] = 0;
    png.data[i + 2] = 0;
    png.data[i + 3] = 255;
  }
  writeFileSync(outPath, PNG.sync.write(png));
}

/**
 * Width and height straight out of the IHDR chunk — no decode.
 *
 * Used to compare two images' sizes before doing anything expensive with
 * them. Returns null for anything that is not a readable PNG header, which
 * the caller reports rather than guesses around.
 */
export function readPngSize(pngPath: string): { width: number; height: number } | null {
  try {
    const head = readFileSync(pngPath).subarray(0, 24);
    if (head.length < 24) return null;
    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
  } catch {
    return null;
  }
}
