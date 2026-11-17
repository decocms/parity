/**
 * Pure helpers for `plp-sorting.ts` — extracted so the order-comparison
 * logic (the part that actually decides "did sorting do anything?") can
 * be unit tested without spinning up a fetch mock for every case.
 */

/**
 * Extract product hrefs from PLP HTML IN DOM ORDER (dedup'd, first
 * occurrence wins). Mirrors the same generic Deco/VTEX/Shopify href
 * conventions `plp-pagination.ts` uses (`/p`, `/p/...`, `/products/...`)
 * but preserves order — `plp-pagination.ts`'s version returns a Set,
 * which is enough for overlap counting but useless for "did the order
 * change" comparisons.
 */
export function extractOrderedProductHrefs(html: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    const normalized = raw.split("?")[0]!.replace(/\/$/, "");
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    out.push(normalized);
  };

  const rePOrCatchAll = /href="([^"]*\/p(?:\?[^"]*|\/[^"]+|))"/gi;
  for (;;) {
    const m = rePOrCatchAll.exec(html);
    if (!m) break;
    if (m[1]) push(m[1]);
  }
  const reProducts = /href="([^"]*\/products\/[^"]+)"/gi;
  for (;;) {
    const m = reProducts.exec(html);
    if (!m) break;
    if (m[1]) push(m[1]);
  }
  return out;
}

/**
 * Did applying a sort query param actually change the product order?
 * Compares the first N (capped, since some PLPs render 50+ cards) items
 * position-by-position. Returns false when either list is empty (nothing
 * to compare — the caller should treat that as "untestable", not
 * "unchanged").
 */
export function sortOrderChanged(defaultOrder: string[], sortedOrder: string[]): boolean {
  if (defaultOrder.length === 0 || sortedOrder.length === 0) return false;
  const len = Math.min(defaultOrder.length, sortedOrder.length, 20);
  for (let i = 0; i < len; i++) {
    if (defaultOrder[i] !== sortedOrder[i]) return true;
  }
  return false;
}

/**
 * Query params a listing's sort control uses. The hardcoded variants in `plp-sorting.ts` guess
 * conventions; this is for reading the page's OWN control, so a site whose param is
 * `?sort=price:desc` or `?ordenacao=...` is tested with what it actually advertises.
 */
const SORT_PARAM = /^(sort|sortby|sort_by|orderby|order_by|order|ordenacao|ordenar|ordem)$/i;

const decode = (s: string): string => s.replace(/&amp;/gi, "&");

/** `k=v` pairs of a query-ish string (a URL, `?a=b`, `a=b&c=d`); empty when it is none of those. */
function queryPairs(raw: string, base: string): [string, string][] {
  try {
    const u =
      raw.includes("=") && !/^(https?:)?\/|^\?/.test(raw)
        ? new URL(`?${raw}`, base)
        : new URL(raw, base);
    return [...u.searchParams.entries()];
  } catch {
    return [];
  }
}

/**
 * Sort options the page itself offers, as `k=v` strings, deduplicated (links first, then select options, each in document order):
 *  - `<a href>` to the SAME path whose query differs from the page's only by a sort-like param;
 *  - `<option>`s of a `<select>` (value as a URL, a query string, or a bare value when the select's
 *    own name/id is a sort-like param).
 * Empty values (the "default" option) and the sort the page is already on are dropped. A control
 * that is pure client state (no URL, no param name) yields nothing: there is no request to make.
 */
export function discoverSortQueries(html: string, pageUrl: string): string[] {
  const out: string[] = [];
  const push = (k: string, v: string): void => {
    if (!v || !SORT_PARAM.test(k)) return;
    const q = `${k}=${v}`;
    if (!out.includes(q)) out.push(q);
  };
  let page: URL;
  try {
    page = new URL(pageUrl);
  } catch {
    return out;
  }
  const rest = (u: URL): string =>
    [...u.searchParams.entries()]
      .filter(([k]) => !SORT_PARAM.test(k))
      .map(([k, v]) => `${k}=${v}`)
      .join("&");
  const current = new Set(
    [...page.searchParams.entries()]
      .filter(([k]) => SORT_PARAM.test(k))
      .map(([k, v]) => `${k}=${v}`),
  );

  for (const m of html.matchAll(/<a\b[^>]*?\bhref="([^"]*[?&][^"]*)"/gi)) {
    try {
      const u = new URL(decode(m[1]!), page);
      if (u.origin !== page.origin || u.pathname !== page.pathname || rest(u) !== rest(page))
        continue;
      for (const [k, v] of u.searchParams) push(k, v);
    } catch {
      /* not a URL */
    }
  }
  for (const sel of html.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi)) {
    const attrs = sel[1] ?? "";
    const name = /\b(?:name|id)="([^"]*)"/i.exec(attrs)?.[1] ?? "";
    for (const opt of sel[2]!.matchAll(/<option\b[^>]*?\bvalue="([^"]*)"/gi)) {
      const value = decode(opt[1]!);
      if (!value) continue;
      const pairs = queryPairs(value, page.href);
      if (pairs.length > 0 && value.includes("=")) for (const [k, v] of pairs) push(k, v);
      else if (SORT_PARAM.test(name)) push(name, value);
    }
  }
  return out.filter((q) => !current.has(q));
}
