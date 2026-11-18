// Per element: is it displaced? Compare the error at its place against the error with the
// candidate shifted by up to ±2 device px. A real offset shows as "a shift fixes most of the
// error"; antialiasing noise does not. This explains WHY `approve` said differs (which element,
// which way) — it does not decide the verdict.
import { type Box, readPng } from "./approve.ts";

export type ShiftItem = { kind: "text" | "photo" | "icon"; label?: string; box: Box };
export type ShiftFlag = {
  kind: ShiftItem["kind"];
  label?: string;
  box: Box;
  /** The candidate's element sits at (dx, dy) device px from the design's. */
  dx: number;
  dy: number;
  /** Differing pixels that disappear at the best shift. */
  explains: number;
};

const SEARCH = 2;
const PAD = 2;
const DIFF = 24;

export function shiftCheck(
  designPng: Uint8Array,
  candPng: Uint8Array,
  items: ShiftItem[],
): ShiftFlag[] {
  const A = readPng(designPng);
  const B = readPng(candPng);
  const grey = (img: ReturnType<typeof readPng>) => {
    const g = new Uint8Array(img.w * img.h);
    for (let i = 0; i < g.length; i++)
      g[i] = Math.round(
        0.299 * img.rgb[i * 3]! + 0.587 * img.rgb[i * 3 + 1]! + 0.114 * img.rgb[i * 3 + 2]!,
      );
    return g;
  };
  const [ga, gb] = [grey(A), grey(B)];
  const err = ([l, t, r, b]: Box, dx: number, dy: number) => {
    let n = 0;
    for (let y = t; y < b; y++)
      for (let x = l; x < r; x++) {
        if (x < 0 || y < 0 || x >= A.w || y >= A.h) continue;
        const [bx, by] = [x + dx, y + dy];
        // outside the candidate counts as a mismatch: a shift must not "fix" error by leaving the image
        if (
          bx < 0 ||
          by < 0 ||
          bx >= B.w ||
          by >= B.h ||
          Math.abs(ga[y * A.w + x]! - gb[by * B.w + bx]!) >= DIFF + 1
        )
          n++;
      }
    return n;
  };
  const flags: ShiftFlag[] = [];
  for (const it of items) {
    const box: Box = [
      Math.floor(it.box[0]) - PAD,
      Math.floor(it.box[1]) - PAD,
      Math.floor(it.box[2]) + PAD,
      Math.floor(it.box[3]) + PAD,
    ];
    if (box[2] - box[0] < 4 || box[3] - box[1] < 4) continue;
    const e0 = err(box, 0, 0);
    let best = { e: e0, dx: 0, dy: 0 };
    for (let dx = -SEARCH; dx <= SEARCH; dx++)
      for (let dy = -SEARCH; dy <= SEARCH; dy++) {
        const e = err(box, dx, dy);
        if (e < best.e) best = { e, dx, dy };
      }
    if ((best.dx || best.dy) && e0 - best.e >= Math.max(30, 0.4 * e0))
      flags.push({
        kind: it.kind,
        label: it.label,
        box: it.box,
        dx: best.dx,
        dy: best.dy,
        explains: e0 - best.e,
      });
  }
  return flags.sort((a, b) => b.explains - a.explains);
}
