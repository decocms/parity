import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import {
  type Call,
  listAll,
  nuvemshopClient,
  nuvemshopTarget,
  resolveStore,
} from "../src/nuvemshop.ts";
import type { Fetch } from "../src/vtex.ts";

const TOKEN = "tok-secret-123";

/** Scripted fetch: each call takes the next response (or throws it). Clock advances only by sleeps. */
function scripted(responses: (Response | Error | (() => Response))[]) {
  const seen: { method: string; url: string; headers: Record<string, string> }[] = [];
  let t = 0;
  const sleeps: number[] = [];
  const f: Fetch = async (url, init) => {
    seen.push({
      method: String(init?.method),
      url,
      headers: init?.headers as Record<string, string>,
    });
    const r = responses.shift();
    if (!r) throw new Error("script exhausted");
    if (r instanceof Error) throw r;
    return typeof r === "function" ? r() : r;
  };
  const client = (rate = 4) =>
    nuvemshopClient({
      storeId: "S1",
      token: TOKEN,
      rate,
      userAgent: "ua",
      fetch: f,
      now: () => t,
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
    });
  return { seen, sleeps, client };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

describe("nuvemshopClient", () => {
  it("authenticates with `Authentication: bearer`, not `Authorization`", async () => {
    const s = scripted([json([])]);
    await s.client().call("GET", "/products");
    expect(s.seen[0]!.url).toBe("https://api.nuvemshop.com.br/v1/S1/products");
    expect(s.seen[0]!.headers.Authentication).toBe(`bearer ${TOKEN}`);
    expect(s.seen[0]!.headers).not.toHaveProperty("Authorization");
  });

  it("never retries a POST that got a 5xx, and the error carries no token", async () => {
    const s = scripted([json({ msg: "upstream" }, 502), json({ id: 1 })]);
    const err = await s
      .client()
      .call("POST", "/products", { a: 1 })
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/HTTP 502/);
    expect((err as Error).message).not.toContain(TOKEN);
    expect(s.seen).toHaveLength(1);
  });

  it("never retries a POST whose connection dropped", async () => {
    const s = scripted([new Error("socket hang up"), json({ id: 1 })]);
    await expect(s.client().call("POST", "/products", {})).rejects.toThrow(/socket hang up/);
    expect(s.seen).toHaveLength(1);
  });

  it("retries a GET on 5xx and on a dropped connection", async () => {
    const s = scripted([json({}, 503), new Error("reset"), json([{ id: 1 }])]);
    const r = await s.client().call("GET", "/products");
    expect(r.json).toEqual([{ id: 1 }]);
    expect(s.seen).toHaveLength(3);
  });

  it("retries a 429 for any method, honouring retry-after", async () => {
    const s = scripted([json({}, 429, { "retry-after": "3" }), json({ id: 9 }, 201)]);
    const c = s.client();
    expect((await c.call("POST", "/products", {})).json).toEqual({ id: 9 });
    expect(s.sleeps).toContain(3100);
    expect(c.stats.r429).toBe(1);
  });

  it("returns a 404 as a value and throws on other 4xx", async () => {
    const s = scripted([json({ description: "Last page is 0" }, 404), json({ src: ["bad"] }, 422)]);
    const c = s.client();
    expect((await c.call("GET", "/products?page=9")).status).toBe(404);
    await expect(c.call("POST", "/products", {})).rejects.toThrow(/HTTP 422/);
  });

  it("spaces requests at the configured rate, 1/s once the bucket runs low, and sleeps at the edge", async () => {
    const low = { "x-rate-limit-remaining": "40" };
    const edge = { "x-rate-limit-remaining": "2", "x-rate-limit-reset": "5000" };
    const healthy = { "x-rate-limit-remaining": "300" };
    const s = scripted([json([], 200, low), json([], 200, healthy), json([], 200, edge)]);
    const c = s.client(4);
    await c.call("GET", "/a"); // first request: no wait
    await c.call("GET", "/b"); // after a low reading: 1 req/s
    await c.call("GET", "/c"); // healthy again: 4 req/s, then the edge reading sleeps until reset
    expect(s.sleeps).toEqual([1000, 250, 5000]);
    expect(c.stats.throttleSleeps).toBe(1);
  });
});

