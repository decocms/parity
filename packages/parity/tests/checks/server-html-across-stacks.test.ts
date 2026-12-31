import { readFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serverHtmlParity } from "../../src/checks/server-html.ts";
import { planDecisionRules } from "../../src/diff/expected-divergence.ts";
import { productsDiffer } from "../../src/diff/product-identity.ts";
import { faststorePageSections } from "../../src/engine/platforms/faststore.ts";
import { vtexIoPageSections } from "../../src/engine/platforms/vtex.ts";
import { scoreChecks } from "../../src/engine/score-run.ts";
import type { MigrationPlan } from "../../src/migrate/plan.ts";
import type { CheckResult, ExpectedDivergence } from "../../src/types/schema.ts";
import { DECO_CAND, DECO_PROD } from "../fixtures/server-html/deco-to-deco.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePairedPages } from "../helpers/make-page-capture.ts";

/**
 * A product page as three stacks render it (#1067). Invented, in the shape each produces: VTEX IO (no section key,
 * each block's root carries its app's CSS handle and `blockClass`), FastStore on deco blocks (`<section
 * data-manifest-key>` around FastStore UI's `data-fs-*` components) and FastStore v4 (`data-fs-*` only, the outermost
 * one section-sized). Served on loopback and read back, as a capture would.
 */
interface Product {
  name: string;
  sku: string;
  price: string;
  sizes: string[];
  image: string;
  buy?: boolean;
}
const RUNNER: Product = {
  name: "Runner Shoe",
  sku: "1001",
  price: "199,90",
  sizes: ["38", "39", "40"],
  image: "runner",
};
const BOOT: Product = {
  name: "Trail Boot",
  sku: "2002",
  price: "349,00",
  sizes: ["P", "M", "G", "GG"],
  image: "boot",
};

const doc = (p: Product, body: string) =>
  `<!doctype html><html><head><title>${p.name}</title><script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "Product", name: p.name, sku: p.sku })}</script></head><body>${body}</body></html>`;
const CARDS = (cls: (part: string) => string) =>
  ["Sandal", "Loafer", "Sneaker", "Clog"]
    .map(
      (n, i) =>
        `<li ${cls("card")}><a href="/${n.toLowerCase()}/p"><img src="/img/${n.toLowerCase()}.jpg" alt="${n}" width="300" height="300"><h3>${n}</h3></a><span ${cls("price")}>R$ ${i + 1}9,90</span></li>`,
    )
    .join("");
const DESCRIPTION =
  "Made to last, with a cushioned sole for long days and a breathable upper that keeps the foot dry.";
const FOOTER_LINKS = `<a href="/help">Help center</a><a href="/returns">Returns policy</a><a href="/stores">Our stores</a>`;

function vtexIo(p: Product, o: { reviews?: boolean } = {}) {
  const h = (app: string, handle: string, block?: string) =>
    `class="vtex-${app}-x-${handle}${block ? ` vtex-${app}-x-${handle}--${block}` : ""}"`;
  return doc(
    p,
    `<div class="render-container render-route-store-product"><div class="render-provider"><div class="vtex-store__template bg-base"><div class="flex flex-column min-vh-100 w-100">
<div ${h("sticky-layout-0", "wrapper", "header")}><div ${h("flex-layout-0", "flexRow", "header-row")}><a ${h("store-components-3", "logoLink")} href="/"><img src="/arquivos/logo.png" alt="Acme store"></a><nav ${h("menu-2", "menuContainer")}><a href="/shoes">Shoes</a><a href="/bags">Bags and more</a></nav><input ${h("store-components-3", "searchBarInput")} placeholder="Search the store"></div></div>
<div class="flex flex-grow-1 w-100 flex-column">
<div ${h("breadcrumb-1", "container")}><a href="/">Home page</a><a href="/shoes">Shoes</a></div>
<div ${h("flex-layout-0", "flexRow", "product-main")}><div ${h("store-components-3", "productImagesContainer")}><img src="/arquivos/ids/${p.image}-1.jpg" alt="${p.name}" width="600" height="600"><img src="/arquivos/ids/${p.image}-2.jpg" alt="${p.name} side" width="600" height="600"></div><div ${h("flex-layout-0", "flexCol", "buy-box")}><h1 ${h("store-components-3", "productNameContainer")}><span ${h("store-components-3", "productBrand")}>${p.name}</span></h1><span ${h("product-price-1", "sellingPriceValue")}>R$ ${p.price}</span><span ${h("product-price-1", "installments")}>10x de R$ 19,99 sem juros</span><div ${h("store-components-3", "skuSelectorContainer")}>${p.sizes.map((s) => `<div ${h("store-components-3", "skuSelectorItem")} role="button">${s}</div>`).join("")}</div>${p.buy === false ? "" : `<button ${h("add-to-cart-button-0", "buttonDataContainer")}><span>Adicionar ao carrinho</span></button>`}</div></div>
<div ${h("store-components-3", "productDescriptionContainer")}><h2>Product details</h2><p>${DESCRIPTION}</p></div>
${o.reviews ? `<div ${h("reviews-and-ratings-3", "container")}><h2>Customer reviews</h2><p>Be the first to review this product and tell others.</p><button>Write a review</button></div>` : ""}
<div ${h("shelf-1", "relatedProducts")}><h2>Customers also viewed</h2><ul>${CARDS((part) => h("shelf-1", part === "card" ? "shelfItem" : "shelfPrice"))}</ul></div>
</div>
<div ${h("store-footer-2", "footerLayout")}>${FOOTER_LINKS}<p>Acme Ltd. All rights reserved.</p></div>
</div></div></div></div>`,
  );
}

