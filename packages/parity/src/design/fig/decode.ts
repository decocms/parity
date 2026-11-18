// fig-kiwi decode. canvas.fig = "fig-kiwi" magic + u32 version + [u32 len, bytes] chunks;
// chunk0 = compressed kiwi schema, chunk1 = compressed message (NODE_CHANGES + blobs).
import { inflateRawSync, zstdDecompressSync } from "node:zlib";
import { compileSchema, decodeBinarySchema } from "kiwi-schema";

const isZstd = (b: Uint8Array) => b[0] === 0x28 && b[1] === 0xb5 && b[2] === 0x2f && b[3] === 0xfd;
const decompress = (b: Uint8Array): Uint8Array =>
  new Uint8Array(isZstd(b) ? zstdDecompressSync(b) : inflateRawSync(b));

/** Full kiwi message: nodeChanges (with render caches) + blobs (path geometry). */
export function decodeMessage(buf: Uint8Array): {
  version: number;
  message: any;
} {
  const magic = new TextDecoder().decode(buf.subarray(0, 8));
  if (!magic.startsWith("fig-")) throw new Error(`not a fig-kiwi file (magic "${magic}")`);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const chunks: Uint8Array[] = [];
  for (let off = 12; off + 4 <= buf.length; ) {
    const len = view.getUint32(off, true);
    chunks.push(buf.subarray(off + 4, off + 4 + len));
    off += 4 + len;
  }
  if (chunks.length < 2) throw new Error("truncated fig-kiwi file");
  const schema: any = compileSchema(decodeBinarySchema(decompress(chunks[0]!)));
  const message = schema.decodeMessage(decompress(chunks[1]!));
  return { version: view.getUint32(8, true), message };
}
