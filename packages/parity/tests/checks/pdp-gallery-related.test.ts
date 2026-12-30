import { describe, expect, it } from "vitest";
import { hasProductEvidence } from "../../src/checks/lib/product-evidence.ts";
import { pdpGalleryRelated } from "../../src/checks/pdp-gallery-related.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

const PDP_URL = "https://example.com/p/some-product";

const PRODUCT_LD = `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Camiseta","offers":{"@type":"Offer","price":"99.90"}}</script>`;

const FULL_PDP_HTML = `
<html><head>${PRODUCT_LD}</head><body>
  <div data-gallery-main><img src="/main.jpg"></div>
  <div data-gallery-thumb><img src="/thumb.jpg"></div>
  <section data-related-products>Você também pode gostar</section>
</body></html>
`;

const PDP_NO_RELATED_HTML = `<html><head>${PRODUCT_LD}</head><body>
  <div data-gallery-main><img src="/main.jpg"></div>
  <div data-gallery-thumb><img src="/thumb.jpg"></div>
</body></html>`;

const BAD_PDP_HTML = "<html><body>Just the title</body></html>";

// acme.com's blog ("The Acme Journal") lives at `/the-journal/<slug>/p` — the
// VTEX PDP URL shape — and both sides render it identically: editorial sections,
// no price, no buy button, no related-products shelf.
const BLOG_POST_URL = "https://www.acme.com/the-journal/um-post-de-exemplo-com-slug-longo/p";
const BLOG_POST_HTML = `<html><head><meta property="og:type" content="article"></head><body>
  <article><h1>Um post de exemplo</h1><p>…</p></article>
  <section><h2>Mais histórias</h2><a href="/the-journal/exemplo/p">Exemplo</a></section>
</body></html>`;

describe("hasProductEvidence", () => {
  it.each([
    ["JSON-LD Product", `<html><head>${PRODUCT_LD}</head></html>`],
    ["og:type product", `<meta property="og:type" content="product">`],
    ["deco add-to-cart", `<button data-deco="add-to-cart">Comprar</button>`],
    [
      "price + buy button",
      `<span>R$ 99,90</span><button class="x"><span>Adicionar à sacola</span></button>`,
    ],
  ])("reconhece %s", (_, html) => {
    expect(hasProductEvidence(html)).toBe(true);
  });

  it("não reconhece um post de blog nem uma página com preço mas sem botão de compra", () => {
    expect(hasProductEvidence(BLOG_POST_HTML)).toBe(false);
    expect(hasProductEvidence("<p>Frete grátis acima de R$ 299</p>")).toBe(false);
  });
});

describe("pdpGalleryRelated", () => {
  it("skipa quando nenhuma PDP foi capturada", () => {
    const r = pdpGalleryRelated(makeContext());
    expect(r.status).toBe("skipped");
  });

  it("passa quando ambos PDPs têm gallery main, thumbs, e related", () => {
    const r = pdpGalleryRelated(
      makeContext({
        prodPages: [makePageCapture({ url: PDP_URL, html: FULL_PDP_HTML, side: "prod" })],
        candPages: [makePageCapture({ url: PDP_URL, html: FULL_PDP_HTML, side: "cand" })],
      }),
    );
    expect(r.status).toBe("pass");
  });

  it("critical quando gallery main desapareceu em cand (prod prova que é PDP)", () => {
    const r = pdpGalleryRelated(
      makeContext({
        prodPages: [makePageCapture({ url: PDP_URL, html: FULL_PDP_HTML, side: "prod" })],
        candPages: [makePageCapture({ url: PDP_URL, html: BAD_PDP_HTML, side: "cand" })],
      }),
    );
    expect(r.status).toBe("fail");
    expect(r.issues.some((i) => i.severity === "critical")).toBe(true);
  });

  it("medium quando related-products ausente em cand e presente em prod", () => {
    const r = pdpGalleryRelated(
      makeContext({
        prodPages: [makePageCapture({ url: PDP_URL, html: FULL_PDP_HTML, side: "prod" })],
        candPages: [makePageCapture({ url: PDP_URL, html: PDP_NO_RELATED_HTML, side: "cand" })],
      }),
    );
    expect(r.issues.map((i) => i.id)).toEqual(["pdp-gallery:mobile:lost-related"]);
  });

  it("ainda compara PDPs de produtos diferentes (purchase-journey) pelo viewport", () => {
    const r = pdpGalleryRelated(
      makeContext({
        prodPages: [
          makePageCapture({ url: "https://example.com/a/p", html: FULL_PDP_HTML, side: "prod" }),
        ],
        candPages: [
          makePageCapture({
            url: "https://cand.example.com/b/p",
            html: PDP_NO_RELATED_HTML,
            side: "cand",
          }),
        ],
      }),
    );
    expect(r.issues.map((i) => i.id)).toEqual(["pdp-gallery:mobile:lost-related"]);
  });

  it("store-d: post de blog em /p não é PDP — nada a reportar, nem contra a PDP real de prod", () => {
    const prodPdp = makePageCapture({
      url: "https://www.acme.com/camiseta/p",
      html: FULL_PDP_HTML,
      side: "prod",
    });
    const r = pdpGalleryRelated(
      makeContext({
        prodPages: [
          prodPdp,
          makePageCapture({ url: BLOG_POST_URL, html: BLOG_POST_HTML, side: "prod" }),
        ],
        candPages: [
          makePageCapture({
            url: BLOG_POST_URL.replace("www.acme.com", "acme-store.deco.site"),
            html: BLOG_POST_HTML,
            side: "cand",
          }),
        ],
      }),
    );
    expect(r.issues).toEqual([]);
  });

  it("PDP de cand sem contraparte em prod num run comparativo → inconclusive, não finding", () => {
    const r = pdpGalleryRelated(
      makeContext({
        prodPages: [makePageCapture({ url: "https://example.com/", side: "prod" })],
        candPages: [makePageCapture({ url: PDP_URL, html: PDP_NO_RELATED_HTML, side: "cand" })],
      }),
    );
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]?.inconclusive).toBe(true);
    expect(r.status).toBe("pass");
  });

  it("single-site (e2e) ainda cobra related de uma PDP real", () => {
    const r = pdpGalleryRelated(
      makeContext({
        candPages: [makePageCapture({ url: PDP_URL, html: PDP_NO_RELATED_HTML, side: "cand" })],
      }),
    );
    expect(r.issues.map((i) => i.id)).toEqual(["pdp-gallery:mobile:no-related"]);
  });

  it("judges /produto/ and proven /produtos/ PDPs", () => {
    for (const path of ["/produto/camisa", "/produtos/camisa"]) {
      const url = `https://example.com${path}`;
      const r = pdpGalleryRelated(
        makeContext({
          prodPages: [makePageCapture({ url, html: FULL_PDP_HTML, side: "prod" })],
          candPages: [makePageCapture({ url, html: BAD_PDP_HTML, side: "cand" })],
        }),
      );
      expect(r.issues.some((i) => i.id.endsWith(":lost-main"))).toBe(true);
    }
  });

  it("FALSE POSITIVE: /produtos/<category> with buy buttons on its cards is not a PDP without a gallery", () => {
    const r = pdpGalleryRelated(
      makeContext({
        candPages: [
          makePageCapture({
            url: "https://example.com/produtos/camisas",
            html: "<ul><li>R$ 10 <button>Comprar</button></li><li>R$ 20 <button>Comprar</button></li></ul>",
            side: "cand",
          }),
        ],
      }),
    );
    expect(r.status).toBe("skipped");
    expect(r.issues).toEqual([]);
  });
});
