/**
 * The Nuvemshop target: Admin API client (rate-limited, POST never retried) and the `Target` built
 * on it. Traps it encodes, each of which cost a run:
 * - the auth header is `Authentication: bearer <token>`, not `Authorization`;
 * - list endpoints page at 30 by default and cap `per_page` at 200 — `/products/:id/variants` read
 *   without paging made every variant past the 30th look missing, and re-POSTing them failed with
 *   "Variants cannot be repeated";
 * - throughput is ~4 req/s per store, signalled through `x-rate-limit-*`.
 */

import type { Config } from "./config.ts";
import type { Target, TargetCategory, TargetImage, TargetProduct, TargetVariant } from "./types.ts";
import { sleep as realSleep } from "./util.ts";
import type { Fetch } from "./vtex.ts";

type CallResult = { status: number; json: unknown; total?: number };
export type Call = (method: string, path: string, body?: unknown) => Promise<CallResult>;

export type ClientOptions = {
  storeId: string;
  token: string;
  /** Requests per second while the bucket is healthy. */
  rate: number;
  userAgent: string;
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export type ClientStats = { requests: number; r429: number; throttleSleeps: number };

const API = "https://api.nuvemshop.com.br/v1";

/**
 * Serialised Admin client. 404 comes back as a value (lookups expect it); other non-2xx throw. The
 * error carries the response body, never the request headers — the token must not reach a log.
 */
export function nuvemshopClient(o: ClientOptions): { call: Call; stats: ClientStats } {
  const doFetch = o.fetch ?? fetch;
  const sleep = o.sleep ?? realSleep;
  const now = o.now ?? Date.now;
  const base = `${API}/${o.storeId}`;
  const stats: ClientStats = { requests: 0, r429: 0, throttleSleeps: 0 };
  let last = Number.NEGATIVE_INFINITY;
  let remainingSeen = Number.POSITIVE_INFINITY;

  const call: Call = async (method, path, body) => {
    for (let i = 0; ; i++) {
      // Reserve the next slot synchronously so concurrent workers stay spaced; drop to 1 req/s once
      // the bucket runs low instead of running into 429s.
      last = Math.max(now(), last + 1000 / (remainingSeen > 50 ? o.rate : 1));
      const wait = last - now();
      if (wait > 0) await sleep(wait);
      stats.requests++;
      const r = await doFetch(base + path, {
        method,
        headers: {
          Authentication: `bearer ${o.token}`,
          "User-Agent": o.userAgent,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(240_000),
      }).catch((e: Error) => e);
      // A POST is never retried: a 5xx or a dropped connection may still have created the product
      // (image downloads make creates slow), and a blind retry makes a duplicate. The caller looks
      // it up by handle instead. A 429 was not processed, so it is safe to retry for any method.
      const retry =
        r instanceof Error
          ? method !== "POST"
          : r.status === 429 || (r.status >= 502 && method !== "POST");
      if (retry) {
        if (r instanceof Response && r.status === 429) stats.r429++;
        if (i >= 6)
          throw new Error(
            `${method} ${path}: ${r instanceof Error ? r.message : `HTTP ${r.status}`} after retries`,
          );
        const ra =
          r instanceof Response
            ? Number(r.headers.get("retry-after")) * 1000 ||
              Number(r.headers.get("x-rate-limit-reset"))
            : 0;
        await sleep((ra || 1000 * 2 ** i) + 100);
        continue;
      }
      if (r instanceof Error) throw new Error(`${method} ${path}: ${r.message}`);
      const remaining = Number(r.headers.get("x-rate-limit-remaining"));
      if (r.headers.has("x-rate-limit-remaining") && !Number.isNaN(remaining)) {
        remainingSeen = remaining;
        if (remaining <= 2) {
          stats.throttleSleeps++;
          await sleep(Number(r.headers.get("x-rate-limit-reset")) || 1000);
        }
      }
      const text = await r.text();
      let json: unknown = text;
      try {
        json = JSON.parse(text);
      } catch {}
      if (!r.ok && r.status !== 404) {
        const detail =
          typeof json === "string" ? json.slice(0, 200) : JSON.stringify(json).slice(0, 300);
        throw Object.assign(new Error(`${method} ${path}: HTTP ${r.status} ${detail}`), {
          status: r.status,
        });
      }
      return { status: r.status, json, total: Number(r.headers.get("x-total-count")) || undefined };
    }
  };
  return { call, stats };
}

/**
 * Every row of a list endpoint. Stops at `x-total-count` or an empty/404 page — never on a short
 * page, because the server may cap `per_page` below what was asked.
 */
export async function listAll<T>(call: Call, path: string): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; ; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const { json, status, total } = await call("GET", `${path}${sep}per_page=200&page=${page}`);
    if (status === 404 || !Array.isArray(json) || !json.length) return out;
    out.push(...(json as T[]));
    if (total !== undefined && out.length >= total) return out;
  }
}

