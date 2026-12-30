import { describe, expect, it } from "vitest";
import {
  discoverSortQueries,
  extractOrderedProductHrefs,
  sortOrderChanged,
} from "../../../src/checks/lib/plp-sort-order.ts";

describe("extractOrderedProductHrefs", () => {
  it("reads /produto/ links, and leaves categories, page links and /products itself out", () => {
    const html = `<a href="/products"></a><a href="/produtos/camisas"></a><a href="/shirts/p/2"></a><a href="/produto/b"></a><a href="/produto/a?cor=1"></a>`;
    expect(extractOrderedProductHrefs(html)).toEqual(["/produto/b", "/produto/a"]);
  });

  it("extracts /p hrefs in DOM order, deduped", () => {
    const html = `
      <a href="/product-a/p">A</a>
      <a href="/product-b/p?skuId=1">B</a>
      <a href="/product-a/p">A again</a>
      <a href="/product-c/p">C</a>
    `;
    expect(extractOrderedProductHrefs(html)).toEqual([
      "/product-a/p",
      "/product-b/p",
      "/product-c/p",
    ]);
  });

  it("extracts /products/ hrefs too", () => {
    const html = `<a href="/products/shirt">Shirt</a><a href="/products/pants?color=blue">Pants</a>`;
    expect(extractOrderedProductHrefs(html)).toEqual(["/products/shirt", "/products/pants"]);
  });

  it("returns empty array for HTML with no product links", () => {
    expect(extractOrderedProductHrefs("<div>no products here</div>")).toEqual([]);
  });
});

describe("sortOrderChanged", () => {
  it("returns false when either list is empty", () => {
    expect(sortOrderChanged([], ["/a"])).toBe(false);
    expect(sortOrderChanged(["/a"], [])).toBe(false);
  });

  it("returns false when order is identical (sort silently no-op)", () => {
    expect(sortOrderChanged(["/a", "/b", "/c"], ["/a", "/b", "/c"])).toBe(false);
  });

  it("returns true when order differs", () => {
    expect(sortOrderChanged(["/a", "/b", "/c"], ["/c", "/b", "/a"])).toBe(true);
  });

  it("returns true when the sorted list has a different first item", () => {
    expect(sortOrderChanged(["/a", "/b"], ["/b", "/a"])).toBe(true);
  });
});

describe("discoverSortQueries", () => {
  const page = "https://shop.test/women?color=red";
  it("reads <select> options (bare value + select name) and same-path links differing by a sort param", () => {
    const html = `
      <select id="sort"><option value="">Relevance</option><option value="price:desc">Price</option></select>
      <a href="/women?color=red&amp;orderBy=OrderByNameASC">Name</a>
      <a href="/women?color=blue&sort=price:asc">other filter, not a sort link</a>
      <a href="/men?sort=price:asc">other path</a>`;
    expect(discoverSortQueries(html, page)).toEqual(["orderBy=OrderByNameASC", "sort=price:desc"]);
  });
  it("reads option values that are URLs or query strings, drops the sort already applied", () => {
    const html = `<select><option value="?sort=a">A</option><option value="/women?color=red&sort=b">B</option></select>`;
    expect(discoverSortQueries(html, `${page}&sort=a`)).toEqual(["sort=b"]);
  });
  it("yields nothing for a control that is pure client state or not a sort", () => {
    const html = `<select name="size"><option value="m">M</option></select><select><option value="x">x</option></select>`;
    expect(discoverSortQueries(html, page)).toEqual([]);
  });
});
