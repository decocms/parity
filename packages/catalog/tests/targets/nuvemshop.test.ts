import { describe, expect, it } from "vitest";
import type { Call } from "../../src/engine/http.ts";
import type { Divergence } from "../../src/model.ts";
import { type StoreCategory, listAll } from "../../src/targets/nuvemshop/client.ts";
import { photoId, syncImages } from "../../src/targets/nuvemshop/images.ts";
import { hashes, planCategories, toPayload } from "../../src/targets/nuvemshop/map.ts";
import { category, product } from "../helpers/memory.ts";

describe("toPayload", () => {
  const div: Divergence[] = [];
  const p = product("x", {
    variants: [
      { sku: "s1", optionValues: ["Preto", "P"], price: 80, listPrice: 100, stock: null, image: "a.jpg" },
      { sku: "s2", optionValues: ["Preto", "M"], price: 100, listPrice: 100, stock: 0, image: "z.jpg" },
    ],
    images: [{ src: "a.jpg" }, { src: "b.jpg" }, { src: "c.jpg" }],
  });
  const out = toPayload(p, 2, (d) => div.push(d));

  it("maps a sale to price=from, promotional=paid; a regular price to (price, null)", () => {
    expect(out.variants.map((v) => [v.price, v.promotional_price])).toEqual([
      ["100.00", "80.00"],
      ["100.00", null],
    ]);
  });

  it("stock: null = no tracking, 0 = tracked and sold out", () => {
    expect(out.variants.map((v) => [v.stock_management, v.stock])).toEqual([
      [false, null],
      [true, 0],
    ]);
  });

  it("caps images, records it, and unlinks a variant whose image was cut", () => {
    expect(out.images).toEqual([
      { src: "a.jpg", position: 1 },
      { src: "b.jpg", position: 2 },
    ]);
    expect(div.map((d) => d.kind)).toContain("images-capped");
    expect(out.variants.map((v) => v.imageSrc)).toEqual(["a.jpg", null]);
  });

  it("truncates to Nuvemshop's 3 attributes and dedupes the variants that collapse", () => {
    const d: Divergence[] = [];
    const wide = product("w", {
      options: ["A", "B", "C", "D"],
      variants: [
        { sku: "1", optionValues: ["a", "b", "c", "d1"], price: 1, listPrice: 1, stock: null, image: null },
        { sku: "2", optionValues: ["a", "b", "c", "d2"], price: 1, listPrice: 1, stock: null, image: null },
      ],
    });
    const r = toPayload(wide, 10, (x) => d.push(x));
    expect(r.attributes).toHaveLength(3);
    expect(r.variants).toHaveLength(1);
    expect(d.map((x) => x.kind)).toContain("options-truncated");
  });
});

describe("hashes", () => {
  const base = toPayload(product("x"), 10, () => {});
  it("a price change moves only the commerce hash", () => {
    const cheaper = { ...base, variants: base.variants.map((v) => ({ ...v, promotional_price: "50.00" })) };
    expect(hashes(cheaper).hash).toBe(hashes(base).hash);
    expect(hashes(cheaper).commerceHash).not.toBe(hashes(base).commerceHash);
  });
  it("a content change moves the content hash", () => {
    expect(hashes({ ...base, name: { pt: "other" } }).hash).not.toBe(hashes(base).hash);
  });
});

const store = (id: number, handle: string, name: string, parent: number | null = null): StoreCategory => ({
  id,
  handle: { pt: handle },
  name: { pt: name },
  parent,
});

describe("planCategories", () => {
  it("an empty store keeps every handle", () => {
    // false positive guard: no collision → no renamed path
    const r = planCategories([category("brand"), category("brand/men")], []);
    expect(r.map((c) => [c.effPath, c.id])).toEqual([
      ["brand", undefined],
      ["brand/men", undefined],
    ]);
  });

  it("a handle taken elsewhere in the store becomes <parent>-<handle>", () => {
    const r = planCategories([category("brand"), category("brand/men")], [store(1, "men", "Men (other tree)")]);
    expect(r[1]).toMatchObject({ path: "brand/men", effPath: "brand/brand-men" });
  });

  it("a category from an earlier run is reused by parent + name", () => {
    const r = planCategories(
      [category("brand"), category("brand/men")],
      [store(1, "brand", "brand"), store(2, "brand-men", "men", 1), store(3, "men", "Men (other tree)")],
    );
    expect(r.map((c) => [c.effPath, c.id])).toEqual([
      ["brand", 1],
      ["brand/brand-men", 2],
    ]);
  });
});