export function nuvemshopTarget(call: Call, storeId: string, locale: string): Target {
  const json = async <T>(method: string, path: string, body?: unknown) =>
    (await call(method, path, body)).json as T;
  const ok = async (method: string, path: string, body?: unknown) => {
    await call(method, path, body);
  };
  return {
    storeId,
    listCategories: () => listAll<TargetCategory>(call, "/categories"),
    createCategory: (b) => json("POST", "/categories", b),
    updateCategory: (id, b) => ok("PUT", `/categories/${id}`, b),
    deleteCategory: (id) => ok("DELETE", `/categories/${id}`),
    async findProductByHandle(handle) {
      const { status, json: rows } = await call(
        "GET",
        `/products?handle=${encodeURIComponent(handle)}&fields=id,handle,tags`,
      );
      if (status !== 200 || !Array.isArray(rows)) return undefined;
      return (rows as TargetProduct[]).find((x) => x.handle?.[locale] === handle);
    },
    listProducts: () => listAll<TargetProduct>(call, "/products?fields=id,handle"),
    getProduct: (id) => json("GET", `/products/${id}`),
    createProduct: (b) => json("POST", "/products", b),
    updateProduct: (id, b) => ok("PUT", `/products/${id}`, b),
    deleteProduct: (id) => ok("DELETE", `/products/${id}`),
    listVariants: (id) => listAll<TargetVariant>(call, `/products/${id}/variants`),
    createVariant: (id, b) => json("POST", `/products/${id}/variants`, b),
    updateVariant: (pid, id, b) => ok("PUT", `/products/${pid}/variants/${id}`, b),
    patchVariants: (id, rows) => ok("PATCH", `/products/${id}/variants`, rows),
    listImages: (id) => listAll<TargetImage>(call, `/products/${id}/images`),
    createImage: (id, b) => json("POST", `/products/${id}/images`, b),
    updateImage: (pid, id, b) => ok("PUT", `/products/${pid}/images/${id}`, b),
    deleteImage: (pid, id) => ok("DELETE", `/products/${pid}/images/${id}`),
    async countProducts(categoryId) {
      const r = await call("GET", `/products?category_id=${categoryId}&per_page=1&fields=id`);
      return r.status === 404 ? 0 : (r.total ?? 0);
    },
  };
}

/**
 * Which store a command talks to, and whether it may write. Replaces a hard-coded allowlist: the
 * expected store comes from NUVEMSHOP_STORE_ID or `target.storeId`, and a write additionally needs
 * `--store` naming that same id — a stale env var or a copied config cannot point a load at the
 * wrong store on its own. The token only ever comes from the environment.
 */
export function resolveStore(
  config: Config,
  opts: { store?: string; write: boolean },
  env: NodeJS.ProcessEnv = process.env,
): { storeId: string; token: string } {
  const fromEnv = env.NUVEMSHOP_STORE_ID?.trim() || undefined;
  const fromConfig = config.target.storeId;
  if (fromEnv && fromConfig && fromEnv !== fromConfig)
    throw new Error(
      `NUVEMSHOP_STORE_ID (${fromEnv}) and target.storeId (${fromConfig}) disagree; fix one`,
    );
  const expected = fromEnv ?? fromConfig;
  if (!expected) throw new Error("no target store: set NUVEMSHOP_STORE_ID or target.storeId");
  if (opts.write && opts.store !== expected)
    throw new Error(
      opts.store
        ? `--store ${opts.store} does not match the configured store ${expected}`
        : `writing to the store needs --store ${expected} (the configured store, typed out)`,
    );
  if (!opts.write && opts.store && opts.store !== expected)
    throw new Error(`--store ${opts.store} does not match the configured store ${expected}`);
  const token = env.NUVEMSHOP_ADMIN_TOKEN;
  if (!token) throw new Error("NUVEMSHOP_ADMIN_TOKEN is not set");
  return { storeId: expected, token };
}
