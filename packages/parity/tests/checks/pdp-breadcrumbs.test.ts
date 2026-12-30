import { describe, expect, it } from "vitest";
import { pdpBreadcrumbs } from "../../src/checks/pdp-breadcrumbs.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

const HTML_WITH_BREADCRUMB = `<html><body><nav aria-label="Breadcrumb"><a href="/">Home</a></nav><h1>Product</h1></body></html>`;
const HTML_NO_BREADCRUMB = "<html><body><h1>Product</h1></body></html>";

describe("pdpBreadcrumbs", () => {
  it("recognises VTEX's canonical /<slug>/p as a PDP, and a category path as not one", () => {
    const at = (url: string) =>
      pdpBreadcrumbs(
        makeContext({
          candPages: [makePageCapture({ url, html: HTML_NO_BREADCRUMB, side: "cand" })],
        }),
      );
    expect(at("https://x.com/vestido-azul-123/p").issues).toHaveLength(1);
    expect(at("https://x.com/vestido-azul-123/p?skuId=9").issues).toHaveLength(1);
    expect(at("https://x.com/vestidos").status).toBe("skipped");
    expect(at("https://x.com/promo/pt").status).toBe("skipped");
  });

  it("skipped when no PDP pages captured", () => {
    const r = pdpBreadcrumbs(makeContext());
    expect(r.status).toBe("skipped");
  });

  it("single-site: medium issue when PDP has no breadcrumb signal", () => {
    const r = pdpBreadcrumbs(
      makeContext({
        candPages: [
          makePageCapture({
            url: "https://x.com/product/p",
            html: HTML_NO_BREADCRUMB,
            side: "cand",
          }),
        ],
      }),
    );
    expect(r.status).toBe("warn");
    expect(r.issues[0]?.severity).toBe("medium");
    expect(r.issues[0]?.category).toBe("seo");
  });

  it("single-site: pass when PDP has breadcrumb markup", () => {
    const r = pdpBreadcrumbs(
      makeContext({
        candPages: [
          makePageCapture({
            url: "https://x.com/product/p",
            html: HTML_WITH_BREADCRUMB,
            side: "cand",
          }),
        ],
      }),
    );
    expect(r.status).toBe("pass");
    expect(r.issues.length).toBe(0);
  });

  it("comparative: issue when prod has breadcrumbs but cand doesn't", () => {
    const r = pdpBreadcrumbs(
      makeContext({
        prodPages: [
          makePageCapture({
            url: "https://x.com/product/p",
            html: HTML_WITH_BREADCRUMB,
            side: "prod",
            viewport: "mobile",
          }),
        ],
        candPages: [
          makePageCapture({
            url: "https://cand.com/product/p",
            html: HTML_NO_BREADCRUMB,
            side: "cand",
            viewport: "mobile",
          }),
        ],
      }),
    );
    expect(r.status).toBe("warn");
    expect(r.issues.some((i) => i.id.includes("lost"))).toBe(true);
  });

  it("comparative: pass when neither side has breadcrumbs", () => {
    const r = pdpBreadcrumbs(
      makeContext({
        prodPages: [
          makePageCapture({
            url: "https://x.com/product/p",
            html: HTML_NO_BREADCRUMB,
            side: "prod",
            viewport: "mobile",
          }),
        ],
        candPages: [
          makePageCapture({
            url: "https://cand.com/product/p",
            html: HTML_NO_BREADCRUMB,
            side: "cand",
            viewport: "mobile",
          }),
        ],
      }),
    );
    expect(r.status).toBe("pass");
    expect(r.issues.length).toBe(0);
  });

  it("ignores non-PDP pages entirely", () => {
    const r = pdpBreadcrumbs(
      makeContext({
        candPages: [
          makePageCapture({ url: "https://x.com/", html: HTML_NO_BREADCRUMB, side: "cand" }),
        ],
      }),
    );
    expect(r.status).toBe("skipped");
  });

  describe("product URL shapes other than /p", () => {
    const LD = `<script type="application/ld+json">{"@type":"Product","name":"x"}</script>`;
    const cap = (side: "prod" | "cand", path: string, html: string) =>
      makePageCapture({ url: `https://${side}.example.com${path}`, html, side });

    it("judges /produto/<slug>", () => {
      const r = pdpBreadcrumbs(
        makeContext({ candPages: [cap("cand", "/produto/camisa", HTML_NO_BREADCRUMB)] }),
      );
      expect(r.issues).toHaveLength(1);
    });

    it("judges /produtos/<slug> when either side proves it is a product", () => {
      const r = pdpBreadcrumbs(
        makeContext({
          prodPages: [cap("prod", "/produtos/camisa", LD + HTML_WITH_BREADCRUMB)],
          candPages: [cap("cand", "/produtos/camisa", HTML_NO_BREADCRUMB)],
        }),
      );
      expect(r.issues.map((i) => i.id)).toEqual(["pdp-breadcrumbs:mobile:lost"]);
    });

    it("FALSE POSITIVE: /produtos/<category> and /products are listings: skipped, saying why", () => {
      const at = (path: string) =>
        pdpBreadcrumbs(makeContext({ candPages: [cap("cand", path, HTML_NO_BREADCRUMB)] }));
      expect(at("/products/").status).toBe("skipped");
      const r = at("/produtos/camisas");
      expect(r.status).toBe("skipped");
      expect(r.summary).toContain("1 página(s) com URL que pode ser de produto ou de categoria");
    });
  });
});
