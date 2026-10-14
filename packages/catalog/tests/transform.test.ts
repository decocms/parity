import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import {
  buildDescription,
  mergeGroup,
  sanitize,
  styleOf,
  transformCatalog,
  transformProduct,
} from "../src/transform.ts";
import type { VtexProduct } from "../src/types.ts";
import { item, photo, product, tree } from "./fixtures/vtex.ts";

const config = parseConfig({});
const ctx = { run: "r1", config, maxImages: 100 };
const GROUP = "Grupo de Produtos Similares";

/** A colour product of model 1234567: same name/brand/categories, its own colour and photos. */
const sibling = (code: string, colour: string, o: Partial<VtexProduct> = {}) =>
  product({
    id: `p${code}`,
    slug: `basic-tee-1234567-${code}`,
    productReference: `1234567${code}`,
    [GROUP]: ["1234567"],
    items: [
      item({
        id: `${code}-m`,
        ref: `REF${code}`,
        colour,
        size: "M",
        images: [
          photo(`${code}1`, `1234567${code}_01.jpg`),
          photo(`${code}2`, `1234567${code}_02.jpg`),
        ],
      }),
    ],
    ...o,
  });

describe("sanitize", () => {
  it("strips script/style/iframe, inline handlers and javascript: URLs, keeps markup", () => {
    expect(
      sanitize(
        '<b onclick="x()">ok</b><script>steal()</script><a href="javascript:alert(1)">l</a><style>p{}</style>\n<iframe src="//x"></iframe>',
      ),
    ).toBe("<b>ok</b><a >l</a>");
  });
  it("is empty for a missing description", () => {
    expect(sanitize(undefined)).toBe("");
  });
});

describe("buildDescription", () => {
  const withSpecs = (description: string) =>
    product({
      id: "1",
      slug: "tee",
      description,
      productReference: "REF-9",
      items: [item({ id: "1", ref: "SKU-1" })],
      Especificações_: ["Composição"],
      Composição: ["100% cotton"],
    });

  it("drops a description that only repeats the name and builds from specs", () => {
    const html = buildDescription(withSpecs("basic   TEE"), config);
    expect(html).toBe(
      "<h3>Composição</h3><p>100% cotton</p><p><strong>Código de Produto:</strong> SKU-1</p>",
    );
  });

  it("drops a short ALL-CAPS internal label", () => {
    expect(buildDescription(withSpecs("TEE SB WASHED 01"), config)).not.toContain("Descrição");
  });

  it("keeps real copy under its own heading (false-positive guard for the label rule)", () => {
    const html = buildDescription(withSpecs("<b>Made to last.</b>"), config);
    expect(html).toContain("<h3>Descrição</h3><b>Made to last.</b>");
  });

  it("uses configured copy and spec field", () => {
    const en = parseConfig({
      source: { specsField: "Specs" },
      copy: { productCode: "Product code", description: "Description" },
    });
    const p = product({
      id: "1",
      slug: "t",
      Specs: ["Fabric"],
      Fabric: ["Linen"],
      description: "Nice",
    });
    expect(buildDescription(p, en)).toContain("<h3>Fabric</h3><p>Linen</p>");
    expect(buildDescription(p, en)).toContain("Product code:");
    expect(buildDescription(p, en)).toContain("<h3>Description</h3>Nice");
  });
});

