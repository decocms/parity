// Synthetic fig-kiwi / zip builders: every design test builds its own .fig in-process, so the
// fixtures are visible in the test and nothing from a real design file is ever committed.
import { deflateRawSync } from "node:zlib";
import { compileSchema, encodeBinarySchema, parseSchema } from "kiwi-schema";
import { PNG } from "pngjs";
import type { Scene } from "../../src/design/fig/scene.ts";

// A minimal schema shaped like Figma's: only the fields the scene/render code reads.
const schema = parseSchema(`
struct GUID { uint sessionID; uint localID; }
struct Vector { float x; float y; }
struct Matrix { float m00; float m01; float m02; float m10; float m11; float m12; }
struct Color { float r; float g; float b; float a; }
message ParentIndex { GUID guid = 1; string position = 2; }
message Paint { string type = 1; Color color = 2; float opacity = 3; bool visible = 4; }
message TextData { string characters = 1; }
message Glyph { int commandsBlob = 1; Vector position = 2; float fontSize = 3; int firstCharacter = 4; float advance = 5; }
message DerivedTextData { Glyph[] glyphs = 1; }
message FontName { string family = 1; string style = 2; string postscript = 3; }
message Geometry { int commandsBlob = 1; string windingRule = 2; }
message NodeChange { GUID guid = 1; ParentIndex parentIndex = 2; string type = 3; string name = 4;
  Vector size = 5; Matrix transform = 6; Paint[] fillPaints = 7; TextData textData = 8;
  DerivedTextData derivedTextData = 9; FontName fontName = 10; float fontSize = 11;
  bool internalOnly = 12; string styleType = 13; Geometry[] fillGeometry = 14; }
message Blob { byte[] bytes = 1; }
message Message { NodeChange[] nodeChanges = 1; Blob[] blobs = 2; }`);

const u32 = (n: number) => new Uint8Array(new Uint32Array([n]).buffer);

export const g = (localID: number, sessionID = 0) => ({ sessionID, localID });
export const pi = (parent: number, position: string) => ({ guid: g(parent), position });
export const solid = (r: number, gr: number, b: number, a = 1) => ({
  type: "SOLID",
  color: { r, g: gr, b, a },
  opacity: 1,
  visible: true,
});
const IDENTITY = { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };
export const at = (x: number, y: number) => ({ ...IDENTITY, m02: x, m12: y });

/** A `.fig`-style canvas: fig-kiwi magic + version + deflated schema + deflated message. */
export function figKiwi(nodeChanges: any[], blobs: Uint8Array[] = []): Uint8Array {
  const data = (compileSchema(schema) as any).encodeMessage({
    nodeChanges,
    blobs: blobs.map((bytes) => ({ bytes })),
  });
  const chunk = (b: Uint8Array) => [u32(b.length), b];
  return new Uint8Array(
    Buffer.concat([
      new TextEncoder().encode("fig-kiwi"),
      u32(48),
      ...chunk(deflateRawSync(encodeBinarySchema(schema))),
      ...chunk(deflateRawSync(data)),
    ]),
  );
}

/** Zip with stored (method 0) entries — the subset the reader needs. */
export function zip(entries: Record<string, Uint8Array>): Uint8Array {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [name, data] of Object.entries(entries)) {
    const nm = new TextEncoder().encode(name);
    const local = new Uint8Array(30 + nm.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint32(22, data.length, true);
    lv.setUint32(18, data.length, true);
    lv.setUint16(26, nm.length, true);
    local.set(nm, 30);
    const cd = new Uint8Array(46 + nm.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(10, 0, true); // stored
    cv.setUint32(20, data.length, true);
    cv.setUint16(28, nm.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nm, 46);
    central.push(cd);
    parts.push(local, data);
    offset += local.length + data.length;
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, central.length, true);
  ev.setUint16(10, central.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  return new Uint8Array(Buffer.concat([...parts, ...central, eocd]));
}

/** Figma path blob: opcode byte + float32 LE args. */
export const blob = (...ops: [number, ...number[]][]) => {
  const out: number[] = [];
  for (const [op, ...args] of ops) {
    out.push(op);
    for (const a of args) out.push(...new Uint8Array(new Float32Array([a]).buffer));
  }
  return new Uint8Array(out);
};
/** Axis-aligned rectangle path (opcode 1 = M, 2 = L, 0 = Z). */
export const rectBlob = (x0: number, y0: number, x1: number, y1: number) =>
  blob([1, x0, y0], [2, x1, y0], [2, x1, y1], [2, x0, y1], [0]);

/** A solid-colour PNG (RGBA). */
export function solidPng(
  w: number,
  h: number,
  paint: (x: number, y: number) => [number, number, number, number],
): Uint8Array {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) png.data.set(paint(x, y), (y * w + x) * 4);
  return new Uint8Array(PNG.sync.write(png));
}

export const pixel = (png: Uint8Array, x: number, y: number) => {
  const p = PNG.sync.read(Buffer.from(png));
  const i = (y * p.width + x) * 4;
  return [...p.data.subarray(i, i + 4)];
};

/** A hand-built scene (no kiwi): nodes by "session:local" id, children in order. */
export function scene(nodes: any[], blobs: Uint8Array[] = [], vars: any[] = []): Scene {
  const byId = new Map<string, any>();
  const children = new Map<string, any[]>();
  for (const n of nodes) byId.set(`${n.guid.sessionID}:${n.guid.localID}`, n);
  for (const n of nodes) {
    if (!n.parentIndex) continue;
    const k = `${n.parentIndex.guid.sessionID}:${n.parentIndex.guid.localID}`;
    children.set(k, [...(children.get(k) ?? []), n]);
  }
  return {
    byId,
    children,
    blobs,
    vars: new Map(vars.map((v) => [v.key, v] as const)),
  };
}
