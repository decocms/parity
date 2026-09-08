import { describe, expect, it } from "vitest";
import {
  extractLoaderProps,
  NoLoaderProbesError,
} from "../../src/extract/loader-props.ts";

// Shaped after a real montecarlo page block: sections carrying a `page` prop
// whose __resolveType is the PLP loader, plus a shelf loader elsewhere.
const decofile = {
  "pages-Home-1": {
    path: "/",
    sections: [
      {
        __resolveType: "site/sections/Product/SearchResult.tsx",
        page: {
          __resolveType: "vtex/loaders/intelligentSearch/productListingPage.ts",
          sort: "release:desc",
          count: 24,
          selectedFacets: [{ key: "category-1", value: "joias" }],
        },
      },
      {
        __resolveType: "site/sections/Product/ProductShelf.tsx",
        products: {
          __resolveType: "vtex/loaders/intelligentSearch/productList.ts",
          collection: "5186",
          count: 8,
        },
      },
    ],
  },
  "pages-Home-2": {
    path: "/outra",
    sections: [
      {
        __resolveType: "site/sections/Product/ProductShelf.tsx",
        // identical props to the shelf above → must dedup into one probe
        products: {
          __resolveType: "vtex/loaders/intelligentSearch/productList.ts",
          count: 8,
          collection: "5186",
        },
      },
    ],
  },
};

describe("extractLoaderProps", () => {
  it("finds loaders nested anywhere in the tree", () => {
    const probes = extractLoaderProps(decofile, 10);
    expect(new Set(probes.map((p) => p.loaderKey))).toEqual(
      new Set([
        "vtex/loaders/intelligentSearch/productList.ts",
        "vtex/loaders/intelligentSearch/productListingPage.ts",
      ]),
    );
  });

  // The page path is part of the identity, not metadata: resolve.ts injects it
  // as `__pagePath`, so the same shelf on two pages is two cache entries and
  // must be two probes.
  it("captures the enclosing page path and keys on it", () => {
    const probes = extractLoaderProps(decofile, 10);
    const shelves = probes.filter((p) => p.loaderKey.endsWith("productList.ts"));
    expect(shelves).toHaveLength(2);
    expect(shelves.map((p) => p.pagePath).sort()).toEqual(["/", "/outra"]);
    for (const s of shelves) expect(s.references).toBe(1);
  });

  it("dedups identical props under the same page", () => {
    const twice = {
      "pages-X": {
        path: "/x",
        a: { __resolveType: "vtex/loaders/intelligentSearch/productList.ts", count: 8 },
        b: { __resolveType: "vtex/loaders/intelligentSearch/productList.ts", count: 8 },
      },
    };
    const probes = extractLoaderProps(twice, 10);
    expect(probes).toHaveLength(1);
    expect(probes[0]!.references).toBe(2);
  });

  it("does not treat sections as loaders", () => {
    const probes = extractLoaderProps(decofile, 10);
    expect(probes.some((p) => p.loaderKey.includes("/sections/"))).toBe(false);
  });

  // /deco/invoke resolves nested references server-side, so keeping them verbatim
  // reproduces the real call instead of a flattened approximation.
  it("keeps a nested __resolveType inside props verbatim", () => {
    const nested = {
      a: {
        __resolveType: "site/loaders/Product/RangePriceData.ts",
        ProductListingPage: { __resolveType: "vtex/loaders/intelligentSearch/productListingPage.ts" },
      },
    };
    const probes = extractLoaderProps(nested, 10);
    const range = probes.find((p) => p.loaderKey.endsWith("RangePriceData.ts"));
    expect(range?.props.ProductListingPage).toEqual({
      __resolveType: "vtex/loaders/intelligentSearch/productListingPage.ts",
    });
  });

  it("respects the limit", () => {
    expect(extractLoaderProps(decofile, 1)).toHaveLength(1);
  });

  // A silent zero here is the most confusing possible failure — fail loud.
  it("throws with the top-level keys when nothing matches", () => {
    expect(() => extractLoaderProps({ foo: 1, bar: 2 }, 10)).toThrow(NoLoaderProbesError);
    try {
      extractLoaderProps({ foo: 1, bar: 2 }, 10);
    } catch (e) {
      expect((e as Error).message).toMatch(/foo, bar/);
    }
  });
});