describe("transformProduct", () => {
  const p = product({
    id: "1",
    slug: "Basic-Tée--Black",
    items: [
      item({
        id: "1",
        ref: "REF1",
        colour: "Black",
        size: "S",
        price: [80, 100, 5],
        images: [photo("10", "a_01.jpg"), photo("11", "a_02.jpg")],
      }),
      item({
        id: "2",
        colour: "Black",
        size: "M",
        price: [100, 100, 0],
        images: [photo("20", "a_01.jpg"), photo("21", "a_03.jpg")],
      }),
      item({ id: "3", colour: "Black", size: "M", price: [100, 100, 0] }),
    ],
  });
  const d = transformProduct(p, ["men"], ctx);
  const [v1, v2] = d.payload.variants;

  it("slugifies the handle the way the target does", () => {
    expect(d.key).toBe("basic-tee-black");
  });

  it("dedupes variants by attribute values and says so", () => {
    expect(d.payload.variants).toHaveLength(2);
    expect(d.divergences.map((x) => x.kind)).toContain("duplicate-variant");
  });

  it("SKU = referenceId, else itemId", () => {
    expect([v1!.sku, v2!.sku]).toEqual(["REF1", "2"]);
  });

  it("Price < ListPrice → price = list, promotional = price; else no promotion", () => {
    expect([v1!.price, v1!.promotional_price]).toEqual(["100.00", "80.00"]);
    expect([v2!.price, v2!.promotional_price]).toEqual(["100.00", null]);
  });

  it("available → unlimited stock; sold out → 0 with stock management", () => {
    expect([v1!.stock, v1!.stock_management]).toEqual([null, false]);
    expect([v2!.stock, v2!.stock_management]).toEqual([0, true]);
  });

  it("dedupes images by file name, strips the query, links each variant to its first photo", () => {
    expect(d.payload.images.map((i) => i.src.split("/").pop())).toEqual([
      "a_01.jpg",
      "a_02.jpg",
      "a_03.jpg",
    ]);
    expect(d.payload.images.map((i) => i.position)).toEqual([1, 2, 3]);
    expect(v1!.imageSrc).toBe(d.payload.images[0]!.src);
    expect(v2!.imageSrc).toBe(d.payload.images[0]!.src);
  });

  it("prefers the real shade over the colour family, falls back to the single-value copy", () => {
    const q = transformProduct(
      product({
        id: "2",
        slug: "x",
        items: [item({ id: "1", colour: "Black", shade: "Black Stone" })],
      }),
      [],
      ctx,
    );
    expect(q.payload.variants[0]!.values).toEqual([{ pt: "Black Stone" }, { pt: "Única" }]);
  });

  it("reads variant attributes from config, not a fixed Cor/Tamanho", () => {
    const en = parseConfig({
      source: { variantAttributes: [{ name: "Size", fields: ["Tamanho"] }] },
      target: { locale: "en" },
      copy: { singleValue: "One size" },
    });
    const q = transformProduct(p, [], { ...ctx, config: en });
    expect(q.payload.attributes).toEqual([{ en: "Size" }]);
    expect(q.payload.variants.map((v) => v.values)).toEqual([[{ en: "S" }], [{ en: "M" }]]);
    expect(q.payload.name).toEqual({ en: "Basic Tee" });
  });

  it("a 0/0 SKU borrows a priced sibling SKU's price instead of being dropped", () => {
    const q = transformProduct(
      product({
        id: "3",
        slug: "y",
        items: [
          item({ id: "1", size: "P", price: [0, 0, 0] }),
          item({ id: "2", size: "M", price: [249.9, 499, 0] }),
        ],
      }),
      [],
      ctx,
    );
    expect(q.payload.variants.map((v) => [v.price, v.promotional_price, v.stock])).toEqual([
      ["499.00", "249.90", 0],
      ["499.00", "249.90", 0],
    ]);
    expect(q.divergences.map((x) => x.kind)).toContain("price-from-sibling");
  });

  it("drops a 0/0 SKU when nothing is priced, and the product has no variants", () => {
    const q = transformProduct(
      product({ id: "4", slug: "z", items: [item({ id: "1", price: [0, 0, 0] })] }),
      [],
      ctx,
    );
    expect(q.payload.variants).toEqual([]);
    expect(q.divergences.map((x) => x.kind)).toEqual(
      expect.arrayContaining(["no-price", "no-variants"]),
    );
  });

  it("is unpublished when no SKU is available", () => {
    const q = transformProduct(
      product({ id: "5", slug: "w", items: [item({ id: "1", price: [10, 10, 0] })] }),
      [],
      ctx,
    );
    expect(q.payload.published).toBe(false);
    expect(q.divergences.map((x) => x.kind)).toContain("unpublished");
  });

  it("caps images", () => {
    const q = transformProduct(p, [], { ...ctx, maxImages: 1 });
    expect(q.payload.images).toHaveLength(1);
    expect(q.divergences.map((x) => x.kind)).toContain("images-capped");
  });

  it("tags the run but keeps the run out of the hash", () => {
    const other = transformProduct(p, ["men"], { ...ctx, run: "r2" });
    expect(d.payload.tags).toBe("import:vtex:r1");
    expect(other.hash).toBe(d.hash);
    expect(transformProduct(p, ["women"], ctx).hash).toBe(d.hash);
    expect(transformProduct({ ...p, productName: "Other" }, ["men"], ctx).hash).not.toBe(d.hash);
  });
});

describe("styleOf", () => {
  it("grouping spec first, else the leading reference chars", () => {
    expect(styleOf(product({ id: "1", slug: "a", [GROUP]: ["G1"] }), config.source)).toBe("G1");
    expect(
      styleOf(product({ id: "1", slug: "a", productReference: "0098724054" }), config.source),
    ).toBe("0098724");
  });
});

