// Why did `approve` say differs? A page built from a design is a stack of sections, and one
// section a few px taller pushes everything under it down: the strict compare then paints the
// whole rest of the page red, and a 26% error says "the page is wrong" when one height is. This
// finds, band by band, the vertical offset at which the candidate matches the design, re-rows the
// candidate by it, and judges again. The offsets are the finding ("from y=0 the content sits 21px
// lower"); what is still red after compensating is what is actually drawn wrong.
//
// It explains a verdict, it never softens one: a shifted page still `differs`. And it must not
// explain away a real error, so a band only takes a new offset when the match there is clearly
// better than staying where the band above was; flat bands (a solid colour matches at any offset)
// inherit, they never vote.
import { PNG } from "pngjs";
import { type ApproveResult, type Box, approve, readPng } from "./approve.ts";

type Offset = { fromY: number; toY: number; dy: number };

export type AlignResult = {
  /** Runs of rows sharing one offset, device px. `dy` > 0: the candidate draws it lower. */
  offsets: Offset[];
  /** Design rows that have a candidate row at their offset (the rest fall off the candidate). */
  rows: number;
  result: ApproveResult;
};

const BAND = 64; // device px per band
const SEARCH = 256; // max |dy| searched, device px
const SX = 8;
const SY = 4;
/** Grey difference over which two samples disagree. */
const DIFF = 24;
/** Disagreeing samples, as a share of the band's content, under which the band counts as matched. */
const MATCH = 0.35;
/** Disagreement at the inherited offset under which the band is not worth a search. */
const QUIET = 0.02;
/** A new offset must remove at least this share of the disagreement at the inherited one. */
const GAIN = 0.5;
/** Share of a band that must be content (not its background) for the band to vote. */
const CONTENT = 0.003;

export function align(designPng: Uint8Array, candPng: Uint8Array, regions: Box[] = []): AlignResult | null {
  const A = readPng(designPng);
  const B = readPng(candPng);
  // Same page width or there is nothing row-wise to align (a different layout, not an offset).
  if (!A.w || !A.h || !B.h || Math.abs(A.w - B.w) > 2) return null;
  const W = Math.min(A.w, B.w);
  const cols = Math.floor(W / SX);
  const grey = (img: typeof A) => {
    const g = new Uint8Array(cols * img.h);
    for (let y = 0; y < img.h; y++)
      for (let c = 0; c < cols; c++) {
        const i = (y * img.w + c * SX) * 3;
        g[y * cols + c] = (img.rgb[i]! * 77 + img.rgb[i + 1]! * 150 + img.rgb[i + 2]! * 29) >> 8;
      }
    return g;
  };
  const [ga, gb] = [grey(A), grey(B)];
  // How much of the band is content: samples away from the band's most common grey. The cost is
  // measured against THIS, not against the band's area: a line of text on a solid background is
  // 1% of the pixels, and "99% of the band agrees" is true at every offset.
  const content = (y0: number, y1: number) => {
    const hist = new Uint32Array(256);
    let n = 0;
    for (let y = y0; y < y1; y += SY)
      for (let c = 0; c < cols; c++) {
        hist[ga[y * cols + c]!]!++;
        n++;
      }
    let mode = 0;
    for (let v = 1; v < 256; v++) if (hist[v]! > hist[mode]!) mode = v;
    let fg = 0;
    for (let v = 0; v < 256; v++) if (Math.abs(v - mode) > DIFF) fg += hist[v]!;
    return { fg, n };
  };
  // Samples of design rows [y0,y1) that disagree with the candidate dy lower; null = off the
  // image. Stops counting past `cap`: a search only needs to know it lost.
  const misses = (y0: number, y1: number, dy: number, cap: number): number | null => {
    if (y0 + dy < 0 || y1 + dy > B.h) return null;
    let m = 0;
    for (let y = y0; y < y1; y += SY) {
      const a = y * cols;
      const b = (y + dy) * cols;
      for (let c = 0; c < cols; c++) if (Math.abs(ga[a + c]! - gb[b + c]!) > DIFF) m++;
      if (m > cap) return m;
    }
    return m;
  };

  const dys: number[] = [];
  let prev = 0;
  for (let y0 = 0; y0 < A.h; y0 += BAND) {
    const y1 = Math.min(A.h, y0 + BAND);
    const { fg, n } = content(y0, y1);
    let dy = prev;
    if (fg >= CONTENT * n) {
      const here = misses(y0, y1, prev, Number.POSITIVE_INFINITY);
      // Not "is it good enough here": a section of vertical bars pushed 10px down still agrees
      // on 85% of its rows, and would keep the old offset with its top and bottom edges wrong.
      if (here === null || here > QUIET * fg) {
        let best = { m: here ?? Number.POSITIVE_INFINITY, dy: prev };
        for (let d = -SEARCH; d <= SEARCH; d++) {
          const m = misses(y0, y1, d, best.m);
          // Ties go to the offset nearest the band above: content moves together.
          if (m !== null && (m < best.m || (m === best.m && Math.abs(d - prev) < Math.abs(best.dy - prev))))
            best = { m, dy: d };
        }
        // Two renderers never agree on every sample: an offset is taken only when it removes
        // most of the disagreement, so residual noise at the right offset does not start a walk.
        if (best.m <= MATCH * fg && (here === null || here - best.m >= Math.max(GAIN * here, QUIET * fg))) dy = best.dy;
      }
    }
    dys.push(dy);
    prev = dy;
  }

  // Re-row the candidate; stop at the first design row whose candidate row does not exist.
  let rows = A.h;
  for (let y = 0; y < A.h; y++) {
    const s = y + dys[Math.floor(y / BAND)]!;
    if (s < 0 || s >= B.h) {
      rows = y;
      break;
    }
  }
  if (rows === 0) return null;
  const out = new PNG({ width: W, height: rows });
  for (let y = 0; y < rows; y++) {
    const s = y + dys[Math.floor(y / BAND)]!;
    B.png.data.copy(out.data, y * W * 4, s * B.w * 4, s * B.w * 4 + W * 4);
  }
  const design = new PNG({ width: W, height: rows });
  PNG.bitblt(A.png, design, 0, 0, W, rows, 0, 0);

  const offsets: Offset[] = [];
  for (let i = 0; i < dys.length && i * BAND < rows; i++) {
    const last = offsets[offsets.length - 1];
    const to = Math.min(rows, (i + 1) * BAND);
    if (last && last.dy === dys[i]) last.toY = to;
    else offsets.push({ fromY: i * BAND, toY: to, dy: dys[i]! });
  }
  return {
    offsets,
    rows,
    result: approve(new Uint8Array(PNG.sync.write(design)), new Uint8Array(PNG.sync.write(out)), { regions }),
  };
}
