/**
 * View state in the query string: what a person chose on a screen (the page, the viewport, a filter)
 * survives a reload, a remount and a pasted link. Pure parsing and serialising here, so it is tested
 * without React; `use-url-state.ts` is the hook over it.
 *
 * Every codec turns ANY raw value into a valid one: a hand-edited or stale link (a page the plan no
 * longer has, `vp=watch`, `w=abc`) falls back to the default instead of crashing a screen.
 * `format` returning null removes the key, so an untouched control leaves no noise in the URL.
 */
export interface Codec<T> {
  parse(raw: string | null): T;
  format(v: T): string | null;
}

/** One of a closed set. A chosen value is written even when it is the default: the default can be
 *  computed (the device follows the window), and a shared link must open on what the sender saw.
 *  Only "" (a filter's "any") is left out. */
export const oneOf = <V extends string>(values: readonly V[], fallback: V): Codec<V> => ({
  parse: (raw) => (values.includes(raw as V) ? (raw as V) : fallback),
  format: (v) => v || null,
});

/** A pick from a list that only exists once data loads (a status, an agent, an event type): kept
 *  as text, and checked where it is used, so a value that is not (yet) among the options reads as
 *  "any" without being erased before the data arrives. */
export const pickFrom = (raw: string, options: readonly string[]): string => (options.includes(raw) ? raw : "");

/** Free text (a search box, a path, an id); empty is absent. */
export const text: Codec<string> = {
  parse: (raw) => raw ?? "",
  format: (v) => v || null,
};

/** Present or not (`?chat`), the shape links into the app already use. */
export const flag: Codec<boolean> = {
  parse: (raw) => raw !== null,
  format: (v) => (v ? "" : null),
};

/** An integer clamped to a range; anything unparseable is absent. */
export const intIn = (min: number, max: number): Codec<number | null> => ({
  parse: (raw) => {
    if (raw === null || !/^\d+$/.test(raw)) return null;
    return Math.min(max, Math.max(min, Number(raw)));
  },
  format: (v) => (v === null ? null : String(v)),
});

/** A subset of a closed set, comma-separated; unknown members are dropped. */
export const setOf = <V extends string>(values: readonly V[]): Codec<Set<V>> => ({
  parse: (raw) => new Set((raw ?? "").split(",").filter((x): x is V => values.includes(x as V))),
  format: (v) => (v.size ? [...v].sort().join(",") : null),
});

export function readParam<T>(search: string, key: string, codec: Codec<T>): T {
  return codec.parse(new URLSearchParams(search).get(key));
}

/** `href` with `key` set to `raw`, or removed when `raw` is null. Path (`/m/<id>/`) and hash are kept. */
export function withParam(href: string, key: string, raw: string | null): string {
  const u = new URL(href);
  if (raw === null) u.searchParams.delete(key);
  else u.searchParams.set(key, raw);
  return u.href;
}
