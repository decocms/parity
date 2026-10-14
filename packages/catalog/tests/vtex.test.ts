import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import type { VtexProduct } from "../src/types.ts";
import { type Fetch, vtexSource } from "../src/vtex.ts";
import { HOST, item, product } from "./fixtures/vtex.ts";

const cfg = (extra: Record<string, unknown> = {}) =>
  parseConfig({ source: { host: HOST, ...extra } }).source;

/** Serves `/products/search` from `all` honouring _from/_to; `pages` maps other paths to bodies. */
function fakeVtex(
  all: VtexProduct[],
  pages: Record<string, string> = {},
  opts: { total?: boolean } = {},
) {
  const calls: string[] = [];
  const f: Fetch = async (url) => {
    const u = new URL(url);
    calls.push(decodeURI(u.pathname + u.search));
    if (u.pathname.endsWith("/products/search")) {
      const from = Number(u.searchParams.get("_from"));
      const to = Number(u.searchParams.get("_to"));
      const body = all.slice(from, to + 1);
      const headers = opts.total ? { resources: `${from}-${to}/${all.length}` } : undefined;
      return new Response(JSON.stringify(body), { status: 206, headers });
    }
    const page = pages[u.pathname];
    return page === undefined ? new Response("nope", { status: 404 }) : new Response(page);
  };
  return { calls, fetch: f };
}

const many = (n: number, avail = (_i: number) => true) =>
  Array.from({ length: n }, (_, i) =>
    product({
      id: `p${i}`,
      slug: `s${i}`,
      items: [item({ id: `i${i}`, price: [10, 10, avail(i) ? 1 : 0] })],
    }),
  );

const tmp = () => mkdtempSync(join(tmpdir(), "catalog-vtex-"));
const noSleep = async () => {};

describe("vtexSource paging", () => {
  it("pages siblings past 50 until a short page", async () => {
    const v = fakeVtex(many(120));
    const src = vtexSource({ config: cfg(), cacheDir: tmp(), fetch: v.fetch, sleep: noSleep });
    const got = await src.siblings("1234567");
    expect(got).toHaveLength(120);
    expect(v.calls).toEqual([
      "/api/catalog_system/pub/products/search?fq=alternateIds_RefId:1234567*&_from=0&_to=49",
      "/api/catalog_system/pub/products/search?fq=alternateIds_RefId:1234567*&_from=50&_to=99",
      "/api/catalog_system/pub/products/search?fq=alternateIds_RefId:1234567*&_from=100&_to=149",
    ]);
  });

  it("stops at the `resources` total without an extra empty call", async () => {
    const v = fakeVtex(many(100), {}, { total: true });
    const src = vtexSource({ config: cfg(), cacheDir: tmp(), fetch: v.fetch, sleep: noSleep });
    expect(await src.siblings("x")).toHaveLength(100);
    expect(v.calls).toHaveLength(2);
  });

  it("listProducts asks for the full id chain, the availability fq, and no more than max", async () => {
    const v = fakeVtex(many(80));
    const src = vtexSource({
      config: cfg({ salesChannel: "2" }),
      cacheDir: tmp(),
      fetch: v.fetch,
      sleep: noSleep,
    });
    expect(await src.listProducts([1, 2], { max: 60, onlyAvailable: true })).toHaveLength(60);
    expect(v.calls).toEqual([
      "/api/catalog_system/pub/products/search?fq=C:/1/2/&fq=isAvailablePerSalesChannel_2:1&_from=0&_to=49",
      "/api/catalog_system/pub/products/search?fq=C:/1/2/&fq=isAvailablePerSalesChannel_2:1&_from=50&_to=59",
    ]);
  });
});

describe("vtexSource cache", () => {
  it("serves from cache within the TTL, refetches after it and with refresh", async () => {
    const v = fakeVtex([], { "/api/catalog_system/pub/category/tree/4": "[]" });
    const dir = tmp();
    let t = 0;
    const mk = (refresh = false) =>
      vtexSource({
        config: cfg({ cacheTtlHours: 1 }),
        cacheDir: dir,
        fetch: v.fetch,
        sleep: noSleep,
        now: () => t,
        refresh,
      });
    await mk().listCategories();
    await mk().listCategories();
    expect(v.calls).toHaveLength(1);
    t = 3_600_001;
    await mk().listCategories();
    expect(v.calls).toHaveLength(2);
    await mk(true).listCategories();
    expect(v.calls).toHaveLength(3);
  });
});

describe("vtexSource retries", () => {
  it("retries 5xx and network errors with backoff, then succeeds", async () => {
    let n = 0;
    const waits: number[] = [];
    const f: Fetch = async () => {
      n++;
      if (n === 1) throw new Error("socket hang up");
      if (n === 2) return new Response("", { status: 503 });
      return new Response("[]");
    };
    const src = vtexSource({
      config: cfg(),
      cacheDir: tmp(),
      fetch: f,
      sleep: async (ms) => void waits.push(ms),
    });
    expect(await src.listCategories()).toEqual([]);
    expect(waits).toEqual([1000, 2000]);
  });

  it("does not retry a 404", async () => {
    let n = 0;
    const f: Fetch = async () => {
      n++;
      return new Response("", { status: 404 });
    };
    const src = vtexSource({ config: cfg(), cacheDir: tmp(), fetch: f, sleep: noSleep });
    await expect(src.listCategories()).rejects.toThrow(/HTTP 404/);
    expect(n).toBe(1);
  });

  it("refuses to start without a source host", () => {
    expect(() => vtexSource({ config: parseConfig({}).source, cacheDir: tmp() })).toThrow(
      /source.host/,
    );
  });
});

describe("vtexSource collections", () => {
  const state = (id: string) =>
    `<html><title>Shop | Summer Sale FastStore PLP</title><script>{"collection":{"meta":{"selectedFacets":[{"key":"productclusterids","value":"${id}"}]}}}</script></html>`;

  it("discovers linked + extra collections, pages past 50 until enough available, available first", async () => {
    // 60 products, only the last 10 available: they sit past the first page.
    const all = many(60, (i) => i >= 50);
    const v = fakeVtex(all, {
      "/": '<a href="/colecao-summer">x</a><a href="/colecao-summer">dup</a>',
      "/colecao-summer": state("77"),
      "/extra": "<html>no state here</html>",
    });
    const src = vtexSource({
      config: cfg({ collections: { extraPaths: ["extra"] } }),
      cacheDir: tmp(),
      fetch: v.fetch,
      sleep: noSleep,
    });
    const r = await src.collections(5);
    expect(r.collections).toEqual([
      { path: "colecao-summer", name: "Shop Summer Sale", clusterId: "77", products: 5 },
    ]);
    expect(r.skipped).toEqual(["extra"]);
    expect(r.products.get("colecao-summer")!.map((p) => p.productId)).toEqual([
      "p50",
      "p51",
      "p52",
      "p53",
      "p54",
    ]);
    expect(
      v.calls.filter((c) => c.includes("productClusterIds:77&O=OrderByTopSaleDESC")),
    ).toHaveLength(2);
  });
});
