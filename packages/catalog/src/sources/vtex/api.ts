import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { cacheDir, hash, readJson, sleep, write } from "../../engine/io.ts";

const UA = "decocms-catalog";

export type VtexOffer = { Price?: number; ListPrice?: number; AvailableQuantity?: number };
type VtexImage = { imageId?: string; imageUrl: string; imageLabel?: string };
export type VtexItem = {
  itemId: string;
  referenceId?: { Key?: string; Value?: string }[];
  images?: VtexImage[];
  sellers?: { commertialOffer?: VtexOffer }[];
  complementName?: string;
  [spec: string]: unknown;
};
export type VtexProduct = {
  productId: string;
  linkText: string;
  productName: string;
  productTitle?: string;
  productReference?: string;
  brand?: string;
  description?: string;
  metaTagDescription?: string;
  categoriesIds?: string[];
  items?: VtexItem[];
  /** Collection paths this product was sampled from (collections scope only). */
  _collections?: string[];
  [spec: string]: unknown;
};
export type VtexCat = {
  id: number;
  name: string;
  url: string;
  Title?: string;
  MetaTagDescription?: string;
  children: VtexCat[];
};

export const isAvailable = (p: VtexProduct) =>
  (p.items ?? []).some((i) =>
    (i.sellers ?? []).some((s) => (s.commertialOffer?.AvailableQuantity ?? 0) > 0),
  );

/** The SKU id a variant is known by: the item's RefId, else its itemId. */
export const skuOf = (it: VtexItem) => String(it.referenceId?.[0]?.Value || it.itemId);

const DAY_MS = 86_400_000;
let cachePolicy = { ttlMs: DAY_MS, since: 0 };

/**
 * A cache entry is fresh when it is younger than the TTL AND was written after `since`. `--refresh`
 * sets `since` to now instead of deleting the cache: entries fetched during this run are fresh again,
 * so a refresh re-reads each URL once, not once per caller, and a failed run keeps the old files.
 *
 * `since` is 10 ms early because Linux stamps mtime from a coarse clock that runs up to one tick
 * behind `Date.now()`: a file written right after `since` could look older than it, and be re-read.
 */
export function setCachePolicy(o: { cacheTtl?: number; refresh?: boolean }, now = Date.now()) {
  cachePolicy = { ttlMs: (o.cacheTtl ?? 24) * 3_600_000, since: o.refresh ? now - 10 : 0 };
}
const fresh = (file: string) =>
  existsSync(file) &&
  statSync(file).mtimeMs >= Math.max(Date.now() - cachePolicy.ttlMs, cachePolicy.since);

let inflight = 0;
/** Polite GET on the public storefront API: cached on disk (re-runs within the TTL never re-read the source), ≤ 3 in flight, retried with backoff. */
export async function vtexGet<T = unknown>(
  origin: string,
  path: string,
): Promise<{ body: T; total?: number }> {
  const url = origin.replace(/\/$/, "") + path;
  const key = join(cacheDir("vtex"), `${hash(url)}.json`);
  if (fresh(key)) return readJson(key);
  while (inflight >= 3) await sleep(50);
  inflight++;
  try {
    for (let i = 0; ; i++) {
      try {
        // a request that never answers would otherwise hang the whole extract
        const r = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(60_000) });
        if (r.status === 429 || r.status >= 500) throw new Error(`HTTP ${r.status}`);
        if (!r.ok && r.status !== 206)
          throw Object.assign(new Error(`HTTP ${r.status}`), { fatal: true });
        const total = Number(r.headers.get("resources")?.split("/")[1]) || undefined;
        const out = { body: (await r.json()) as T, total };
        write(key, out);
        return out;
      } catch (e) {
        const err = e as Error & { fatal?: boolean };
        if (err.fatal || i >= 4) throw new Error(`VTEX ${path}: ${err.message}`);
        await sleep(1000 * 2 ** i);
      }
    }
  } finally {
    inflight--;
  }
}

/** A storefront page's HTML (collection discovery and hero banners read pages, not the API). */
export async function vtexHtml(origin: string, path: string): Promise<string | null> {
  const file = join(cacheDir("vtex-html"), `${hash(origin + path)}.html`);
  if (fresh(file)) return readJson<{ html: string }>(file).html;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(origin.replace(/\/$/, "") + path, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36",
      },
      signal: AbortSignal.timeout(60_000),
    }).catch(() => null);
    if (res?.ok) {
      const html = await res.text();
      write(file, { html });
      return html;
    }
    if (res && res.status < 500 && res.status !== 429) return null;
    await sleep(1500 * (attempt + 1));
  }
  return null;
}