/** FastStore UI inside deco's section wrapper. `order` reorders the sections after the product. */
function faststoreDeco(p: Product, o: { order?: string[] } = {}) {
  const section = (key: string, inner: string) =>
    `<section id="${key.toLowerCase()}" data-manifest-key="site/sections/${key}.tsx">${inner}</section>`;
  const tail: Record<string, string> = {
    ProductDescription: section(
      "ProductDescription",
      `<article data-fs-product-description><h2>Product details</h2><p>${DESCRIPTION}</p></article>`,
    ),
    ProductShelf: section(
      "ProductShelf",
      `<div data-fs-product-shelf><h2>Customers also viewed</h2><ul data-fs-product-shelf-items>${CARDS((part) => (part === "card" ? "data-fs-product-card" : "data-fs-price"))}</ul></div>`,
    ),
  };
  return doc(
    p,
    [
      section(
        "Header",
        `<header data-fs-navbar><a data-fs-logo href="/"><img src="/logo.svg" alt="Acme store"></a><nav data-fs-navbar-links><a href="/shoes">Shoes</a><a href="/bags">Bags and more</a></nav><input data-fs-search-input placeholder="Search the store"></header>`,
      ),
      section(
        "Breadcrumb",
        `<nav data-fs-breadcrumb aria-label="Breadcrumb"><ol><li><a href="/">Home page</a></li><li><a href="/shoes">Shoes</a></li></ol></nav>`,
      ),
      section(
        "ProductDetails",
        `<div data-fs-product-details><div data-fs-image-gallery><img src="/assets/${p.image}-1.webp" alt="${p.name}" width="720" height="720"><img src="/assets/${p.image}-2.webp" alt="${p.name} side" width="720" height="720"></div><div data-fs-product-details-info><h1 data-fs-product-title>${p.name}</h1><span data-fs-price data-fs-price-variant="spot">R$ ${p.price}</span><span data-fs-product-installments>10x de R$ 19,99 sem juros</span><fieldset data-fs-sku-selector>${p.sizes.map((s) => `<label><input type="radio" name="size" value="${s}">${s}</label>`).join("")}</fieldset>${p.buy === false ? "" : `<button data-fs-button data-fs-buy-button type="button">Adicionar ao carrinho</button>`}</div></div>`,
      ),
      ...(o.order ?? ["ProductDescription", "ProductShelf"]).map((k) => tail[k]),
      section(
        "Footer",
        `<footer data-fs-footer>${FOOTER_LINKS}<p>Acme Ltd. All rights reserved.</p></footer>`,
      ),
    ].join(""),
  );
}

