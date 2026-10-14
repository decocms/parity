import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import {
  type LoadOptions,
  load,
  photoId,
  syncImages,
  toDelete,
  updateProduct,
} from "../src/load.ts";
import { manifestFile, recorder } from "../src/manifest.ts";
import { plan } from "../src/plan.ts";
import { rollback } from "../src/rollback.ts";
import { transformCatalog } from "../src/transform.ts";
import type { ManifestRow, ModelPayload, Plan, Target } from "../src/types.ts";
import { readJson, readJsonl, write } from "../src/util.ts";
import { fakeTarget } from "./fixtures/target.ts";
import { item, photo, product, tree } from "./fixtures/vtex.ts";

const config = parseConfig({});
const TAG = "import:vtex:r1";
const opts: LoadOptions = {
  run: "r1",
  dryRun: false,
  resume: false,
  concurrency: 1,
  keepReplaced: false,
  updateOnly: false,
  log: () => {},
};

/** Run dir with one model ("tee", two photos) under men/tees, planned against `target`. */
async function planned(target: Target, mutate?: (p: Plan) => void) {
  const cwd = mkdtempSync(join(tmpdir(), "catalog-load-"));
  const dir = join(cwd, ".parity", "catalog", "r1");
  const src = { scope: "men/tees", selected: [1, 2], tree };
  const r = transformCatalog(
    src,
    [
      product({
        id: "1",
        slug: "tee",
        items: [
          item({ id: "a", ref: "SKU-A", images: [photo("1", "t_01.jpg"), photo("2", "t_02.jpg")] }),
        ],
      }),
    ],
    { run: "r1", config, maxImages: 10 },
  );
  write(join(dir, "source", "categories.json"), src);
  write(join(dir, "model", "categories.json"), r.categories);
  write(
    join(dir, "model", "products.jsonl"),
    r.products.map((p) => `${JSON.stringify(p)}\n`).join(""),
  );
  await plan(dir, target, config, { updateOnly: false, rate: 4 }, cwd);
  if (mutate) {
    const p = readJson<Plan>(join(dir, "plan.json"));
    mutate(p);
    write(join(dir, "plan.json"), p);
  }
  const rec = recorder(dir, "r1", target.storeId, cwd);
  const rows = () =>
    readJsonl<ManifestRow>(manifestFile(dir)).map((x) => `${x.type}:${x.key}:${x.action}`);
  return { dir, rec, rows };
}

const writes = (calls: string[]) => calls.filter((c) => !c.startsWith("GET"));