describe("listAll", () => {
  const rows = Array.from({ length: 45 }, (_, i) => ({ id: i }));
  const pageOf = (path: string) => Number(new URL(path, "http://x").searchParams.get("page"));

  it("keeps paging when the server caps per_page below 200 (the 30-row default)", async () => {
    const paths: string[] = [];
    const call: Call = async (_m, path) => {
      paths.push(path);
      const p = pageOf(path);
      return { status: 200, json: rows.slice((p - 1) * 30, p * 30), total: 45 };
    };
    expect(await listAll(call, "/products/1/variants")).toHaveLength(45);
    expect(paths).toEqual([
      "/products/1/variants?per_page=200&page=1",
      "/products/1/variants?per_page=200&page=2",
    ]);
  });

  it("without x-total-count, pages until an empty or 404 page", async () => {
    const call: Call = async (_m, path) => {
      const p = pageOf(path);
      return { status: p > 2 ? 404 : 200, json: rows.slice((p - 1) * 30, p * 30) };
    };
    expect(await listAll(call, "/products?fields=id")).toHaveLength(45);
  });

  it("the target pages variants and images instead of a bare GET", async () => {
    const paths: string[] = [];
    const call: Call = async (_m, path) => {
      paths.push(path);
      return { status: 200, json: [], total: 0 };
    };
    const t = nuvemshopTarget(call, "S1", "pt");
    await t.listVariants(7);
    await t.listImages(7);
    expect(paths).toEqual([
      "/products/7/variants?per_page=200&page=1",
      "/products/7/images?per_page=200&page=1",
    ]);
  });

  it("findProductByHandle wants an exact handle match", async () => {
    const call: Call = async () => ({
      status: 200,
      json: [
        { id: 1, handle: { pt: "tee-2" } },
        { id: 2, handle: { pt: "tee" } },
      ],
    });
    expect((await nuvemshopTarget(call, "S1", "pt").findProductByHandle("tee"))?.id).toBe(2);
  });
});

describe("resolveStore", () => {
  const env = { NUVEMSHOP_STORE_ID: "42", NUVEMSHOP_ADMIN_TOKEN: TOKEN };
  const cfg = parseConfig({});

  it("reads without --store", () => {
    expect(resolveStore(cfg, { write: false }, env)).toEqual({ storeId: "42", token: TOKEN });
  });

  it("writing needs --store typed out and equal to the configured store", () => {
    expect(() => resolveStore(cfg, { write: true }, env)).toThrow(/needs --store 42/);
    expect(() => resolveStore(cfg, { write: true, store: "43" }, env)).toThrow(/does not match/);
    expect(resolveStore(cfg, { write: true, store: "42" }, env).storeId).toBe("42");
  });

  it("refuses when env and config disagree, when nothing names a store, and without a token", () => {
    expect(() =>
      resolveStore(parseConfig({ target: { storeId: "7" } }), { write: false }, env),
    ).toThrow(/disagree/);
    expect(() => resolveStore(cfg, { write: false }, {})).toThrow(/no target store/);
    expect(() => resolveStore(cfg, { write: false }, { NUVEMSHOP_STORE_ID: "42" })).toThrow(
      /NUVEMSHOP_ADMIN_TOKEN/,
    );
  });

  it("takes the store from config when the env has none", () => {
    const c = parseConfig({ target: { storeId: "7" } });
    expect(
      resolveStore(c, { write: true, store: "7" }, { NUVEMSHOP_ADMIN_TOKEN: TOKEN }).storeId,
    ).toBe("7");
  });
});
