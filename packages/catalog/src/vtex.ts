/**
 * The VTEX source: public catalog endpoints only (no auth), read politely — at most 3 requests in
 * flight, 429/5xx retried with backoff, every response cached on disk so a re-run of extract does not
 * crawl the store again.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import type { Collection, Source, VtexProduct } from "./types.ts";
import { hash, readJson, sleep as realSleep, write } from "./util.ts";

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** VTEX serves at most 50 products per search call, and no `_from` past 2500. */
const PAGE = 50;
const MAX_FROM = 2500;

export const isAvailable = (p: VtexProduct) =>
  p.items?.some((i) => i.sellers?.some((s) => (s.commertialOffer?.AvailableQuantity ?? 0) > 0)) ??
  false;

type Cached = { fetchedAt: number; text: string; total?: number };

export type VtexSourceOptions = {
  config: Config["source"];
  cacheDir: string;
  /** Ignore the cache (still writes it). */
  refresh?: boolean;
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (msg: string) => void;
};

export function vtexSource(o: VtexSourceOptions): Source & { requests: () => number } {
  const cfg = o.config;
  if (!cfg.host) throw new Error("source.host is not set (catalog.config.json or --source-host)");
  const host = cfg.host.replace(/\/$/, "");
  const doFetch = o.fetch ?? fetch;
  const sleep = o.sleep ?? realSleep;
  const now = o.now ?? Date.now;
  const log = o.log ?? ((m: string) => console.error(m));
  const ttl = cfg.cacheTtlHours * 3_600_000;
  let inflight = 0;
  let requests = 0;

  async function get(path: string): Promise<Cached> {
    const file = join(o.cacheDir, `${hash(`${host}${path}`)}.json`);
    if (!o.refresh && existsSync(file)) {
      const c = readJson<Partial<Cached>>(file);
      // Entries without a timestamp predate the TTL and count as stale.
      if (
        typeof c.text === "string" &&
        typeof c.fetchedAt === "number" &&
        now() - c.fetchedAt < ttl
      )
        return c as Cached;
    }
    while (inflight >= 3) await sleep(50);
    inflight++;
    try {
      for (let i = 0; ; i++) {
        requests++;
        const r = await doFetch(host + encodeURI(path), {
          headers: { "User-Agent": cfg.userAgent },
        }).catch((e: Error) => ({ status: 0, error: e }) as const);
        if (!("ok" in r) || r.status === 429 || r.status >= 500) {
          if (i >= 4)
            throw new Error(`VTEX ${path}: ${"error" in r ? r.error.message : `HTTP ${r.status}`}`);
          await sleep(1000 * 2 ** i);
          continue;
        }
        // 206 is how the search API says "here is a slice of a larger result".
        if (!r.ok && r.status !== 206) throw new Error(`VTEX ${path}: HTTP ${r.status}`);
        const total = Number(r.headers.get("resources")?.split("/")[1]) || undefined;
        const out: Cached = { fetchedAt: now(), text: await r.text(), total };
        write(file, out);
        return out;
      }
    } finally {
      inflight--;
    }
  }

  /**
   * Page a search until the result is exhausted, `max` is reached or `enough` says stop. Paging is
   * the fix for the 50-product ceiling a single call has: a model with 60 colour products, or a
   * collection whose available products sit past the first page, lost the rest silently.
   */
  async function searchAll(
    query: string,
    max: number,
    enough: (found: VtexProduct[]) => boolean = () => false,
  ): Promise<VtexProduct[]> {
    const found = new Map<string, VtexProduct>();
    for (let from = 0; found.size < max && from < MAX_FROM; from += PAGE) {
      const to = Math.min(from + PAGE - 1, from + (max - found.size) - 1);
      const { text, total } = await get(
        `/api/catalog_system/pub/products/search?${query}&_from=${from}&_to=${to}`,
      );
      const page = JSON.parse(text) as VtexProduct[];
      for (const p of page) if (!found.has(p.productId)) found.set(p.productId, p);
      if (page.length < to - from + 1) break;
      if (total !== undefined && from + page.length >= total) break;
      if (enough([...found.values()])) break;
      if (from + PAGE >= MAX_FROM) log(`vtex: search capped at ${MAX_FROM} results: ${query}`);
    }
    return [...found.values()];
  }

  const availabilityFq = `&fq=isAvailablePerSalesChannel_${cfg.salesChannel}:1`;
  const col = cfg.collections;

  return {
    requests: () => requests,

    async listCategories() {
      return JSON.parse((await get(`/api/catalog_system/pub/category/tree/${cfg.treeDepth}`)).text);
    },

    // The full id chain is required: `C:/<leaf id>/` alone matches nothing for a subcategory.
    listProducts: (chain, { max, onlyAvailable }) =>
      searchAll(`fq=C:/${chain.join("/")}/${onlyAvailable ? availabilityFq : ""}`, max),

    siblings: (style) => searchAll(`fq=alternateIds_RefId:${style}*`, MAX_FROM),

    async collections(perCollection) {
      const home = (await get(col.discoveryPath)).text;
      const link = new RegExp(col.linkPattern, "g");
      const paths = [
        ...new Set([...home.matchAll(link)].map((m) => m[1]!).concat(col.extraPaths)),
      ].sort();
      const collections: Collection[] = [];
      const skipped: string[] = [];
      const products = new Map<string, VtexProduct[]>();
      for (const path of paths) {
        const page = await get(`/${path}`).catch(() => undefined);
        const clusterId = page && new RegExp(col.clusterIdPattern).exec(page.text)?.[1];
        if (!page || !clusterId) {
          skipped.push(path);
          continue;
        }
        // Availability filters break cluster searches (500), so page until enough available products
        // turned up and sort them first here instead.
        const list = await searchAll(
          `fq=productClusterIds:${clusterId}&O=${col.sort}`,
          MAX_FROM,
          (f) => f.filter(isAvailable).length >= perCollection,
        ).catch((e: Error) => {
          log(`vtex: collection ${path}: ${e.message}`);
          return [];
        });
        const picked = [...list.filter(isAvailable), ...list.filter((p) => !isAvailable(p))].slice(
          0,
          perCollection,
        );
        if (!picked.length) {
          skipped.push(path);
          continue;
        }
        const title = /<title[^>]*>([^<]*)/
          .exec(page.text)?.[1]
          ?.replace(/\s*\|\s*/g, " ")
          .replace(/&amp;/g, "&")
          .replace(new RegExp(col.titleSuffix, "i"), "")
          .trim();
        products.set(path, picked);
        collections.push({ path, name: title || path, clusterId, products: picked.length });
      }
      return { collections, skipped, products };
    },
  };
}