describe("load", () => {
  it("dry run touches nothing and needs no target", async () => {
    const { target } = fakeTarget();
    const { dir, rec, rows } = await planned(target);
    const r = await load(dir, undefined, config, { ...opts, dryRun: true }, rec);
    expect(r.tally).toEqual({ "product:create": 1, "category:create": 2 });
    expect(rows()).toEqual([]);
  });

  it("creates parents first, looks the handle up before POST, links variant images, records hashes", async () => {
    const f = fakeTarget();
    const { dir, rec, rows } = await planned(f.target);
    f.calls.length = 0;
    await load(dir, f.target, config, opts, rec);
    expect(f.calls).toEqual([
      'POST category {"pt":"men"}',
      'POST category {"pt":"tees"}',
      "GET handle tee",
      "POST product tee",
      `PATCH variants 1002 ${JSON.stringify([{ id: 100250, image_id: 100200 }])}`,
    ]);
    expect(rows()).toEqual([
      "category:men:created",
      "category:men/tees:created",
      "product:tee:created",
    ]);
    const created = [...f.products.values()][0] as unknown as {
      categories: number[];
      tags: string;
    };
    expect(created.categories).toEqual([1000, 1001]);
    expect(created.tags).toBe(TAG);
    expect(readJsonl<ManifestRow>(manifestFile(dir))[2]!.hash).toMatch(/^[0-9a-f]{12}$/);
  });

  it("refuses a plan made against another store", async () => {
    const f = fakeTarget();
    const { dir, rec } = await planned(f.target, (p) => {
      p.store = "OTHER";
    });
    await expect(load(dir, f.target, config, opts, rec)).rejects.toThrow(/store OTHER/);
  });

  it("adopts a product a crashed earlier load already created (tagged with this run) instead of POSTing", async () => {
    const f = fakeTarget();
    const { dir, rec, rows } = await planned(f.target);
    f.products.set(55, { id: 55, handle: { pt: "tee" }, tags: TAG, variants: [], images: [] });
    f.calls.length = 0;
    await load(dir, f.target, config, opts, rec);
    expect(f.calls).not.toContain("POST product tee");
    expect(rows()).toContain("product:tee:created");
    expect(readJsonl<ManifestRow>(manifestFile(dir)).at(-1)!.id).toBe(55);
  });

  it("never overwrites a product someone else created under the handle after plan", async () => {
    const f = fakeTarget();
    const { dir, rec, rows } = await planned(f.target);
    f.products.set(56, {
      id: 56,
      handle: { pt: "tee" },
      tags: "merchant",
      variants: [],
      images: [],
    });
    f.calls.length = 0;
    await load(dir, f.target, config, opts, rec);
    expect(f.calls).not.toContain("POST product tee");
    expect(rows()).toContain("product:tee:failed");
  });

  it("a 5xx on create is not retried; the product it did create is adopted", async () => {
    const f: ReturnType<typeof fakeTarget> = fakeTarget(
      {},
      {
        createProduct: () => {
          f.products.set(77, {
            id: 77,
            handle: { pt: "tee" },
            tags: TAG,
            variants: [],
            images: [],
          });
          throw new Error("POST /products: HTTP 504 gateway timeout");
        },
      },
    );
    const { dir, rec, rows } = await planned(f.target);
    f.calls.length = 0;
    await load(dir, f.target, config, opts, rec);
    expect(f.calls.filter((c) => c === "POST product tee")).toHaveLength(1);
    expect(rows().at(-1)).toBe("product:tee:created");
    expect(readJsonl<ManifestRow>(manifestFile(dir)).at(-1)!.id).toBe(77);
  });

  it("a 5xx on create that created nothing is recorded failed, not retried", async () => {
    const f = fakeTarget(
      {},
      {
        createProduct: () => {
          throw new Error("POST /products: HTTP 502");
        },
      },
    );
    const { dir, rec, rows } = await planned(f.target);
    f.calls.length = 0;
    await load(dir, f.target, config, opts, rec);
    expect(f.calls.filter((c) => c === "POST product tee")).toHaveLength(1);
    expect(rows().at(-1)).toBe("product:tee:failed");
  });

  it("drops an image the target cannot fetch and retries the create without it", async () => {
    const bodies: { images: { src: string; position: number }[] }[] = [];
    let n = 0;
    const f = fakeTarget(
      {},
      {
        createProduct: ((b: { images: { src: string; position: number }[] }) => {
          bodies.push(b);
          if (n++ === 0)
            throw new Error(
              'POST /products: HTTP 422 {"images[0].src":["Remote image not found"]}',
            );
          return undefined;
        }) as never,
      },
    );
    const { dir, rec, rows } = await planned(f.target);
    await load(dir, f.target, config, opts, rec);
    expect(
      bodies.map((b) => b.images.map((i) => `${i.src.split("/").pop()}@${i.position}`)),
    ).toEqual([["t_01.jpg@1", "t_02.jpg@2"], ["t_02.jpg@1"]]);
    expect(rows().at(-1)).toBe("product:tee:created");
  });

  it("deletes replaced per-colour products only after the grouped product exists", async () => {
    const ok = fakeTarget();
    const a = await planned(ok.target, (p) => {
      p.products[0]!.replaces = [3, 4];
    });
    ok.calls.length = 0;
    await load(a.dir, ok.target, config, opts, a.rec);
    const order = writes(ok.calls).map((c) => c.split(" ").slice(0, 2).join(" "));
    expect(order.slice(-3)).toEqual(["PATCH variants", "DELETE product", "DELETE product"]);

    const failing = fakeTarget(
      {},
      {
        createProduct: () => {
          throw new Error("HTTP 500");
        },
      },
    );
    const b = await planned(failing.target, (p) => {
      p.products[0]!.replaces = [3];
    });
    await load(b.dir, failing.target, config, opts, b.rec);
    expect(failing.calls.some((c) => c.startsWith("DELETE"))).toBe(false);

    const kept = fakeTarget();
    const c = await planned(kept.target, (p) => {
      p.products[0]!.replaces = [3];
    });
    await load(c.dir, kept.target, config, { ...opts, keepReplaced: true }, c.rec);
    expect(kept.calls.some((x) => x.startsWith("DELETE"))).toBe(false);
  });

  it("--resume skips what the manifest records as done", async () => {
    const f = fakeTarget();
    const { dir, rec } = await planned(f.target);
    await load(dir, f.target, config, opts, rec);
    f.calls.length = 0;
    await load(dir, f.target, config, { ...opts, resume: true }, rec);
    expect(f.calls).toEqual([]);
  });

  it("rollback deletes exactly what this run created, products first, once", async () => {
    const f = fakeTarget();
    const { dir, rec, rows } = await planned(f.target);
    await load(dir, f.target, config, opts, rec);
    f.calls.length = 0;
    const r = await rollback(dir, f.target, rec, () => {});
    expect(r).toEqual({ deleted: 3, of: 3 });
    expect(f.calls).toEqual([
      "DELETE product 1002",
      "DELETE category 1001",
      "DELETE category 1000",
    ]);
    expect(rows().slice(-3)).toEqual([
      "product:tee:deleted",
      "category:men/tees:deleted",
      "category:men:deleted",
    ]);
    f.calls.length = 0;
    expect(await rollback(dir, f.target, rec, () => {})).toEqual({ deleted: 0, of: 0 });
    expect(f.calls).toEqual([]);
  });
});

