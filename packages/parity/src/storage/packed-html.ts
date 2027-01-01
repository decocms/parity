/**
 * A capture's large values held compressed until somebody reads them: a page's two documents, its box tree, and the
 * body of a request the checks made.
 *
 * A run keeps every capture to its end, and a large store sends about 10 million characters per page. One
 * character outside Latin-1 makes V8 hold the string in two bytes each, so the rendered and the server HTML of one
 * capture took about 33 MB, and a recording of 42 pages (two viewports, two loads) passed the 4 GB a process may
 * have: it died after 27 minutes with nothing saved. A box tree is some 5 MB of JSON and several times that as
 * objects. All of it is repetitive text; gzip makes it some ten times smaller.
 *
 * The holder keeps its shape: each field still reads as a string (or a tree) to whoever asks. A spread (`{...cap}`)
 * asks for every field and keeps them open: copy with `copyPacked`.
 */
import { gunzipSync, gzipSync } from "node:zlib";

/** `boxTree` is packed as JSON, the others as they are. */
export const PACKED_FIELDS = ["html", "serverHtml", "boxTree", "text", "base64"] as const;
export type PackedField = (typeof PACKED_FIELDS)[number];
export type HtmlField = "html" | "serverHtml";
type Holder = object;
type Values = Partial<Record<PackedField, unknown>>;

/** The gzip bytes, or how to get them (a recording's file, read each time rather than held). */
type Packed = Buffer | (() => Buffer);
const packs = new WeakMap<object, Partial<Record<PackedField, Packed>>>();

/**
 * The last values opened. Checks read prod and cand of one page, rendered and server, several times in a row: that
 * is four. ponytail: a few more so that a check over both viewports does not open each twice; raise it if time shows.
 */
const KEEP = 8;
const open = new Map<Packed, unknown>();
function unpack(p: Packed, field: PackedField): unknown {
  const held = open.get(p);
  if (held !== undefined) {
    open.delete(p);
    open.set(p, held);
    return held;
  }
  const s = gunzipSync(typeof p === "function" ? p() : p).toString("utf8");
  const v = field === "boxTree" ? JSON.parse(s) : s;
  open.set(p, v);
  if (open.size > KEEP) open.delete(open.keys().next().value as Packed);
  return v;
}

const pack = (v: unknown) => gzipSync(typeof v === "string" ? v : JSON.stringify(v), { level: 1 });

function define(cap: Holder, field: PackedField, first: Packed): void {
  const of = packs.get(cap) ?? {};
  packs.set(cap, of);
  of[field] = first;
  Object.defineProperty(cap, field, {
    enumerable: true,
    configurable: true,
    get: () => {
      const p = of[field];
      return p === undefined ? undefined : unpack(p, field);
    },
    set: (v: unknown) => {
      if (v === undefined) delete of[field];
      else of[field] = pack(v);
    },
  });
}

/** Packs what `cap` holds as plain values, in place. An empty string stays as it is: it means "not read". */
export function packFields<T extends Holder>(cap: T): T {
  for (const f of PACKED_FIELDS) {
    if (packs.get(cap)?.[f]) continue;
    const v = (cap as Values)[f];
    if (v) define(cap, f, pack(v));
  }
  return cap;
}

/** `cap[field]` read from `bytes` (gzip) when asked. */
export function lazyField(cap: Holder, field: PackedField, bytes: () => Buffer): void {
  define(cap, field, bytes);
}

/** The gzip bytes of a field, without opening it. Undefined when `cap` holds none. */
export function packedField(cap: Holder, field: PackedField): Buffer | undefined {
  const p = packs.get(cap)?.[field];
  if (p) return typeof p === "function" ? p() : p;
  const v = (cap as Values)[field];
  return v ? pack(v) : undefined;
}

/** Whether `cap` holds this field packed. */
export const isPacked = (cap: Holder, field: PackedField): boolean => !!packs.get(cap)?.[field];

/** A shallow copy without these fields. A spread would open them all and keep them. */
export function withoutPacked<T extends Holder>(cap: T): Omit<T, PackedField> {
  const out = {} as Record<string, unknown>;
  for (const k of Object.keys(cap))
    if (!(PACKED_FIELDS as readonly string[]).includes(k))
      out[k] = (cap as Record<string, unknown>)[k];
  return out as Omit<T, PackedField>;
}

/** `{...cap, ...over}` with what is packed left packed. */
export function copyPacked<T extends Holder>(cap: T, over: Partial<T>): T {
  const out = withoutPacked(cap) as Values;
  for (const f of PACKED_FIELDS) {
    const p = packs.get(cap)?.[f];
    if (p) define(out, f, p);
    else if (f in cap) out[f] = (cap as Values)[f];
  }
  return Object.assign(out, over) as T;
}
