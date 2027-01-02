import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decoRoutes, decoSelectors } from "../../src/engine/platforms/deco.ts";
import {
  FIRST_PARTY_ASSET_HOSTS,
  LAZY_SECTION_ROUTES,
  LAZY_SECTION_URL,
  LOGIN_ADAPTERS,
  SECTION_ADAPTERS,
  sectionHeaderOf,
} from "../../src/engine/platforms/index.ts";
import { vtexSelectors } from "../../src/engine/platforms/vtex.ts";

const src = (rel: string) => readFileSync(new URL(`../../src/${rel}`, import.meta.url), "utf8");

/** Code without comments, and without the `vtexidUi` field name that the evidence type keeps. */
const code = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\bvtexidUi\b/g, "");

describe("platform adapters", () => {
  it("lists each platform's login once", () => {
    expect(LOGIN_ADAPTERS.length).toBeGreaterThanOrEqual(1);
    const names = LOGIN_ADAPTERS.map((a) => a.platform);
    expect(new Set(names).size).toBe(names.length);
  });

  // The generic login code reads platforms through the adapters; a literal here is one platform's
  // fact in a generic file again, applied to every site without asking which platform it has.
  it.each(["engine/login/mode.ts"])("%s names no platform in its code", (rel) => {
    const text = code(src(rel));
    expect(text).toContain("LOGIN_ADAPTERS");
    expect(text).not.toMatch(/vtex|shopify|nuvemshop|fbits|demandware/i);
  });

  it("intake's fetched-login reading names no platform either", () => {
    const text = code(src("intake/detect.ts"));
    const start = text.indexOf("export function loginModeFromFetch");
    expect(start).toBeGreaterThan(-1);
    const body = text.slice(start, text.indexOf("\n}\n", start));
    expect(body).toContain("LOGIN_ADAPTERS");
    expect(body).not.toMatch(/vtex|shopify|nuvemshop|fbits|demandware/i);
  });
});

// Each value below was a literal in generic code until #916 (e). The generic lists now splice the
// adapter's value at the literal's old place, so these pins are what keeps every list resolving to
// the same selectors, headers and routes it resolved to before the move.
describe("signals moved out of generic code resolve to what they replaced", () => {
  it("sections: header, marker, lazy routes", () => {
    expect(SECTION_ADAPTERS.map((a) => a.platform)).toEqual(["deco"]);
    expect(SECTION_ADAPTERS.map((a) => [a.header, a.marker])).toEqual([
      ["x-deco-section", "[data-deco-section]"],
    ]);
    expect(LAZY_SECTION_ROUTES.join(" ou ")).toBe("deco/render ou _loader");
    expect(String(LAZY_SECTION_URL)).toBe(String(/\/(deco\/render|_loader)\b/));
    expect(LAZY_SECTION_URL.test("https://a.example.com/deco/render?s=1")).toBe(true);
    expect(LAZY_SECTION_URL.test("https://a.example.com/_loader/Shelf.tsx")).toBe(true);
    expect(LAZY_SECTION_URL.test("https://a.example.com/deco/renderer")).toBe(false);
    expect(LAZY_SECTION_URL.test("https://a.example.com/_loaders")).toBe(false);
  });

  it("the section header: absent is null, an empty value is kept", () => {
    expect(sectionHeaderOf({ "x-deco-section": "Shelf" })).toBe("Shelf");
    expect(sectionHeaderOf({ "x-deco-section": "" })).toBe("");
    expect(sectionHeaderOf({ "x-section": "Shelf" })).toBeNull();
  });

  it("first-party asset hosts", () => {
    expect([...FIRST_PARTY_ASSET_HOSTS].sort()).toEqual(
      ["decoassets", "decocache", "decoims", "vtexassets", "vteximg"].sort(),
    );
  });

  it("routes and selectors", () => {
    expect(decoRoutes).toEqual({
      meta: "/deco/meta",
      invoke: "/deco/invoke",
      blocksFile: [".deco", "blocks.gen.json"],
    });
    expect(decoSelectors).toEqual({
      productCard: "[data-deco='view-product']",
      buyButton: "[data-deco='add-to-cart']",
    });
    expect(vtexSelectors).toEqual({
      searchInput: ".vtex-search-bar__input",
      searchSuggestions: ".vtex-search-bar__autocomplete",
      cartItemRow: ".vtex-minicart-2-x-item",
      cartItemName: [".vtex-minicart-2-x-itemNameContainer", ".vtex-checkout-summary-0-x-itemName"],
      cartTotalPrice: ".vtex-minicart-2-x-totalValue",
      pdpGalleryThumbnail: ".vtex-store-components-3-x-productImagesThumb",
      pdpGalleryMain: ".vtex-store-components-3-x-productImageTag--main",
      productTitle: ".vtex-store-components-3-x-productNameContainer",
      checkoutButton: "#cart-to-orderform",
      shippingOption: ".vtex-omnishipping-1-x-leanShippingOption",
      logout: "a[href*='/api/vtexid/pub/logout' i]",
    });
  });
});
