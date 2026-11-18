// Writes a legacy `kern` table (version 0, one format-0 subtable) into an sfnt. opentype.js
// can read kerning but not write it, and the alternative (fontTools + a .fea file) needs
// Python on the machine. Browsers fall back to `kern` when a font has no GPOS kerning, which
// is exactly the font this package builds.

export type KernPair = { left: number; right: number; value: number };

const MAX_PAIRS = 10_920; // subtable length is a u16: 14 + 6n <= 65535

const tagOf = (b: Uint8Array, o: number) =>
  String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!);

function checksum(b: Uint8Array): number {
  let sum = 0;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let i = 0; i < b.length; i += 4) sum = (sum + v.getUint32(i)) >>> 0;
  return sum;
}

function kernTable(pairs: KernPair[]): Uint8Array {
  const kept = [...pairs]
    .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
    .slice(0, MAX_PAIRS)
    .sort((a, b) => a.left - b.left || a.right - b.right); // format 0 is binary-searched
  const n = kept.length;
  const out = new Uint8Array(4 + 14 + 6 * n);
  const v = new DataView(out.buffer);
  v.setUint16(0, 0); // table version
  v.setUint16(2, 1); // one subtable
  v.setUint16(4, 0); // subtable version
  v.setUint16(6, 14 + 6 * n);
  v.setUint16(8, 0x0001); // coverage: horizontal, format 0
  v.setUint16(10, n);
  const entrySelector = n > 0 ? Math.floor(Math.log2(n)) : 0;
  const searchRange = 6 * 2 ** entrySelector;
  v.setUint16(12, searchRange);
  v.setUint16(14, entrySelector);
  v.setUint16(16, 6 * n - searchRange);
  kept.forEach((p, i) => {
    const o = 18 + 6 * i;
    v.setUint16(o, p.left);
    v.setUint16(o + 2, p.right);
    v.setInt16(o + 4, p.value);
  });
  return out;
}

/** The sfnt with a `kern` table added (or replaced): directory, offsets and checksums rebuilt. */
export function addKernTable(sfnt: Uint8Array, pairs: KernPair[]): Uint8Array {
  const v = new DataView(sfnt.buffer, sfnt.byteOffset, sfnt.byteLength);
  const tables = new Map<string, Uint8Array>();
  for (let i = 0; i < v.getUint16(4); i++) {
    const rec = 12 + 16 * i;
    const off = v.getUint32(rec + 8);
    tables.set(tagOf(sfnt, rec), sfnt.slice(off, off + v.getUint32(rec + 12)));
  }
  tables.set("kern", kernTable(pairs));
  const tags = [...tables.keys()].sort(); // the directory must be in ascending tag order
  const n = tags.length;
  const head = tables.get("head");
  if (!head) throw new Error("sfnt has no head table");
  head.fill(0, 8, 12); // checkSumAdjustment is summed as zero

  let size = 12 + 16 * n;
  const offsets = tags.map((t) => {
    const at = size;
    size += (tables.get(t)!.length + 3) & ~3;
    return at;
  });
  const out = new Uint8Array(size);
  const ov = new DataView(out.buffer);
  out.set(sfnt.subarray(0, 4)); // sfnt version: 'OTTO' or 0x00010000
  const entrySelector = Math.floor(Math.log2(n));
  ov.setUint16(4, n);
  ov.setUint16(6, 16 * 2 ** entrySelector);
  ov.setUint16(8, entrySelector);
  ov.setUint16(10, n * 16 - 16 * 2 ** entrySelector);
  tags.forEach((t, i) => {
    const data = tables.get(t)!;
    const rec = 12 + 16 * i;
    for (let k = 0; k < 4; k++) out[rec + k] = t.charCodeAt(k);
    out.set(data, offsets[i]!);
    ov.setUint32(
      rec + 4,
      checksum(out.subarray(offsets[i]!, offsets[i]! + ((data.length + 3) & ~3))),
    );
    ov.setUint32(rec + 8, offsets[i]!);
    ov.setUint32(rec + 12, data.length);
  });
  const headAt = offsets[tags.indexOf("head")]!;
  ov.setUint32(headAt + 8, (0xb1b0afba - checksum(out)) >>> 0);
  return out;
}