/** FastStore v4: no section key; FastStore UI's `data-fs-*` on every component, a page wrapper around them. */
function faststoreV4(p: Product) {
  return doc(
    p,
    `<div id="__next"><div data-fs-layout><header data-fs-navbar class="section section-navbar"><a data-fs-logo href="/"><img src="/logo.svg" alt="Acme store"></a><nav data-fs-navbar-links><a href="/shoes">Shoes</a><a href="/bags">Bags and more</a></nav><input data-fs-search-input placeholder="Search the store"></header><main data-fs-content><nav data-fs-breadcrumb aria-label="Breadcrumb"><ol><li><a href="/">Home page</a></li><li><a href="/shoes">Shoes</a></li></ol></nav><section data-fs-product-details class="section section-product-details"><div data-fs-image-gallery><img src="/_next/image?url=${p.image}-1.jpg" alt="${p.name}" width="720" height="720"><img src="/_next/image?url=${p.image}-2.jpg" alt="${p.name} side" width="720" height="720"></div><h1 data-fs-product-title>${p.name}</h1><span data-fs-price>R$ ${p.price}</span><span data-fs-product-installments>10x de R$ 19,99 sem juros</span><fieldset data-fs-sku-selector>${p.sizes.map((s) => `<label><input type="radio" name="size" value="${s}">${s}</label>`).join("")}</fieldset><button data-fs-button data-fs-buy-button>Adicionar ao carrinho</button></section><section data-fs-product-description class="section section-product-description"><h2>Product details</h2><p>${DESCRIPTION}</p></section><section data-fs-product-shelf class="section section-product-shelf"><h2>Customers also viewed</h2><ul>${CARDS((part) => (part === "card" ? "data-fs-product-card" : "data-fs-price"))}</ul></section></main><footer data-fs-footer>${FOOTER_LINKS}<p>Acme Ltd. All rights reserved.</p></footer></div></div>`,
  );
}

const PAGES: Record<string, string> = {
  "/io/runner": vtexIo(RUNNER),
  "/io/runner-reviews": vtexIo(RUNNER, { reviews: true }),
  "/fs/runner": faststoreDeco(RUNNER),
  "/fs/boot": faststoreDeco(BOOT),
  "/fs/boot-no-buy": faststoreDeco({ ...BOOT, buy: false }),
  "/fs/runner-reordered": faststoreDeco(RUNNER, { order: ["ProductShelf", "ProductDescription"] }),
  "/v4/runner": faststoreV4(RUNNER),
  // Nothing in common with the IO page but the stack's markup: no section a reader would call the same.
  "/fs/other-site": doc(
    BOOT,
    ["Promo", "Lookbook", "Journal", "Contact"]
      .map(
        (k) =>
          `<section data-manifest-key="site/sections/${k}.tsx"><div data-fs-${k.toLowerCase()}><p>${k} words that only this side has, at some length.</p></div></section>`,
      )
      .join(""),
  ),
};