/** A list endpoint serving `rows` in pages of `pageSize`, whatever per_page asked for. */
const endpoint = (rows: number[], pageSize: number, withTotal = true) => {
  const calls: string[] = [];
  const call = (async (_m: string, path: string) => {
    calls.push(path);
    const page = Number(/[?&]page=(\d+)/.exec(path)?.[1]);
    return { status: 200, json: rows.slice((page - 1) * pageSize, page * pageSize), total: withTotal ? rows.length : undefined };
  }) as Call;
  return { calls, api: { call } };
};
const rows = Array.from({ length: 75 }, (_, i) => i);

describe("listAll", () => {
  it("keeps paging past a short page until the total is reached", async () => {
    // pages of 30 (the sub-resource default) while 200 was asked: the first page is short, not last
    const e = endpoint(rows, 30);
    expect(await listAll(e.api, "/products/1/variants")).toEqual(rows);
    expect(e.calls).toHaveLength(3);
  });
  it("without a total, stops on the empty page", async () => {
    const e = endpoint(rows, 30, false);
    expect(await listAll(e.api, "/x")).toEqual(rows);
    expect(e.calls).toHaveLength(4);
  });
  it("an empty endpoint is one call, no rows", async () => {
    const e = endpoint([], 30);
    expect(await listAll(e.api, "/x?fields=id")).toEqual([]);
    expect(e.calls).toEqual(["/x?fields=id&per_page=200&page=1"]);
  });
});

const cdn = (f: string) =>
  `//dcdn-us.mitiendanube.com/stores/000/000/001/products/${f}-8b608c72c25086292717914248605476-1024-1024.webp`;

describe("images", () => {
  it("photoId gives source and store srcs one key", () => {
    expect(photoId(cdn("0098724054_01"))).toBe("0098724054_01");
    expect(photoId("https://x.vteximg.com.br/arquivos/ids/1/0098724054_01.jpg")).toBe("0098724054_01");
  });

  const mock = (have: string[], failOn?: string, dead = false) => {
    const calls: string[] = [];
    const call = (async (m: string, path: string, body?: { src: string }) => {
      calls.push(`${m} ${path}`);
      const first = path.endsWith("&page=1");
      if (m === "GET" && path.includes("/images"))
        return first
          ? { status: 200, json: have.map((s, i) => ({ id: i + 1, src: s, position: i + 1 })), total: have.length }
          : { status: 200, json: [] };
      if (m === "GET") return { status: 200, json: first ? [{ id: 7, sku: "S" }] : [] };
      if (m === "POST" && failOn && body?.src.includes(failOn)) throw new Error(dead ? "Remote image not found: x" : "HTTP 500");
      return { status: 200, json: { id: 99 } };
    }) as Call;
    return { calls, api: { call } };
  };
  const want = ["A_01", "A_02"].map((f) => ({ src: `https://x.vteximg.com.br/arquivos/ids/1/${f}.jpg` }));
  const writes = (calls: string[]) => calls.filter((c) => !c.startsWith("GET"));

  it("same gallery → no writes", async () => {
    const m = mock([cdn("A_01"), cdn("A_02")]);
    await syncImages(m.api, 5, want, []);
    expect(writes(m.calls)).toEqual([]);
    expect(m.calls.length).toBeGreaterThan(0);
  });
  it("failed upload → old gallery untouched", async () => {
    const m = mock([cdn("OLD_01"), cdn("A_01")], "A_02");
    await expect(syncImages(m.api, 5, want, [])).rejects.toThrow(/500/);
    expect(m.calls.some((c) => c.startsWith("DELETE"))).toBe(false);
  });
  it("uploads first, deletes stale after", async () => {
    const m = mock([cdn("OLD_01"), cdn("A_01")]);
    await syncImages(m.api, 5, want, []);
    expect(m.calls.filter((c) => c.startsWith("POST") || c.startsWith("DELETE"))).toEqual([
      "POST /products/5/images",
      "DELETE /products/5/images/1",
    ]);
  });
  it("same files in the wrong order → only position PUTs", async () => {
    const m = mock([cdn("A_02"), cdn("A_01")]);
    await syncImages(m.api, 5, want, []);
    expect(writes(m.calls)).toEqual(["PUT /products/5/images/2", "PUT /products/5/images/1"]);
  });
  it("an image dead on the source CDN is skipped, nothing deleted", async () => {
    const m = mock([cdn("A_01")], "A_02", true);
    await syncImages(m.api, 5, want, []);
    expect(m.calls.some((c) => c.startsWith("DELETE"))).toBe(false);
  });
});
