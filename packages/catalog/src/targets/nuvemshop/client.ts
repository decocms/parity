import { type Api, type Call, httpClient } from "../../engine/http.ts";

export type Pt = { pt: string };
export type StoreCategory = {
  id: number;
  name: Pt;
  handle: Pt;
  parent?: number | null;
  seo_title?: Pt;
  seo_description?: Pt;
};
export type StoreImage = { id: number; src: string; position: number };
export type StoreVariant = {
  id: number;
  sku: string;
  price?: string | number | null;
  promotional_price?: string | number | null;
  stock?: number | null;
  values?: Pt[];
};
export type StoreProduct = {
  id: number;
  handle?: Pt;
  tags?: string;
  images?: StoreImage[];
  variants?: StoreVariant[];
  categories?: (number | { id: number })[];
};

/**
 * Nuvemshop Admin API. The auth header is `Authentication: bearer`, not `Authorization` — the API
 * ignores the latter and answers 401 as if the token were wrong. About 4 req/s per store.
 */
export function client(store: string, rate: number): Api {
  const token = process.env.NUVEMSHOP_ADMIN_TOKEN;
  if (!token) throw new Error("nuvemshop: NUVEMSHOP_ADMIN_TOKEN missing (e.g. bun --env-file=<file> …)");
  return httpClient({
    base: `https://api.nuvemshop.com.br/v1/${store}`,
    headers: { Authentication: `bearer ${token}`, "User-Agent": "decocms-catalog" },
    rate,
  });
}

/**
 * Every row of a list endpoint. Sub-resources (`/products/{id}/variants`, `/images`) answer 30 rows by
 * default, and a page can come back shorter than `per_page` without being the last — so paging stops
 * on the reported total or an empty/404 page, never on a short one. Reading only the first page made
 * updates think variants were missing, re-POST them, and fail with `422 Variants cannot be repeated`.
 */
export async function listAll<T>(api: { call: Call }, path: string): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; ; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const { json, status, total } = await api.call<T[]>("GET", `${path}${sep}per_page=200&page=${page}`);
    if (status === 404 || !Array.isArray(json) || !json.length) return out;
    out.push(...json);
    if (total !== undefined && out.length >= total) return out;
  }
}
