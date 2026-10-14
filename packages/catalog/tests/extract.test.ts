import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import { extract, resolveScope } from "../src/extract.ts";
import type { Source, SourceCategories, VtexProduct } from "../src/types.ts";
import { readJson, readJsonl } from "../src/util.ts";
import { fakeTarget } from "./fixtures/target.ts";
import { item, product, tree } from "./fixtures/vtex.ts";

const config = parseConfig({ source: { host: "https://shop.example.test" } });
const GROUP = "Grupo de Produtos Similares";
const opts = { scope: "men/tees", limit: 300, perCategory: 2, maxProducts: 100, perCollection: 5 };

const tee = (id: string, style: string, available = true) =>
  product({
    id,
    slug: `tee-${id}`,
    [GROUP]: [style],
    items: [item({ id, price: [10, 10, available ? 1 : 0] })],
  });

/** In-memory source: products per leaf id, siblings per style. */
function fakeSource(
  byLeaf: Record<number, VtexProduct[]>,
  sibs: Record<string, VtexProduct[]> = {},
) {
  const calls: string[] = [];
  const source: Source = {
    listCategories: async () => tree,
    listProducts: async (chain, { max, onlyAvailable }) => {
      calls.push(`list ${chain.join("/")} ${max} ${onlyAvailable ? "avail" : "any"}`);
      const all = byLeaf[chain[chain.length - 1]!] ?? [];
      return (
        onlyAvailable
          ? all.filter((p) => p.items[0]!.sellers![0]!.commertialOffer!.AvailableQuantity)
          : all
      ).slice(0, max);
    },
    siblings: async (style) => sibs[style] ?? [],
    collections: async () => ({
      collections: [
        { path: "summer", name: "Summer", clusterId: "1", products: 1 },
        { path: "basics", name: "Basics", clusterId: "2", products: 1 },
      ],
      skipped: ["dead"],
      products: new Map([
        ["summer", [tee("a", "S1")]],
        ["basics", [tee("a", "S1")]],
      ]),
    }),
  };
  return { source, calls };
}

const tmp = () => mkdtempSync(join(tmpdir(), "catalog-extract-"));

describe("resolveScope", () => {
  it("walks URL segments", () => {
    expect(resolveScope(tree, "men/tees").map((c) => c.id)).toEqual([1, 2]);
  });
  it("names the missing segment", () => {
    expect(() => resolveScope(tree, "men/socks")).toThrow(/"socks"/);
  });
});

describe("extract", () => {
  it("category scope: the chain, plus colour siblings of the same style only (prefix matches dropped)", async () => {
    const { source } = fakeSource(
      { 2: [tee("a", "S1")] },
      { S1: [tee("a", "S1"), tee("b", "S1", false), tee("c", "S10")] },
    );
    const dir = tmp();
    const r = await extract(dir, source, config, opts, () => {});
    expect(r).toEqual({ products: 2, picked: 1 });
    expect(
      readJsonl<VtexProduct>(join(dir, "source", "products.jsonl")).map((p) => p.productId),
    ).toEqual(["a", "b"]);
    expect(readJson<SourceCategories>(join(dir, "source", "categories.json")).selected).toEqual([
      1, 2,
    ]);
  });

  it("scope all: per-leaf sample, available first, round-robin under the cap", async () => {
    const { source } = fakeSource({
      2: [tee("t1", "A", false), tee("t2", "B"), tee("t3", "C")],
      4: [tee("d1", "D"), tee("d2", "E")],
    });
    const dir = tmp();
    await extract(dir, source, config, { ...opts, scope: "all", maxProducts: 3 }, () => {});
    // Round 1 takes the first available of each leaf, round 2 fills up to the cap.
    expect(
      readJsonl<VtexProduct>(join(dir, "source", "products.jsonl")).map((p) => p.productId),
    ).toEqual(["t2", "d1", "t3"]);
  });

  it("collections: a product in two collections is extracted once, carrying both", async () => {
    const { source } = fakeSource({}, { S1: [tee("z", "S1")] });
    const dir = tmp();
    await extract(dir, source, config, { ...opts, scope: "collections" }, () => {});
    const rows = readJsonl<VtexProduct>(join(dir, "source", "products.jsonl"));
    expect(rows.map((p) => [p.productId, p._collections])).toEqual([
      ["a", ["summer", "basics"]],
      ["z", ["summer", "basics"]],
    ]);
    const cats = readJson<SourceCategories>(join(dir, "source", "categories.json"));
    expect(cats.collections).toHaveLength(2);
    expect(cats.skipped).toEqual(["dead"]);
  });

  it("scope store: models read off the store's handles; handles without a style are left alone", async () => {
    const { source } = fakeSource(
      {},
      { "1234567": [tee("x", "1234567"), tee("y", "1234567", false), tee("w", "12345678")] },
    );
    const { target } = fakeTarget({
      products: [
        { id: 1, handle: { pt: "tee-1234567" } },
        { id: 2, handle: { pt: "gift-card" } },
      ],
    });
    const dir = tmp();
    const r = await extract(dir, source, config, { ...opts, scope: "store" }, () => {}, target);
    expect(r.picked).toBe(2);
    expect(
      readJsonl<VtexProduct>(join(dir, "source", "products.jsonl")).map((p) => p.productId),
    ).toEqual(["x", "y"]);
  });

  it("scope store without a target refuses", async () => {
    const { source } = fakeSource({});
    await expect(
      extract(tmp(), source, config, { ...opts, scope: "store" }, () => {}),
    ).rejects.toThrow(/target store/);
  });
});
