import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "../../src/modules.ts";
import type { VtexItem, VtexProduct } from "../../src/sources/vtex/api.ts";
import { findSlides } from "../../src/sources/vtex/assets.ts";
import { buildDescription, mergeGroup, sanitize, toMember } from "../../src/sources/vtex/canonical.ts";
import type { VtexOpts } from "../../src/sources/vtex/extract.ts";
import { vtex } from "../../src/sources/vtex/index.ts";

const RULES = {
  colorSpec: ["DESC_COR_ORIGINAL", "COR", "Cor"],
  sizeSpec: "Tamanho",
  groupSpec: "Grupo de Produtos Similares",
  styleRefLength: 7,
} as VtexOpts;

const offer = (Price: number, ListPrice: number, AvailableQuantity: number) => ({
  sellers: [{ commertialOffer: { Price, ListPrice, AvailableQuantity } }],
});
const img = (id: string) => ({ imageUrl: `https://x.vteximg.com.br/arquivos/ids/${id}/${id}.jpg?v=1` });
const item = (over: Partial<VtexItem> & { itemId: string }): VtexItem => ({
  referenceId: [],
  COR: ["Preto"],
  Tamanho: ["P"],
  images: [],
  ...offer(100, 100, 1),
  ...over,
});
const p: VtexProduct = {
  productId: "1",
  linkText: "camiseta-x",
  productName: "Camiseta X",
  productTitle: "CAMISETA X",
  brand: "ACME",
  description: "<b>ok</b><script>x()</script>",
  items: [
    item({ itemId: "1", referenceId: [{ Value: "REF1" }], images: [img("10"), img("11")], ...offer(80, 100, 5) }),
    item({ itemId: "2", Tamanho: ["M"], images: [img("10"), img("12")], ...offer(100, 100, 0) }),
    item({ itemId: "3", Tamanho: ["M"], ...offer(100, 100, 0) }),
  ],
};

describe("toMember", () => {
  const { product, divergences } = toMember(p, ["a"], RULES);
  const [v1, v2] = product.variants;

  it("maps variants to the canonical shape: sku, what the shopper pays, from-price, stock", () => {
    expect(product.variants).toHaveLength(2);
    expect(divergences.some((d) => d.kind === "duplicate-variant")).toBe(true);
    expect(v1).toMatchObject({ sku: "REF1", price: 80, listPrice: 100, stock: null, optionValues: ["Preto", "P"] });
    // false positive guard: Price == ListPrice is not a sale
    expect(v2).toMatchObject({ sku: "2", price: 100, listPrice: 100, stock: 0 });
  });

  it("dedupes images by file, strips the query, records the legacy URL", () => {
    expect(product.images.map((i) => i.src.split("/").pop())).toEqual(["10.jpg", "11.jpg", "12.jpg"]);
    expect(product.legacyUrls).toEqual(["/camiseta-x/p"]);
    expect(product.published).toBe(true);
  });

  it("collapses per-size copies of one photo, keeps VTEX order", () => {
    const photo = (id: string, file: string) => ({ imageUrl: `https://x.vteximg.com.br/arquivos/ids/${id}/${file}?v=1` });
    const sku = (itemId: string, tam: string, base: number) =>
      item({ itemId, COR: ["Vermelho"], Tamanho: [tam], images: [1, 2, 3, 4].map((n) => photo(String(base + n), `X054_0${n}.jpg`)) });
    const ph = toMember({ ...p, items: [sku("1", "P", 100), sku("2", "M", 200), sku("3", "G", 300)] }, [], RULES).product;
    expect(ph.images.map((i) => i.src.split("/").pop())).toEqual(["X054_01.jpg", "X054_02.jpg", "X054_03.jpg", "X054_04.jpg"]);
    expect(ph.variants.every((v) => v.image === ph.images[0]?.src)).toBe(true);
  });

  it("no available SKU → unpublished", () => {
    expect(toMember({ ...p, items: [p.items![1]!] }, [], RULES).product.published).toBe(false);
  });

  it("borrows a sibling's price for a 0/0 SKU instead of importing it free", () => {
    const sold = toMember(
      { ...p, items: [item({ itemId: "9", ...offer(0, 0, 0) }), item({ itemId: "10", Tamanho: ["M"], ...offer(249.9, 499, 0) })] },
      [],
      RULES,
    );
    expect(sold.product.variants[0]).toMatchObject({ price: 249.9, listPrice: 499, stock: 0 });
    expect(sold.divergences.some((d) => d.kind === "price-from-sibling")).toBe(true);
    // false positive guard: a priced SKU never borrows
    expect(toMember(p, [], RULES).divergences.some((d) => d.kind === "price-from-sibling")).toBe(false);
  });

  it("drops a 0/0 SKU only when no sibling is priced", () => {
    const r = toMember({ ...p, items: [item({ itemId: "9", ...offer(0, 0, 0) })] }, [], RULES);
    expect(r.product.variants).toEqual([]);
    expect(r.divergences.map((d) => d.kind)).toContain("no-price");
  });

  it("slugifies the key", () => {
    expect(toMember({ ...p, linkText: "Sapato-X-\t\t-0048613-774" }, [], RULES).product.key).toBe("sapato-x-0048613-774");
  });

  it("reads colour and size from configurable specs", () => {
    const r = toMember({ ...p, items: [item({ itemId: "1", COR: undefined, Color: ["Red"], Tamanho: undefined, Size: ["L"] })] }, [], {
      ...RULES,
      colorSpec: ["Color"],
      sizeSpec: "Size",
    });
    expect(r.product.variants[0]?.optionValues).toEqual(["Red", "L"]);
    expect(r.product.options).toEqual(["Cor", "Size"]);
  });
});