let server: Server;
let base = "";
beforeAll(async () => {
  server = createServer((req, res) => {
    const body = PAGES[req.url ?? ""];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    res.end(body ?? "");
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((ok) => server.close(() => ok())));

const served = async (path: string) => {
  const r = await fetch(`${base}${path}`);
  expect(r.status, path).toBe(200);
  return r.text();
};

/** Both sides of one product page, as captured: the server's bytes, and the page (the same: they render on the server). */
async function compare(
  prodPath: string,
  candPath: string,
  over: { differentProduct?: boolean | string[]; decisions?: ExpectedDivergence[] } = {},
): Promise<CheckResult> {
  const [prod, cand] = await Promise.all([served(prodPath), served(candPath)]);
  const p = makePairedPages({
    url: "https://example.com/runner-shoe/p",
    prodOver: { serverHtml: prod, html: prod },
    candOver: {
      finalUrl: "https://candidate.example.com/runner-shoe/p",
      serverHtml: cand,
      html: cand,
    },
  });
  return serverHtmlParity({
    ...makeContext({ prodPages: [p.prod], candPages: [p.cand] }),
    ...over,
  });
}
const structure = (r: CheckResult) =>
  (r.data?.pages as Array<{ structure?: Record<string, unknown> }>)[0]?.structure;
const live = (r: CheckResult) => r.issues.filter((i) => !i.inconclusive);

describe("a VTEX IO page and its FastStore port, by structure (#1067)", () => {
  it("the same product on two stacks is clean, every section found", async () => {
    const r = await compare("/io/runner", "/fs/runner");
    expect(live(r)).toEqual([]);
    expect(r.status).toBe("pass");
    const s = structure(r);
    // Floor: the two pages were split, each by its own platform, into the sections a reader sees.
    expect(s).toMatchObject({ platforms: { prod: "vtex", cand: "deco" }, pct: 100 });
    expect(s?.sections).toMatchObject({ prod: 6, cand: 6, paired: 6, moved: 0 });
    expect(s?.products).toBeUndefined();
  });

  it("the same product on FastStore v4 is clean too", async () => {
    const r = await compare("/io/runner", "/v4/runner");
    expect(live(r)).toEqual([]);
    const s = structure(r);
    expect(s).toMatchObject({ platforms: { prod: "vtex", cand: "vtex-fs" }, pct: 100 });
    expect(s?.sections).toMatchObject({ prod: 6, paired: 6 });
  });

  it("different products on the same page are clean: their names, prices, photos and sizes are not differences", async () => {
    const r = await compare("/io/runner", "/fs/boot");
    expect(live(r)).toEqual([]);
    expect(r.status).toBe("pass");
    const s = structure(r);
    expect(s).toMatchObject({ products: { differ: true, by: "name" }, pct: 100 });
    const note = r.issues.find((i) => i.id.startsWith("server-html:structure:"));
    expect(note?.summary).toContain("structure only: products differ");
  });

  it("different products with the buy button missing fail", async () => {
    const r = await compare("/io/runner", "/fs/boot-no-buy");
    expect(r.status).toBe("fail");
    expect(live(r).map((i) => i.id)).toEqual([
      "server-html:part-missing:buy-missing:/runner-shoe/p::mobile",
    ]);
    expect(live(r)[0]).toMatchObject({ severity: "high" });
  });

  it("declared different products compare the structure alone, and a missing button still fails", async () => {
    const same = await compare("/fs/runner", "/fs/runner", { differentProduct: true });
    expect(structure(same)).toMatchObject({ products: { differ: true, by: "declared" }, pct: 100 });
    expect(live(same)).toEqual([]);
    const lost = await compare("/fs/boot", "/fs/boot-no-buy", {
      differentProduct: ["/runner-shoe/p"],
    });
    expect(lost.status).toBe("fail");
  });

  it("reordered sections are reported once, as one finding naming them", async () => {
    const r = await compare("/io/runner", "/fs/runner-reordered");
    const found = live(r);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      id: "server-html:sections-reordered:/runner-shoe/p::mobile",
      severity: "medium",
    });
    expect(structure(r)?.sections).toMatchObject({ paired: 6, moved: 1 });
  });

  it("a section left out by decision is listed with who decided and why, and both figures are shown", async () => {
    const plan = {
      components: [
        {
          name: "reviews-and-ratings",
          status: "skipped",
          statusSource: "human",
          reference: { url: "", selector: null, note: "third-party reviews app, not ported" },
        },
      ],
    } as unknown as MigrationPlan;
    const decisions = planDecisionRules(plan);
    const r = await compare("/io/runner-reviews", "/fs/runner", { decisions });
    const s = structure(r);
    expect(s).toMatchObject({ pct: 100, pctWithLeftOut: 85 });
    expect(s?.leftOut).toEqual([
      {
        section: "reviews-and-ratings/container",
        decision: "plan skipped (set by human): third-party reviews app, not ported",
      },
    ]);
    // Still filed: the score accepts it from the same plan row, and keeps it in the raw figure.
    const missing = live(r);
    expect(missing.map((i) => i.id)).toEqual([
      "server-html:section-missing:reviews-and-ratings/container:/runner-shoe/p::mobile",
    ]);
    const scored = scoreChecks([r], {}, makeContext({}), decisions);
    // The finding, and the note that lists it beside the figures (a note costs nothing either way).
    expect(r.issues.filter((i) => i.accepted).map((i) => i.id.split(":")[1])).toEqual([
      "section-missing",
      "structure",
    ]);
    expect(scored.acceptance.accepted).toBe(2);
    expect(scored.verdict.rawScore).toBeLessThan(scored.verdict.score);
  });

  it("without the decision the same missing section costs the page", async () => {
    const r = await compare("/io/runner-reviews", "/fs/runner");
    expect(structure(r)).toMatchObject({ pct: 85 });
    expect(structure(r)?.leftOut).toBeUndefined();
    expect(r.status).toBe("warn");
  });
});

describe("what cannot be told is said, never passed", () => {
  it("two pages with no section in common are unaligned, with what each side holds", async () => {
    const r = await compare("/io/runner", "/fs/other-site");
    expect(live(r)).toEqual([]);
    const [u] = r.issues.filter((i) => i.id.startsWith("server-html:sections-unaligned:"));
    expect(u).toMatchObject({ inconclusive: true });
    expect(u?.details).toContain("prod (vtex): wrapper--header, breadcrumb/container");
    expect(u?.details).toContain("cand (deco): Promo, Lookbook, Journal, Contact");
    expect(structure(r)).toMatchObject({ unaligned: true });
    // Not a pass, and the page is not counted as judged.
    expect(r.status).toBe("warn");
    expect(r).toMatchObject({ compared: 0, inconclusive: 1 });
  });
});

describe("which product a page shows", () => {
  const ld = (o: object) =>
    `<script type="application/ld+json">${JSON.stringify({ "@type": "Product", ...o })}</script>`;
  it("the same name is the same product, whatever the new platform numbered it", () => {
    expect(
      productsDiffer(
        "/p",
        ld({ name: "Runner", sku: "1" }),
        ld({ name: "Runner", sku: "9" }),
        undefined,
      ),
    ).toBeNull();
    expect(
      productsDiffer("/p", ld({ name: "Runner" }), ld({ name: "Boot" }), undefined),
    ).toMatchObject({ by: "name" });
    expect(productsDiffer("/p", ld({ sku: "1" }), ld({ sku: "9" }), undefined)).toMatchObject({
      by: "id",
    });
  });
  it("says nothing of a page that does not declare one product on each side, unless told", () => {
    const listing = ld({ name: "A" }) + ld({ name: "B" });
    expect(productsDiffer("/c", listing, ld({ name: "C" }), undefined)).toBeNull();
    expect(productsDiffer("/c", "<p>x</p>", "<p>y</p>", undefined)).toBeNull();
    expect(productsDiffer("/c", "<p>x</p>", "<p>y</p>", ["/c"])).toEqual({ by: "declared" });
    expect(productsDiffer("/d", "<p>x</p>", "<p>y</p>", ["/c"])).toBeNull();
  });
});

describe("each platform's section root", () => {
  it("VTEX IO: the block's blockClass, else its app and handle; a plain class is no root", () => {
    const io = (c: string) => vtexIoPageSections.nameOf("div", { class: c });
    expect(io("vtex-flex-layout-0-x-flexRow vtex-flex-layout-0-x-flexRow--home-banner")).toBe(
      "flexRow--home-banner",
    );
    expect(io("vtex-store-components-3-x-container")).toBe("store-components/container");
    expect(io("vtex-store__template bg-base")).toBeNull();
  });
  it("FastStore: the first data-fs-* that is not a page wrapper", () => {
    const fs = (a: Record<string, string>) => faststorePageSections.nameOf("div", a);
    expect(fs({ "data-fs-product-shelf": "", "data-fs-content": "" })).toBe("product-shelf");
    expect(fs({ "data-fs-home": "" })).toBeNull();
    expect(fs({ "data-section": "Hero" })).toBe("Hero");
  });
});

describe("a deco to deco page", () => {
  const expected = JSON.parse(
    readFileSync(
      join(import.meta.dirname, "../fixtures/server-html/deco-to-deco.expected.json"),
      "utf8",
    ),
  ) as Record<"plain" | "keep", CheckResult>;
  const run = (keep: boolean, over: { decisions?: ExpectedDivergence[] } = {}) => {
    const p = makePairedPages({
      prodOver: DECO_PROD,
      candOver: { finalUrl: "https://candidate.example.com/", ...DECO_CAND },
    });
    const r = serverHtmlParity({
      ...makeContext({ prodPages: [p.prod], candPages: [p.cand] }),
      keepRendering: keep,
      ...over,
    });
    return JSON.parse(JSON.stringify({ ...r, durationMs: 0 }));
  };

  it("comes out byte for byte as before the stacks were told apart, plan or none", () => {
    // Floor: the pinned results hold findings, so equal is a statement about them.
    expect(expected.plain.issues.length).toBeGreaterThan(1);
    expect(expected.keep.issues.length).toBeGreaterThan(1);
    expect(JSON.stringify(run(false))).toBe(JSON.stringify(expected.plain));
    expect(JSON.stringify(run(true))).toBe(JSON.stringify(expected.keep));
    const decisions = [{ match: "Shelf", note: "plan as-is (set by human): kept" }];
    expect(JSON.stringify(run(true, { decisions }))).toBe(JSON.stringify(expected.keep));
  });
});