describe("toDelete", () => {
  it("skips ids already gone and honours keep-replaced", () => {
    expect(toDelete({ replaces: [1, 2, 3] }, false, new Set([2]))).toEqual([1, 3]);
    expect(toDelete({ replaces: [1] }, true, new Set())).toEqual([]);
    expect(toDelete({}, false, new Set())).toEqual([]);
  });
});

describe("syncImages", () => {
  const cdn = (f: string) =>
    `//cdn.example.test/stores/products/${f}-0123456789abcdef-1024-1024.webp`;
  const want = ["A_01", "A_02"].map((f) => ({ src: `https://img.example.test/ids/1/${f}.jpg` }));
  const withGallery = (files: string[], hooks = {}) =>
    fakeTarget(
      {
        products: [
          {
            id: 5,
            images: files.map((f, i) => ({ id: i + 1, src: cdn(f), position: i + 1 })),
            variants: [],
          },
        ],
      },
      hooks,
    );

  it("source and target URLs share one photo id", () => {
    expect(photoId(cdn("1234567040_01"))).toBe("1234567040_01");
    expect(photoId("https://img.example.test/ids/9/1234567040_01.jpg?v=2")).toBe("1234567040_01");
  });

  it("same gallery → no writes", async () => {
    const f = withGallery(["A_01", "A_02"]);
    await syncImages(f.target, 5, want, []);
    expect(writes(f.calls)).toEqual([]);
  });

  it("same files in another order → only position updates", async () => {
    const f = withGallery(["A_02", "A_01"]);
    await syncImages(f.target, 5, want, []);
    expect(writes(f.calls)).toEqual(["PUT image 5/2 1", "PUT image 5/1 2"]);
  });

  it("uploads first, deletes stale after", async () => {
    const f = withGallery(["OLD_01", "A_01"]);
    await syncImages(f.target, 5, want, []);
    expect(writes(f.calls)).toEqual(["POST image 5 A_02.jpg", "DELETE image 5/1"]);
  });

  it("a failed upload leaves the old gallery untouched", async () => {
    const f = withGallery(["OLD_01", "A_01"], {
      createImage: () => {
        throw new Error("HTTP 500");
      },
    });
    await expect(syncImages(f.target, 5, want, [])).rejects.toThrow(/500/);
    expect(f.calls.some((c) => c.startsWith("DELETE"))).toBe(false);
  });

  it("every wanted image dead, or an empty model gallery → old gallery kept", async () => {
    const dead = withGallery(["OLD_01"], {
      createImage: () => {
        throw new Error("Remote image not found: x");
      },
    });
    await syncImages(dead.target, 5, want, []);
    expect(dead.calls.some((c) => c.startsWith("DELETE"))).toBe(false);
    const empty = withGallery(["OLD_01"]);
    await syncImages(empty.target, 5, [], []);
    expect(empty.calls.some((c) => c.startsWith("DELETE"))).toBe(false);
  });
});

