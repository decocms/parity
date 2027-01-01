/**
 * A page's HTML held compressed until somebody reads it.
 *
 * A run keeps every capture to its end, and a large store sends about 10 million characters per page. One
 * character outside Latin-1 makes V8 hold the string in two bytes each, so the rendered and the server HTML of one
 * capture took about 33 MB, and a recording of 42 pages (two viewports, two loads) passed the 4 GB a process may
 * have: it died after 27 minutes with nothing saved. HTML is repetitive text; gzip makes it some ten times smaller.
 *
 * The capture keeps its shape: `html` and `serverHtml` are still strings to whoever reads them.
 */
import { gunzipSync, gzipSync } from "node:zlib";

export const HTML_FIELDS = ["html", "serverHtml"] as const;
export type HtmlField = (typeof HTML_FIELDS)[number];
type Holder = { html?: string | undefined; serverHtml?: string | undefined };

/** The gzip bytes, or how to get them (a recording's file, read each time rather than held). */
type Packed = Buffer | (() => Buffer);
const packs = new WeakMap<object, Partial<Record<HtmlField, Packed>>>();

/**
 * The last strings opened. Checks read prod and cand of one page, rendered and server, several times in a row: that
 * is four. ponytail: a few more so that a check over both viewports does not open each twice; raise it if time shows.
 */
const KEEP = 8;
const open = new Map<Packed, string>();
function unpack(p: Packed): string {
  const held = open.get(p);
  if (held !== undefined) {
    open.delete(p);
    open.set(p, held);
    return held;
  }
  const s = gunzipSync(typeof p === "function" ? p() : p).toString("utf8");
  open.set(p, s);
  if (open.size > KEEP) open.delete(open.keys().next().value as Packed);
  return s;
}

const pack = (s: string) => gzipSync(s, { level: 1 });

function define(cap: Holder, field: HtmlField, first: Packed): void {
  const of = packs.get(cap) ?? {};
  packs.set(cap, of);
  of[field] = first;
  Object.defineProperty(cap, field, {
    enumerable: true,
    configurable: true,
    get: () => {
      const p = of[field];
      return p === undefined ? undefined : unpack(p);
    },
    set: (v: string | undefined) => {
      if (v === undefined) delete of[field];
      else of[field] = pack(v);
    },
  });
}

/** Packs what `cap` holds as plain strings, in place. An empty string stays as it is: it means "not read". */
export function packHtml<T extends Holder>(cap: T): T {
  for (const f of HTML_FIELDS) if (!packs.get(cap)?.[f] && cap[f]) define(cap, f, pack(cap[f]));
  return cap;
}

/** `cap[field]` read from `bytes` (gzip) when asked. */
export function lazyHtml(cap: Holder, field: HtmlField, bytes: () => Buffer): void {
  define(cap, field, bytes);
}

/** The gzip bytes of a field, without opening it. Undefined when the capture holds none. */
export function packedHtml(cap: Holder, field: HtmlField): Buffer | undefined {
  const p = packs.get(cap)?.[field];
  if (p) return typeof p === "function" ? p() : p;
  return cap[field] ? pack(cap[field]) : undefined;
}

/** A shallow copy without its HTML. A spread would open both strings and keep them. */
export function withoutHtml<T extends Holder>(cap: T): Omit<T, HtmlField> {
  const out = {} as Record<string, unknown>;
  for (const k of Object.keys(cap))
    if (!(HTML_FIELDS as readonly string[]).includes(k))
      out[k] = (cap as Record<string, unknown>)[k];
  return out as Omit<T, HtmlField>;
}