describe("description", () => {
  const mk = (description: string): VtexProduct => ({
    ...p,
    description,
    productReference: "123",
    Especificações_: ["Composição"],
    Composição: ["100% Algodão"],
  });
  it("drops a description that only repeats the name; specs become sections", () => {
    const d = buildDescription(mk("CAMISETA X"));
    expect(d).not.toContain("Descrição");
    expect(d).toContain("<h3>Composição</h3><p>100% Algodão</p>");
  });
  it("keeps real copy", () => {
    expect(buildDescription(mk("<b>Real copy</b>"))).toContain("<h3>Descrição</h3><b>Real copy</b>");
  });
  it("sanitizes scripts and handlers", () => {
    expect(sanitize('<b onclick="x()">ok</b><script>x()</script>')).toBe("<b>ok</b>");
  });
});

describe("mergeGroup", () => {
  const sib = (cor: string, code: string, imgId: string): VtexProduct => ({
    ...p,
    productId: code,
    linkText: `camiseta-x-0100167-${code}`,
    "Grupo de Produtos Similares": ["0100167"],
    items: [item({ itemId: code, referenceId: [{ Value: `REF${code}` }], COR: [cor], images: [img(imgId), img(`${imgId}9`)], ...offer(100, 100, 3) })],
  });
  const a = toMember(sib("Preto", "040", "1"), ["c0", "c1"], RULES);
  const b = toMember(sib("Branco", "010", "2"), ["c0"], RULES);

  it("merges colour siblings into one product that supersedes the per-colour keys", () => {
    expect(a.groupKey).toBe(b.groupKey);
    const g = mergeGroup([a, b], new Set()).product;
    expect(g.key).toBe("camiseta-x-0100167");
    expect(g.supersedes).toEqual(["camiseta-x-0100167-040", "camiseta-x-0100167-010"]);
    expect(g.legacyUrls).toEqual(["/camiseta-x-0100167-040/p", "/camiseta-x-0100167-010/p"]);
    expect(g.source.ids).toEqual(["040", "010"]);
    expect(g.variants).toHaveLength(2);
    expect(g.categories).toEqual(["c0"]); // c1 held by 1/2: not a majority
    expect(g.variants[1]?.image).toBe(g.images[2]?.src);
  });

  it("does not group products without a shared group key", () => {
    // false positive guard: no group spec and no style ref → each product is its own group
    const rules = { ...RULES, groupSpec: "none", styleRefLength: 0 };
    expect(toMember({ ...p, linkText: "a" }, [], rules).groupKey).not.toBe(toMember({ ...p, linkText: "b" }, [], rules).groupKey);
  });

  it("keeps a sold-out colour in the merged product", () => {
    const sold = toMember(
      { ...sib("Areia", "004", "3"), items: [item({ itemId: "9", COR: ["Areia"], ...offer(0, 0, 0) }), item({ itemId: "10", COR: ["Areia"], Tamanho: ["M"], ...offer(249.9, 499, 0) })] },
      ["c0"],
      RULES,
    );
    const g = mergeGroup([a, sold], new Set()).product;
    expect([...new Set(g.variants.map((v) => v.optionValues[0]))]).toEqual(["Preto", "Areia"]);
    expect(g.published).toBe(true);
  });
});