describe("updateProduct", () => {
  const variant = (sku: string, values: string[], price = "12.00") => ({
    sku,
    price,
    promotional_price: null,
    stock: null,
    stock_management: false,
    values: values.map((pt) => ({ pt })),
    imageSrc: null,
  });
  const payload = (variants: ReturnType<typeof variant>[]) =>
    ({
      name: { pt: "n" },
      published: true,
      tags: "t",
      description: { pt: "d" },
      attributes: [],
      images: [],
      variants,
    }) as unknown as ModelPayload;

  it("update-only: variants only — never the product, never a DELETE", async () => {
    const f = fakeTarget({
      products: [
        {
          id: 7,
          images: [],
          variants: [
            {
              id: 1,
              sku: "S1",
              price: "10.00",
              promotional_price: null,
              stock: null,
              values: [{ pt: "P" }],
            },
            { id: 2, sku: "STORE-ONLY", price: "5.00", values: [{ pt: "X" }] },
          ],
        },
      ],
    });
    await updateProduct(
      f.target,
      7,
      { payload: payload([variant("S1", ["P"]), variant("S2", ["M"])]) },
      [1],
      true,
      "pt",
    );
    expect(writes(f.calls)).toEqual(["PUT variant 7/1", "POST variant 7"]);
  });

  it("same option values under another SKU is the same variant (accent/case-insensitive); a failed POST still syncs images", async () => {
    const f = fakeTarget(
      {
        products: [
          {
            id: 8,
            images: [],
            variants: [
              {
                id: 5,
                sku: "",
                price: "10.00",
                stock: null,
                values: [{ pt: "Preto" }, { pt: "P" }],
              },
            ],
          },
        ],
      },
      {
        createVariant: () => {
          throw new Error("boom");
        },
      },
    );
    await expect(
      updateProduct(
        f.target,
        8,
        {
          payload: payload([
            variant("N1", ["PRETÓ", "P"], "10.00"),
            variant("N2", ["Branco", "P"], "10.00"),
          ]),
        },
        [],
        true,
        "pt",
      ),
    ).rejects.toThrow(/boom/);
    expect(writes(f.calls)).toEqual(["PUT variant 8/5", "POST variant 8"]);
    expect(f.calls).toContain("GET images 8");
  });

  it("a normal update also PUTs the product with its categories", async () => {
    const f = fakeTarget({ products: [{ id: 9, images: [], variants: [] }] });
    await updateProduct(f.target, 9, { payload: payload([]) }, [1, 2], false, "pt");
    expect(f.calls[0]).toBe("PUT product 9");
  });
});
