import { createReadStream } from "node:fs";
/**
 * A PNG made small, read as a stream: rows are inflated, unfiltered and averaged into the smaller picture one at a
 * time, so no full decode is ever held. A recorded page of a large store is 1440 x 20,000 pixels, 115 MB decoded:
 * `PNG.sync.read` of it in the hub's process, once per thumbnail, is what a laptop short of memory cannot give. Here
 * the largest buffer is one band of the smaller picture, and a thumbnail stops reading at the rows it needs.
 *
 * The inflate runs off the event loop (zlib's thread pool); the unfiltering and averaging run on it, a chunk at a time,
 * with the loop free between chunks. Reads the PNGs a browser writes: 8 bits, not interlaced, grey or colour, with or
 * without alpha (alpha is dropped: a screenshot is opaque). Anything else is refused by its header, never guessed.
 */
import { open } from "node:fs/promises";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflate } from "node:zlib";
import jpeg from "jpeg-js";

export interface PngHead {
  width: number;
  height: number;
  /** Bytes per pixel, for the kinds read here; null = a kind this reader refuses. */
  bpp: number | null;
}

const BPP: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };

/** The header alone (33 bytes): size, and whether this reader can read the rest. Null = not a PNG. */
export async function pngHead(file: string): Promise<PngHead | null> {
  const f = await open(file, "r").catch(() => null);
  if (!f) return null;
  try {
    const b = Buffer.alloc(29);
    const { bytesRead } = await f.read(b, 0, 29, 0);
    if (
      bytesRead < 29 ||
      b.readUInt32BE(0) !== 0x89504e47 ||
      b.toString("latin1", 12, 16) !== "IHDR"
    )
      return null;
    const [depth, color, , , interlace] = [b[24], b[25], b[26], b[27], b[28]];
    const bpp = depth === 8 && interlace === 0 ? (BPP[color as number] ?? null) : null;
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), bpp };
  } finally {
    await f.close();
  }
}

/** The size of the smaller picture: `width` wide at most, `maxRows` tall at most. */
export function scaledSize(
  head: Pick<PngHead, "width" | "height">,
  width: number,
  maxRows: number,
) {
  const w = Math.max(1, Math.min(width, head.width));
  const f = head.width / w;
  return {
    width: w,
    height: Math.max(1, Math.min(maxRows, Math.floor(head.height / f))),
    factor: f,
  };
}

/**
 * The IDAT data of a PNG stream, in order, passed on as it arrives; everything else is skipped. A whole chunk is never
 * waited for: an encoder may write the picture in one IDAT, and waiting for it would read the whole file to show its top.
 */
function idat(): Transform {
  let sig = 8; // signature bytes left to skip
  let head = Buffer.alloc(0); // a chunk's length and type, as they arrive
  let left = 0; // data bytes left in the current chunk
  let data = false; // the current chunk is an IDAT
  let crc = 0; // its CRC's bytes left to skip (zlib checks the data itself)
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      let i = 0;
      while (i < chunk.length) {
        const room = chunk.length - i;
        if (sig || crc) {
          const n = Math.min(sig || crc, room);
          if (sig) sig -= n;
          else crc -= n;
          i += n;
        } else if (left) {
          const n = Math.min(left, room);
          if (data) this.push(chunk.subarray(i, i + n));
          left -= n;
          i += n;
          if (!left) crc = 4;
        } else {
          const n = Math.min(8 - head.length, room);
          head = Buffer.concat([head, chunk.subarray(i, i + n)]);
          i += n;
          if (head.length < 8) continue;
          left = head.readUInt32BE(0);
          data = head.toString("latin1", 4, 8) === "IDAT";
          head = Buffer.alloc(0);
          if (!left) crc = 4;
        }
      }
      done();
    },
  });
}

class Enough extends Error {}

/**
 * The picture `width` wide (never wider than it is) and at most `maxRows` tall from its top, as JPEGs of `band` rows
 * each (the last one shorter). Rejects on a file it cannot read whole up to those rows: one still being written, one
 * cut short, a kind `pngHead` refuses.
 */