const nextData = (sections: unknown[]) =>
  `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { page: { sections } } } })}</script>`;
const slider = (src: string) => ({ name: "BannerSlider", data: { slides: [{ desktopImage: { src }, mediaType: "image" }] } });

describe("findSlides", () => {
  it("takes the BannerSlider above the product grid", () => {
    expect(findSlides(nextData([slider("hero.jpg"), { name: "ProductGallery" }, slider("footer.jpg")]))).toEqual([
      { desktop: "hero.jpg", mobile: "hero.jpg" },
    ]);
  });
  it("a BannerSlider only below the grid is not a hero", () => {
    expect(findSlides(nextData([{ name: "ProductGallery" }, slider("footer.jpg")]))).toEqual([]);
  });
  it("no __NEXT_DATA__ → no slides", () => {
    expect(findSlides("<html></html>")).toEqual([]);
  });
});

describe("videos", () => {
  let cwd: string;
  let tmp: string;
  beforeEach(() => {
    cwd = process.cwd();
    tmp = mkdtempSync(join(tmpdir(), "catalog-videos-"));
    process.chdir(tmp);
  });
  afterEach(() => {
    process.chdir(cwd);
    rmSync(tmp, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("splits a prefix past VTEX's 2500 offset cap and reports what it could not reach", async () => {
    const refs = [
      ...Array.from({ length: 2600 }, (_, i) => `1${String(i).padStart(9, "0")}`),
      "2000000001",
      "2000000007",
      "A000000007", // non-numeric RefId: invisible to the digit crawl
    ];
    vi.stubGlobal("fetch", async (input: string) => {
      const u = new URL(input);
      const fq = u.searchParams.get("fq");
      const prefix = fq ? fq.replace("alternateIds_RefId:", "").replace("*", "") : "";
      const hits = refs.filter((r) => r.startsWith(prefix));
      const from = Number(u.searchParams.get("_from"));
      const to = Number(u.searchParams.get("_to"));
      if (fq && from > 2500) return new Response("offset", { status: 400 });
      const body = hits.slice(from, to + 1).map((r) => ({
        productId: r,
        productReference: r,
        items: [{ Videos: r.endsWith("7") ? [`https://v.example/${r}.mp4`] : [] }],
      }));
      return new Response(JSON.stringify(body), { status: 206, headers: { resources: `${from}-${to}/${hits.length}` } });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const ctx = { opts: { url: "https://src.example" } } as unknown as Ctx;
    const out = await vtex.assets!.videos!(ctx);
    const expected = refs.filter((r) => /^\d/.test(r) && r.endsWith("7")).sort();
    expect(expected.length).toBeGreaterThan(200); // the split really crawled past 2500
    expect(out.map((v) => v.ref)).toEqual(expected);
    expect(warn.mock.calls.some(([m]) => /crawled 2602 of 2603/.test(String(m)))).toBe(true);
    // the crawl is cached under .parity/catalog/cache, so a re-run never re-reads the source
    expect(readdirSync(join(tmp, ".parity/catalog/cache/vtex")).length).toBeGreaterThan(0);
  });
});

describe("seo description", () => {
  it("derived from the HTML keeps word breaks between blocks", () => {
    const d = toMember(
      { ...p, metaTagDescription: undefined, productReference: "123", Especificações_: ["Composição"], Composição: ["100% Algodão"] },
      [],
      RULES,
    ).product.seo.description;
    expect(d).toBe("Composição 100% Algodão Código de Produto: REF1 Descrição ok");
  });
});