describe("mergeGroup", () => {
  const a = transformProduct(sibling("040", "Black"), ["men", "men/tees"], ctx);
  const b = transformProduct(sibling("010", "White"), ["men", "men/tees", "sale"], ctx);
  const c = transformProduct(sibling("020", "Navy"), ["men", "men/tees"], ctx);

  it("one product per model: handle without the colour code, colour × size variants", () => {
    const g = mergeGroup([a, b], ctx, new Set());
    expect(g.key).toBe("basic-tee-1234567");
    expect(g.legacy).toEqual(["basic-tee-1234567-040", "basic-tee-1234567-010"]);
    expect(g.members).toEqual(["basic-tee-1234567-040", "basic-tee-1234567-010"]);
    expect(g.payload.variants.map((v) => v.values[0]!.pt)).toEqual(["Black", "White"]);
    expect(g.payload.variants[1]!.imageSrc).toBe(g.payload.images[2]!.src);
  });

  it("majority rule: a category held by a minority is dropped and recorded", () => {
    const g = mergeGroup([a, b, c], ctx, new Set());
    expect(g.categoryPaths).toEqual(["men", "men/tees"]);
    expect(g.divergences).toContainEqual({
      key: g.key,
      kind: "category-partial",
      detail: "sale held by 1/3 -> dropped",
    });
  });

  it("majority rule: a category held by more than half is kept", () => {
    const b2 = transformProduct(sibling("010", "White"), ["men", "sale"], ctx);
    const c2 = transformProduct(sibling("020", "Navy"), ["men", "sale"], ctx);
    expect(mergeGroup([a, b2, c2], ctx, new Set()).categoryPaths).toEqual(["men", "sale"]);
  });

  it("a sold-out colour stays in the grouped product", () => {
    const sold = transformProduct(
      sibling("004", "Sand", {
        items: [
          item({ id: "s", colour: "Sand", size: "M", price: [0, 0, 0] }),
          item({ id: "t", colour: "Sand", size: "L", price: [50, 60, 0] }),
        ],
      }),
      ["men"],
      ctx,
    );
    const g = mergeGroup([a, sold], ctx, new Set());
    expect(new Set(g.payload.variants.map((v) => v.values[0]!.pt))).toEqual(
      new Set(["Black", "Sand"]),
    );
    expect(g.payload.published).toBe(true);
  });

  it("falls back to the colour handle when the model handle is taken", () => {
    expect(mergeGroup([a, b], ctx, new Set(["basic-tee-1234567"])).key).toBe(
      "basic-tee-1234567-040",
    );
  });

  it("suffixes when both handles are taken, never emits a duplicate", () => {
    const used = new Set(["basic-tee-1234567", "basic-tee-1234567-040"]);
    const g = mergeGroup([a, b], ctx, used);
    expect(g.key).toBe("basic-tee-1234567-040-2");
    expect(g.divergences.map((x) => x.kind)).toContain("handle-collision");
    expect(used.has("basic-tee-1234567-040-2")).toBe(true);
  });
});

describe("transformCatalog", () => {
  const src = { scope: "all", selected: [], tree };

  it("groups siblings, keeps distinct models apart, maps category chains", () => {
    const products = [
      sibling("040", "Black"),
      sibling("010", "White"),
      product({
        id: "d1",
        slug: "summer-dress",
        productName: "Summer Dress",
        categoriesIds: ["/3/4/"],
        productReference: "7654321001",
      }),
    ];
    const r = transformCatalog(src, products, ctx);
    expect(r.products.map((p) => p.key)).toEqual(["basic-tee-1234567", "summer-dress"]);
    expect(r.products[0]!.categoryPaths).toEqual(["men", "men/tees"]);
    expect(r.categories.map((c) => [c.path, c.parentPath, c.handle.pt])).toEqual([
      ["men", null, "men"],
      ["women", null, "women"],
      ["men/tees", "men", "tees"],
      ["women/dresses", "women", "dresses"],
    ]);
    expect(r.categories[0]!.seo_title).toEqual({ pt: "Men's clothing" });
    expect(r.perCategory).toEqual({ men: 1, "men/tees": 1, women: 1, "women/dresses": 1 });
  });

  it("splits a group whose names differ and records it", () => {
    const r = transformCatalog(
      src,
      [sibling("040", "Black"), sibling("010", "White", { productName: "Other Tee" })],
      ctx,
    );
    expect(r.products).toHaveLength(2);
    expect(r.divergences.map((d) => d.kind)).toContain("group-split");
  });

  it("main sibling is the first available one", () => {
    const soldFirst = sibling("010", "White", {
      description: "<p>sold out copy</p>",
      items: [item({ id: "w", colour: "White", size: "M", price: [10, 10, 0] })],
    });
    const r = transformCatalog(src, [soldFirst, sibling("040", "Black")], ctx);
    expect(r.products[0]!.payload.description.pt).toContain("Soft cotton tee.");
    expect(r.divergences.map((d) => d.kind)).toContain("description-differs");
  });

  it("collections mode: categories are the collections, union over siblings", () => {
    const r = transformCatalog(
      {
        ...src,
        scope: "collections",
        collections: [{ path: "summer", name: "Summer", clusterId: "9", products: 1 }],
      },
      [sibling("040", "Black", { _collections: ["summer"] }), sibling("010", "White")],
      ctx,
    );
    expect(r.categories).toEqual([
      {
        path: "summer",
        parentPath: null,
        name: { pt: "Summer" },
        handle: { pt: "summer" },
        seo_title: { pt: "Summer" },
        seo_description: { pt: "" },
      },
    ]);
    expect(r.products[0]!.categoryPaths).toEqual(["summer"]);
  });

  it("is deterministic: same input, same hashes", () => {
    const run = () =>
      transformCatalog(src, [sibling("040", "Black"), sibling("010", "White")], ctx).products.map(
        (p) => p.hash,
      );
    expect(run()).toEqual(run());
  });
});