export async function scaledJpegs(
  file: string,
  o: { width: number; maxRows: number; band: number; quality: number },
): Promise<Buffer[]> {
  const head = await pngHead(file);
  if (!head?.bpp) throw new Error("not a PNG this reader can scale");
  const bpp = head.bpp;
  const stride = head.width * bpp;
  const { width: w, height: outH, factor } = scaledSize(head, o.width, o.maxRows);
  const x0 = new Uint32Array(w + 1);
  for (let i = 0; i <= w; i++) x0[i] = Math.min(head.width, Math.floor(i * factor));
  const grey = bpp < 3;

  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  const row = new Uint8Array(stride + 1);
  let filled = 0;
  let r = 0; // source row
  let y = 0; // output row the sums are for
  const acc = new Float64Array(w * 3);
  let accRows = 0;
  const out: Buffer[] = [];
  let made = 0; // output rows encoded
  let bandStart = 0;
  let bandRows = Math.min(o.band, outH);
  let band = Buffer.alloc(w * bandRows * 4);

  const flush = () => {
    if (!accRows) return;
    const at = (y - bandStart) * w * 4;
    for (let x = 0; x < w; x++) {
      const n = accRows * ((x0[x + 1] as number) - (x0[x] as number) || 1);
      band[at + x * 4] = Math.round((acc[x * 3] as number) / n);
      band[at + x * 4 + 1] = Math.round((acc[x * 3 + 1] as number) / n);
      band[at + x * 4 + 2] = Math.round((acc[x * 3 + 2] as number) / n);
      band[at + x * 4 + 3] = 255;
    }
    acc.fill(0);
    accRows = 0;
    if (y - bandStart + 1 === bandRows) {
      out.push(
        Buffer.from(jpeg.encode({ data: band, width: w, height: bandRows }, o.quality).data),
      );
      made += bandRows;
      bandStart = y + 1;
      bandRows = Math.min(o.band, outH - bandStart);
      band = Buffer.alloc(w * Math.max(1, bandRows) * 4);
    }
  };

  const unfilter = () => {
    const type = row[0];
    for (let i = 0; i < stride; i++) {
      const raw = row[i + 1] as number;
      const a = i >= bpp ? (cur[i - bpp] as number) : 0;
      const b = prev[i] as number;
      let v: number;
      if (type === 0) v = raw;
      else if (type === 1) v = raw + a;
      else if (type === 2) v = raw + b;
      else if (type === 3) v = raw + ((a + b) >> 1);
      else if (type === 4) {
        const c = i >= bpp ? (prev[i - bpp] as number) : 0;
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v = raw + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      } else throw new Error(`bad PNG row filter ${type}`);
      cur[i] = v & 0xff;
    }
  };

  const take = () => {
    unfilter();
    const to = Math.floor(r / factor);
    if (to !== y) {
      flush();
      y = to;
    }
    if (y < outH) {
      for (let x = 0; x < w; x++) {
        let s0 = 0;
        let s1 = 0;
        let s2 = 0;
        for (let sx = x0[x] as number; sx < (x0[x + 1] as number); sx++) {
          const p = sx * bpp;
          s0 += cur[p] as number;
          s1 += cur[grey ? p : p + 1] as number;
          s2 += cur[grey ? p : p + 2] as number;
        }
        acc[x * 3] = (acc[x * 3] as number) + s0;
        acc[x * 3 + 1] = (acc[x * 3 + 1] as number) + s1;
        acc[x * 3 + 2] = (acc[x * 3 + 2] as number) + s2;
      }
      accRows++;
    }
    [prev, cur] = [cur, prev];
    r++;
  };

  const rows = new Writable({
    write(chunk: Buffer, _enc, done) {
      try {
        let i = 0;
        while (i < chunk.length) {
          const n = Math.min(chunk.length - i, row.length - filled);
          row.set(chunk.subarray(i, i + n), filled);
          filled += n;
          i += n;
          if (filled < row.length) break;
          filled = 0;
          take();
          if (y >= outH || r >= head.height) throw new Enough();
        }
        done();
      } catch (e) {
        done(e as Error);
      }
    },
  });
  try {
    await pipeline(createReadStream(file), idat(), createInflate(), rows);
  } catch (e) {
    // What follows the rows it needed (a cut, an error later in the file) is not its business.
    if (!(e instanceof Enough) && y < outH && r < head.height) throw e;
  }
  // The source ended on its last row: its sums are the last output row.
  if (y < outH) flush();
  if (made < outH) throw new Error("the PNG ended before its rows did");
  return out;
}
