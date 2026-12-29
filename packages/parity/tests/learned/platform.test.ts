import { describe, expect, it } from "vitest";
import {
  detectPlatform,
  detectSiteProfile,
  profileForPlatform,
  siteProfileWithEvidence,
} from "../../src/learned/platform.ts";
import { LearnedSelectors, getLearnedSelectors } from "../../src/learned/repo.ts";
import { detectFromPage } from "../../src/intake/detect.ts";

const body = (inner: string) => `<html><body>${inner}</body></html>`;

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

  it("does not decide for a framework (deco) or an unknown platform (custom)", () => {
    expect(profileForPlatform("deco")).toBeNull();
    expect(profileForPlatform("custom")).toBeNull();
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

  it("detects VTEX FastStore from data-fs-* attributes, and agrees with the intake", () => {
    const html = body('<div data-fs-button="true"></div>'.repeat(6));
    expect(detectPlatform({ url: "https://www.x.com", html })).toBe("vtex-fs");
    expect(detectFromPage("https://www.x.com", html).platform).toBe("faststore");
  });

  it("Bootstrap's fs-* font-size classes are not FastStore (#916)", () => {
    const html = body('<p class="fs-5 mb-3">Text</p>'.repeat(20));
    expect(detectPlatform({ url: "https://www.x.com", html })).toBe("custom");
    expect(detectSiteProfile({ url: "https://www.x.com", html })).toBe("content");
    expect(detectFromPage("https://www.x.com", html)).toMatchObject({
      platform: "unknown",
      commerce: "unknown",
    });
  });

  it("detects Shopify from shopify-checkout meta", () => {
    const html = `<html><head><meta name="shopify-checkout-api-token" content="x"/></head></html>`;
    expect(detectPlatform({ url: "https://www.x.com", html })).toBe("shopify");
  });

  it.each([
    ["data-section holding a section path", '<div data-section="Images/Carousel.tsx"></div>'.repeat(4)],
    ["data-deco", '<div data-deco="view-product"></div>'.repeat(4)],
    [
      "bare data-section next to the Fresh runtime",
      `<script src="/_frsh/js/main.js"></script>${'<div data-section="Hero"></div>'.repeat(4)}`,
    ],
    [
      "bare data-section next to data-manifest-key",
      `<section data-manifest-key="site/sections/Hero.tsx"></section>${'<div data-section="Hero"></div>'.repeat(4)}`,
    ],
  ])("detects Deco from %s", (_name, inner) => {
    expect(detectPlatform({ url: "https://www.x.com", html: body(inner) })).toBe("deco");
  });

  it("a scroll-spy's data-section attributes are not Deco (#916)", () => {
    const html = body('<section data-section="about">About us</section>'.repeat(6));
    expect(detectPlatform({ url: "https://www.x.com", html })).toBe("custom");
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
      <img src="/on/demandware.static/Sites-Acme_BR-Site/-/default/logo.gif">
    </body></html>`;
    expect(detectPlatform({ url: "https://www.acme.com.br", html })).toBe("salesforce-commerce");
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
      detectSiteProfile({ url: "https://acme-tanstack.deco.site", html }),
    ).toBe("commerce");
  });

  it("classifies a deco storefront on a custom domain with a vtexassets marker as commerce", () => {
    const html = `<html><body>
      <script src="https://store.vtexassets.com/arquivos/vtex.js"></script>
      <div data-deco data-section="x"></div>
    </body></html>`;
    expect(detectSiteProfile({ url: "https://www.acme.com.br", html })).toBe("commerce");
  });

  it("still classifies a genuine content site (no commerce marker) as content (#254/#255)", () => {
    const html = `<html><body>
      <article><h1>Blog post</h1><p>Just words, no commerce here.</p></article>
    </body></html>`;
    expect(detectSiteProfile({ url: "https://blog.example.com", html })).toBe("content");
  });

  it("without HTML: a known platform's host decides, an unknown one is not evidence of content", () => {
    expect(detectSiteProfile({ url: "https://store.myvtex.com" })).toBe("commerce");
    expect(detectSiteProfile({ url: "https://www.example.com" })).toBe("commerce");
    expect(detectSiteProfile({ url: "https://www.example.com", html: "" })).toBe("commerce");
  });

  it("a client-rendered shell with nothing to read is not evidence of content", () => {
    const html = body('<noscript>Enable JavaScript</noscript><div id="root"></div><script>go()</script>');
    expect(detectSiteProfile({ url: "https://www.example.com", html })).toBe("commerce");
  });
});

describe("a store on a platform we do not know (#916)", () => {
  const url = "https://www.example.com/";
  const product = `<script type="application/ld+json">{"@type":"Product","name":"Mug","offers":{"price":"10"}}</script>`;

  it("cart and product markup: platform stays unknown, profile is commerce, evidence names the signal", () => {
    const html = body(`<header><a href="/cart">Cart</a></header>${product}<h2>Mug</h2>`);
    expect(detectPlatform({ url, html })).toBe("custom");
    expect(detectFromPage(url, html).commerce).toBe("unknown");
    const r = siteProfileWithEvidence({ url, html });
    expect(r.profile).toBe("commerce");
    expect(r.evidence).toMatch(/platform unknown.*\/cart/);
  });

  it("keeps the `custom` key, so an existing learned-selectors.json still applies", () => {
    const entry = { selector: ".buy", confirmedHosts: ["example.com"], successRate: 1, totalAttempts: 1, lastValidated: new Date().toISOString() };
    const lib = LearnedSelectors.parse({ schemaVersion: "0.1", platforms: { custom: { buyButton: [entry] } } });
    const platform = detectPlatform({ url, html: body('<a href="/cart">Cart</a>') });
    expect(getLearnedSelectors(lib, platform, "buyButton").map((e) => e.selector)).toEqual([".buy"]);
  });

  it.each([
    ["localised cart link", '<a href="/pt-br/carrinho/">Ver</a>'],
    ["absolute link, apex vs www", '<a href="https://example.com/checkout">Pay</a>'],
    ["cart drawer button", '<button aria-label="Abrir sacola"></button> Loja'],
    ["add-to-cart form", '<form action="/cart/add"><button>+</button></form>'],
    ["price and buy button", "<span>R$ 10</span><button>Comprar</button>"],
  ])("commerce from: %s", (_name, inner) => {
    expect(detectSiteProfile({ url, html: body(inner) })).toBe("commerce");
  });

  it.each([
    ['<a href="/cart.php">Ver</a>', "cart link /cart.php"],
    ['<a href="/carrinho.aspx">Ver</a>', "cart link /carrinho.aspx"],
    ['<a href="/checkout.html">Ver</a>', "cart link /checkout.html"],
    ['<a href="/index.php?route=checkout/cart">Ver</a>', "cart link /index.php?route=checkout/cart"],
    ['<a href="/loja/index.php?route=checkout%2Fcart&language=pt-br">Ver</a>', "cart link /loja/index.php?route=checkout/cart"],
    ['<a href="/loja/carrinho">Ver</a>', "cart link /loja/carrinho"],
    ['<a href="/pt/shop/cart/">Ver</a>', "cart link /pt/shop/cart/"],
    ["<button>Carrinho (0)</button>", "cart button"],
    ["<button>Cart</button>", "cart button"],
    ["<button><svg></svg>\n <span>Minha sacola</span><span>2</span></button>", "cart button"],
    ['<p>Mugs</p><a href="#" class="cart-toggle" aria-label="Open cart"></a>', "cart button"],
    ['<p>Mugs</p><a href="javascript:void(0)" aria-label="Carrinho de compras, 3 itens"></a>', "cart button"],
  ])("commerce from a server-rendered cart: %s", (inner, signal) => {
    const r = siteProfileWithEvidence({ url, html: body(`<h1>Mugs</h1>${inner}`) });
    expect(r).toEqual({ profile: "commerce", evidence: `platform unknown, store signal in the home HTML: ${signal}` });
  });

  // False positives: a content site must not be measured with the purchase journey (#254/#255).
  it.each([
    ["a price in the text", "<article><p>The ticket costs R$ 50,00 or $10.</p></article>"],
    ["a link to someone else's cart", '<p>Buy it <a href="https://shop.example.org/cart">here</a></p>'],
    ["an article and a tag about carts", '<a href="/blog/cart-tips">Cart tips</a><a href="/tag/checkout">x</a>'],
    ["a word that starts like cart", '<button aria-label="Cartão de visita">Cartão</button><a href="/cartoons">x</a>'],
    ["a product review with structured data", `${product}<article>Our review of the mug.</article>`],
    ["Bootstrap with a price", '<p class="fs-5">Plans from $10</p>'.repeat(8)],
    // One beside each form of cart the detector accepts.
    ["articles and files named after a cart", '<a href="/blog/cart">x</a><a href="/blog/cart.html">x</a><a href="/2024/05/shopping-cart.html">x</a><a href="/cart.js">x</a><a href="/cart.php-tutorial">x</a>'],
    ["a shop section with an article about carts", '<a href="/shop/cart-tips">x</a><a href="/loja/cartoons">x</a><a href="/news/shop/cart">x</a>'],
    ["a `route` parameter that is not a store's", '<a href="/index.php?route=blog/cart">x</a><a href="/docs/index.php?route=checkout/cart">x</a><a href="/docs?route=checkout/cart">x</a>'],
    ["another host's cart, in every form", '<a href="https://shop.example.org/cart.php">x</a><a href="https://shop.example.org/index.php?route=checkout/cart">x</a><a href="https://shop.example.org/shop/cart" aria-label="Open cart">x</a>'],
    ["a donation page that pays on another host", '<h1>Donate</h1><a href="https://pay.example.org/checkout">Donate $10</a><form action="https://pay.example.org/checkout.php"><button>Donate</button></form>'],
    ["a blog post titled Shopping cart", '<nav><a href="#shopping-cart">Shopping cart</a></nav><article><h1 id="shopping-cart">Shopping cart</h1><a href="#" aria-label="Share Shopping cart on social media">Share</a><button>Read more about the shopping cart</button></article>'],
    ["a cart button shown inside an article", "<article><p>The button we tested:</p><button>Cart</button></article>"],
    ["a cart in a code sample", '<p>Docs</p><pre><code>&lt;button&gt;Cart&lt;/button&gt; &lt;a href="/cart"&gt;</code></pre><pre><a href="/cart.php">/cart.php</a><button aria-label="Copy cart">Cart</button></pre><button>cart.js</button><button role="tab">Cart</button>'],
    ["a filter by the word", '<a href="#" class="filter" data-filter="cart">Cart</a>'],
    ["buttons whose text only contains the word", "<button>Cartão</button><button>Cart abandonment report</button><button>Golf cart rental</button>"],
  ])("content despite: %s", (_name, inner) => {
    expect(detectSiteProfile({ url, html: body(inner) })).toBe("content");
  });
});
