import { describe, expect, it } from "vitest";
import { detectPlatform, detectSiteProfile, profileForPlatform } from "../../src/learned/platform.ts";

describe("profileForPlatform", () => {
  it("maps commerce platforms to the commerce profile", () => {
    for (const p of [
      "vtex",
      "vtex-fs",
      "shopify",
      "salesforce-commerce",
      "wake",
      "nuvemshop",
    ] as const) {
      expect(profileForPlatform(p)).toBe("commerce");
    }
  });

  it("maps deco/custom (framework or unknown, no commerce signal) to content", () => {
    expect(profileForPlatform("deco")).toBe("content");
    expect(profileForPlatform("custom")).toBe("content");
  });
});

describe("detectPlatform — URL heuristics", () => {
  it("detects VTEX from .myvtex.com", () => {
    expect(detectPlatform({ url: "https://store.myvtex.com" })).toBe("vtex");
  });

  it("detects VTEX from .vtex.app", () => {
    expect(detectPlatform({ url: "https://store.vtex.app" })).toBe("vtex");
  });

  it("detects Shopify from .myshopify.com", () => {
    expect(detectPlatform({ url: "https://store.myshopify.com" })).toBe("shopify");
  });

  it("detects Nuvemshop from .lojavirtualnuvem.com.br", () => {
    expect(detectPlatform({ url: "https://store.lojavirtualnuvem.com.br" })).toBe("nuvemshop");
  });

  it("detects Wake from .fbits.store and .wake.tech", () => {
    expect(detectPlatform({ url: "https://store.fbits.store" })).toBe("wake");
    expect(detectPlatform({ url: "https://store.wake.tech" })).toBe("wake");
  });

  it("detects Deco from .deco.site and .deco-cx.workers.dev", () => {
    expect(detectPlatform({ url: "https://store.deco.site" })).toBe("deco");
    expect(detectPlatform({ url: "https://store.deco-cx.workers.dev" })).toBe("deco");
  });

  it("falls back to custom for unknown URLs", () => {
    expect(detectPlatform({ url: "https://www.example.com" })).toBe("custom");
  });

  it("returns custom for malformed URLs (no crash)", () => {
    expect(detectPlatform({ url: "not a url" })).toBe("custom");
  });
});

describe("detectPlatform — header heuristics", () => {
  it("detects VTEX from x-vtex-account header", () => {
    expect(
      detectPlatform({ url: "https://www.x.com", headers: { "x-vtex-account": "store" } }),
    ).toBe("vtex");
  });

  it("detects Shopify from x-powered-by", () => {
    expect(
      detectPlatform({ url: "https://www.x.com", headers: { "x-powered-by": "Shopify" } }),
    ).toBe("shopify");
  });

  it("detects from server header (case-insensitive)", () => {
    expect(detectPlatform({ url: "https://www.x.com", headers: { Server: "VTEX" } })).toBe("vtex");
  });
});

describe("detectPlatform — HTML heuristics", () => {
  it("detects VTEX legacy from vtex-* class density", () => {
    const html = `<html><body>${'<div class="vtex-foo"></div>'.repeat(6)}</body></html>`;
    expect(detectPlatform({ url: "https://www.x.com", html })).toBe("vtex");
  });

  it("detects VTEX FastStore from fs-* class density", () => {
    const html = `<html><body>${'<div class="fs-foo"></div>'.repeat(6)}</body></html>`;
    expect(detectPlatform({ url: "https://www.x.com", html })).toBe("vtex-fs");
  });

  it("detects Shopify from shopify-checkout meta", () => {
    const html = `<html><head><meta name="shopify-checkout-api-token" content="x"/></head></html>`;
    expect(detectPlatform({ url: "https://www.x.com", html })).toBe("shopify");
  });

  it("detects Deco from data-section/data-deco markers", () => {
    const html = `<html><body>${'<div data-section="x"></div>'.repeat(4)}</body></html>`;
    expect(detectPlatform({ url: "https://www.x.com", html })).toBe("deco");
  });

  it("detects Nuvemshop from script src", () => {
    const html = `<html><head><script src="https://cdn.nuvemshop.com.br/x.js"></script></head></html>`;
    expect(detectPlatform({ url: "https://www.x.com", html })).toBe("nuvemshop");
  });

  it("detects from generator meta tag", () => {
    const html = `<html><head><meta name="generator" content="Shopify 5.0"/></head></html>`;
    expect(detectPlatform({ url: "https://www.x.com", html })).toBe("shopify");
  });

  it("detects Salesforce Commerce (Demandware) from asset host", () => {
    const html = `<html><body><img src="https://www.x.com/on/demandware.static/Sites-X-Site/-/default/logo.png"></body></html>`;
    expect(detectPlatform({ url: "https://www.x.com", html })).toBe("salesforce-commerce");
  });

  it("Salesforce Commerce wins over stray fs-/vtex- classes (issue #199)", () => {
    // A Demandware store that also has generic `fs-`/`vtex-` utility classes
    // must NOT be mis-detected as vtex/vtex-fs.
    const html = `<html><body>
      ${'<div class="fs-16 vtex-thing"></div>'.repeat(8)}
      <img src="/on/demandware.static/Sites-Sephora_BR-Site/-/default/logo.gif">
    </body></html>`;
    expect(detectPlatform({ url: "https://www.sephora.com.br", html })).toBe("salesforce-commerce");
  });
});

describe("detectSiteProfile (issue #409)", () => {
  it("classifies a deco storefront on a .deco.site host with a vtexassets marker as commerce", () => {
    // detectFromUrl short-circuits detectPlatform() at ".deco.site" → "deco"
    // → profileForPlatform("deco") === "content", before the HTML (which
    // shows the VTEX backend) is ever examined. detectSiteProfile must not
    // repeat that mistake.
    const html = `<html><body>
      <script src="https://store.vtexassets.com/arquivos/vtex.js"></script>
      <div data-deco data-section="x"></div>
    </body></html>`;
    expect(
      detectSiteProfile({ url: "https://farmrio-tanstack.deco.site", html }),
    ).toBe("commerce");
  });

  it("classifies a deco storefront on a custom domain with a vtexassets marker as commerce", () => {
    const html = `<html><body>
      <script src="https://store.vtexassets.com/arquivos/vtex.js"></script>
      <div data-deco data-section="x"></div>
    </body></html>`;
    expect(detectSiteProfile({ url: "https://www.farmrio.com.br", html })).toBe("commerce");
  });

  it("still classifies a genuine content site (no commerce marker) as content (#254/#255)", () => {
    const html = `<html><body>
      <article><h1>Blog post</h1><p>Just words, no commerce here.</p></article>
    </body></html>`;
    expect(detectSiteProfile({ url: "https://blog.example.com", html })).toBe("content");
  });

  it("falls back to profileForPlatform(detectPlatform(...)) when there is no HTML", () => {
    expect(detectSiteProfile({ url: "https://store.myvtex.com" })).toBe("commerce");
    expect(detectSiteProfile({ url: "https://www.example.com" })).toBe("content");
  });
});
