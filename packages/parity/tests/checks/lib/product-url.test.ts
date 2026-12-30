import { describe, expect, it } from "vitest";
import {
  PRODUCT_PATH,
  isPdpPage,
  productPathShape,
} from "../../../src/checks/lib/product-evidence.ts";
import { READ_PRODUCTS_SOURCE } from "../../../src/engine/flows/plp-controls.ts";
import { firstProductHrefFromPlpHtml } from "../../../src/engine/selector-discovery-pass.ts";
import { classifyPath } from "../../../src/engine/sitemap-discover.ts";

describe("productPathShape", () => {
  it.each([
    "/blue-shirt/p",
    "/blue-shirt/p/",
    "/shirts/p/12345",
    "/p/42",
    "/products/shirt",
    "/en/product/shirt",
    "/collections/summer/products/shirt",
    "/produto/camisa",
    "https://example.com/blue-shirt/p?skuId=9#reviews",
    "//example.com/products/shirt",
  ])("%s is a product", (u) => {
    expect(productPathShape(u)).toBe("product");
    expect(classifyPath(new URL(u, "https://example.com").pathname)).toBe("pdp");
  });

  it.each(["/produtos/camisas", "/blue-shirt-12345", "/black-friday-2025"])(
    "%s could be a product or a listing",
    (u) => expect(productPathShape(u)).toBe("ambiguous"),
  );

  it.each([
    "/",
    "/products",
    "/products/",
    "/produto",
    "/produtos/",
    "/shirts/p/2",
    "/promo/pt",
    "/product-care/washing",
    "/assets/products/shirt.webp",
    "https://example.com/shirts?next=/products/x",
  ])("FALSE POSITIVE: %s is not a product", (u) => expect(productPathShape(u)).toBeNull());
});

describe("isPdpPage on an ambiguous URL", () => {
  const ld = (n: number) =>
    `<script type="application/ld+json">${JSON.stringify(Array.from({ length: n }, () => ({ "@type": "Product", name: "x" })))}</script>`;
  const url = "https://example.com/produtos/camisas";

  it("needs the page to declare itself one product", () => {
    expect(isPdpPage({ url, html: ld(1) })).toBe(true);
    expect(isPdpPage({ url, html: '<meta property="og:type" content="product">' })).toBe(true);
  });

  it("FALSE POSITIVE: a category with a Product per card and buy buttons is not a PDP", () => {
    expect(isPdpPage({ url, html: `${ld(3)}R$ 10 <button>Comprar</button>` })).toBe(false);
    expect(isPdpPage({ url })).toBe(false);
  });
});

describe("the other users of the rule", () => {
  it("the in-page reader embeds the same regex, and still parses", () => {
    expect(READ_PRODUCTS_SOURCE).toContain(`${PRODUCT_PATH}.test(path)`);
    expect(() => new Function(`return ${READ_PRODUCTS_SOURCE}`)).not.toThrow();
  });

  it("first product link skips preloaded images, page links and categories", () => {
    const html = `<link rel="preload" href="/products/a.webp"><a href="/produtos/camisas"></a><a href="/shirts/p/2"></a><a href="/produto/camisa?cor=1"></a>`;
    expect(firstProductHrefFromPlpHtml(html, "https://example.com/shirts")).toBe(
      "https://example.com/produto/camisa?cor=1",
    );
  });
});
