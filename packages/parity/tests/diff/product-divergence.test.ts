import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { htmlStructuralDiff } from "../../src/checks/html-structural.ts";
import { metaSeoParity } from "../../src/checks/meta-seo.ts";
import { serverHtmlParity } from "../../src/checks/server-html.ts";
import { applyProductDivergence } from "../../src/diff/expected-divergence.ts";
import { productMatch } from "../../src/diff/product-identity.ts";
import { detectRunCaveats } from "../../src/engine/run-context.ts";
import { scoreChecks } from "../../src/engine/score-run.ts";
import { productsLine } from "../../src/hub/page-loop-steps.ts";
import { pageScoresOfRecord } from "../../src/migrate/page-score.ts";
import type { CheckResult, Issue } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePairedPages } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { JUDGED } from "../helpers/page-groups.ts";

/** One product page; everything a catalog decides is a parameter, everything the theme decides is fixed. */
function pdp(o: {
  name: string;
  sku: string;
  price: string;
  thumbs: number;
  sizes: string[];
  buy?: boolean;
  gallery?: boolean;
}): string {
  const ld = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: o.name,
    sku: o.sku,
    image: `https://example.com/img/${o.sku}.jpg`,
    description: `About ${o.name}`,
    offers: { "@type": "Offer", price: o.price, priceCurrency: "BRL" },
  };
  const thumbs = Array.from(
    { length: o.thumbs },
    (_, i) => `<li><img class="thumb" src="/img/${o.sku}-${i}.jpg" alt="${o.name} ${i}"></li>`,
  ).join("");
  return `<html><head><title>${o.name} | Acme</title>
<meta name="description" content="Buy ${o.name} at Acme">
<meta property="og:image" content="https://example.com/img/${o.sku}.jpg">
<script type="application/ld+json">${JSON.stringify(ld)}</script></head>
<body><header><nav><a href="/">Acme</a><a href="/c/shoes">Shoes</a></nav></header>
<main>
${o.gallery === false ? "" : `<section class="product-gallery"><img class="main-image" src="/img/${o.sku}.jpg" alt="${o.name}"><ul class="thumbs">${thumbs}</ul></section>`}
<section class="product-details"><h1>${o.name}</h1><p class="price">R$ ${o.price}</p>
<div class="sku-selector">${o.sizes.map((s) => `<button>${s}</button>`).join("")}</div>
${o.buy === false ? "" : '<button class="buy-button">Comprar</button>'}
<form class="shipping"><input name="cep"><button>Calcular frete</button></form></section>
<section class="description"><h2>Description</h2><p>About ${o.name}, a fine thing.</p></section>
</main><footer><p>Acme footer</p></footer></body></html>`;
}

const RUNNER = {
  name: "Runner Shoe",
  sku: "1001",
  price: "199.90",
  thumbs: 5,
  sizes: ["34", "35", "36", "37", "38", "39", "40", "41", "42", "43", "44", "45"],
};
const BOOT = { name: "Trail Boot", sku: "77", price: "349.00", thumbs: 2, sizes: ["P", "M"] };

const PATH = "/runner-shoe/p";
async function measure(prodHtml: string, candHtml: string) {
  const p = makePairedPages({
    url: `https://example.com${PATH}`,
    prodOver: { html: prodHtml, serverHtml: prodHtml },
    candOver: {
      url: `https://cand.example.com${PATH}`,
      finalUrl: `https://cand.example.com${PATH}`,
      html: candHtml,
      serverHtml: candHtml,
    },
  });
  const ctx = makeContext({ prodPages: [p.prod], candPages: [p.cand] });
  const checks: CheckResult[] = [
    metaSeoParity(ctx),
    htmlStructuralDiff(ctx),
    serverHtmlParity(ctx),
  ];
  return { checks, ...scoreChecks(checks, {}, ctx) };
}
const live = (issues: Issue[]) => issues.filter((i) => !i.inconclusive);
const ids = (issues: Issue[]) => issues.map((i) => i.id.replace(/:\/.*$/, ""));

describe("productMatch: same, different, unknown (#1067)", () => {
  const ld = (o: Record<string, unknown>, extra = "") =>
    `<html><head>${extra}<script type="application/ld+json">${JSON.stringify({ "@type": "Product", ...o })}</script></head></html>`;

  it("a shared id is the same product, another name is another, no word is unknown", () => {
    expect(
      productMatch("/p", ld({ sku: "1", name: "A" }), ld({ sku: "1", name: "B" }), undefined),
    ).toEqual({
      answer: "same",
      by: "id",
    });
    expect(
      productMatch("/p", ld({ name: "Runner" }), ld({ name: "Boot" }), undefined),
    ).toMatchObject({
      answer: "different",
      by: "name",
    });
    expect(productMatch("/p", ld({ name: "Runner" }), "<p>no product</p>", undefined)).toEqual({
      answer: "unknown",
    });
  });

  it("reads microdata and og ids, and the canonical when no name settles it", () => {
    const micro = (sku: string, canonical: string) =>
      `<html><head><link rel="canonical" href="${canonical}"></head><body><div itemscope itemtype="https://schema.org/Product"><meta itemprop="sku" content="${sku}"></div></body></html>`;
    expect(productMatch("/p", micro("1", "/a/p"), micro("1", "/b/p"), undefined)).toMatchObject({
      answer: "same",
    });
    // Renumbered ids, same canonical path on each side's own host: the same product.
    expect(
      productMatch(
        "/p",
        micro("1", "https://example.com/a/p"),
        micro("9", "https://cand.example.com/a/p/"),
        undefined,
      ),
    ).toEqual({ answer: "same", by: "canonical" });
    expect(productMatch("/p", micro("1", "/a/p"), micro("9", "/b/p"), undefined)).toMatchObject({
      answer: "different",
      by: "id",
      prod: "1",
      cand: "9",
    });
    const og = '<meta property="product:retailer_item_id" content="SKU-5">';
    expect(productMatch("/p", ld({}, og), ld({}, og), undefined)).toEqual({
      answer: "same",
      by: "id",
    });
  });

  it("the canonical never overrides two names that differ: a side may echo the requested path", () => {
    const c = '<link rel="canonical" href="/x/p">';
    expect(productMatch("/p", ld({ name: "A" }, c), ld({ name: "B" }, c), undefined)).toMatchObject(
      {
        answer: "different",
      },
    );
  });

  it("a shelf in microdata says no product, and does not make two products one", () => {
    const shelf = (...skus: string[]) =>
      skus.map((s) => `<li><meta itemprop="sku" content="${s}"></li>`).join("");
    expect(productMatch("/c", shelf("1", "2"), shelf("3", "4"), undefined)).toEqual({
      answer: "unknown",
    });
    const page = (name: string, sku: string) => `${ld({ name, sku })}${shelf("8", "9")}`;
    expect(productMatch("/p", page("Runner", "1"), page("Boot", "2"), undefined)).toMatchObject({
      answer: "different",
    });
  });

  it("a listing says no single product", () => {
    const listing = `<script type="application/ld+json">${JSON.stringify([
      { "@type": "Product", name: "A" },
      { "@type": "Product", name: "B" },
    ])}</script>`;
    expect(productMatch("/c", listing, ld({ name: "C" }), undefined)).toEqual({
      answer: "unknown",
    });
  });
});

describe("two product pages that show different products (#1067)", () => {
  it("false positive: two different products on the same page give no defect", async () => {
    const same = await measure(pdp(RUNNER), pdp(RUNNER));
    const other = await measure(pdp(RUNNER), pdp(BOOT));
    // The same theme twice, with the same product: nothing at all.
    expect(live(same.allIssues)).toEqual([]);
    expect(same.products).toEqual([]);
    // Another product: the product's values were filed and set aside, not lost.
    const entry = other.products[0];
    expect(other.products).toHaveLength(1);
    expect(entry).toMatchObject({
      page: PATH,
      by: "name",
      prod: "runner shoe",
      cand: "trail boot",
      comparable: true,
    });
    // Floor: the kinds this fixture provokes were all seen, so the empty live list below compared something.
    expect(ids(entry?.notCompared.map((n) => ({ id: n.id }) as Issue) ?? []).sort()).toEqual([
      "html-structural:counts",
      "meta-seo",
    ]);
    expect(live(other.allIssues)).toEqual([]);
    expect(other.verdict.score).toBe(same.verdict.score);
    for (const c of other.checks) expect(c.status, c.name).not.toBe("fail");
    const set = other.allIssues.find((i) => i.id.startsWith("meta-seo:"));
    expect(set?.details).toMatch(/^Not compared: the two sides show different products \(by name/);
  });

  it("the same product with a wrong price is still a defect", async () => {
    const r = await measure(pdp(RUNNER), pdp({ ...RUNNER, price: "99.90" }));
    expect(r.products).toEqual([]);
    // The price differs in the JSON-LD and on the page: the HTML note is there, and nothing was set aside.
    const changed: Issue = {
      id: `seo:jsonld-product-changed:${PATH}::mobile`,
      severity: "medium",
      category: "seo",
      check: "seo-deep-audit",
      page: `${PATH}::mobile`,
      summary: "offers.price changed",
    };
    const seo: CheckResult = {
      name: "seo-deep-audit",
      status: "warn",
      severity: "medium",
      durationMs: 0,
      summary: "",
      issues: [changed],
    };
    const matches = new Map([
      [PATH, productMatch(PATH, pdp(RUNNER), pdp({ ...RUNNER, price: "99.90" }), undefined)],
    ]);
    expect(matches.get(PATH)).toEqual({ answer: "same", by: "id" });
    expect(applyProductDivergence([seo], matches)).toEqual([]);
    expect(changed.inconclusive).toBeUndefined();
    // And across products the same finding is set aside.
    const other = { ...changed, id: `${changed.id}x` };
    const seo2 = { ...seo, issues: [other] };
    applyProductDivergence(
      [seo2],
      new Map([[PATH, productMatch(PATH, pdp(RUNNER), pdp(BOOT), undefined)]]),
    );
    expect(other.inconclusive).toBe(true);
  });

  it("two different products with a missing buy button or gallery still give a defect", async () => {
    const r = await measure(pdp(RUNNER), pdp({ ...BOOT, buy: false, gallery: false }));
    expect(r.products[0]?.by).toBe("name");
    const missing = live(r.allIssues).map((i) => i.id);
    expect(missing).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^server-html:part-missing:buy-missing:/),
        expect.stringMatching(/^server-html:part-missing:gallery:/),
        expect.stringMatching(/^server-html:section-missing:/),
      ]),
    );
    expect(r.verdict.score).toBeLessThan(100);
  });

  it("a title cand lost is a defect even across products", async () => {
    const noTitle = pdp(BOOT).replace(/<title>.*<\/title>/, "");
    const r = await measure(pdp(RUNNER), noTitle);
    expect(live(r.allIssues).map((i) => i.id)).toContain(`meta-seo:${PATH}::mobile`);
  });

  it("a critical finding is never set aside", () => {
    const crit: Issue = {
      id: `visual:heatmap:${PATH}::mobile:0`,
      severity: "critical",
      category: "visual",
      check: "visual-regression-keyframes",
      page: `${PATH}::mobile`,
      summary: "[image-source] hero",
    };
    const img: Issue = { ...crit, id: `${crit.id}1`, severity: "high" };
    const check: CheckResult = {
      name: "visual-regression-keyframes",
      status: "fail",
      severity: "high",
      durationMs: 0,
      summary: "",
      issues: [crit, img],
    };
    applyProductDivergence([check], new Map([[PATH, { answer: "different", by: "declared" }]]));
    expect(crit.inconclusive).toBeUndefined();
    expect(img.inconclusive).toBe(true);
    expect(check.status).toBe("fail");
  });

  it("nothing comparable left is not judged, never a pass, and says so beside the score", () => {
    const counts: Issue = {
      id: `html-structural:counts:${PATH}::mobile`,
      severity: "high",
      category: "functional",
      check: "html-structural-diff",
      page: `${PATH}::mobile`,
      summary: "counts",
    };
    const check: CheckResult = {
      name: "html-structural-diff",
      status: "fail",
      severity: "high",
      durationMs: 0,
      summary: "",
      issues: [counts],
      compared: 1,
      passed: 0,
      unit: "page-pair",
    };
    const products = applyProductDivergence(
      [check],
      new Map([[PATH, { answer: "different", by: "declared" }]]),
    );
    expect(products).toEqual([
      expect.objectContaining({
        page: PATH,
        comparable: false,
        notCompared: [expect.objectContaining({ id: counts.id })],
      }),
    ]);
    expect(check).toMatchObject({ status: "warn", compared: 0, inconclusive: 1, passed: 0 });
    const caveat = detectRunCaveats({
      prodUrl: "https://example.com",
      candUrl: "https://cand.example.com",
      prodPages: [],
      candPages: [],
      products,
    } as never).find((c) => c.id === "products-differ");
    expect(caveat?.summary).toContain(`nothing comparable left on ${PATH}`);
    expect(caveat?.detail).toContain("declared with --different-product");
  });

  it("an unknown product compares exactly as before", async () => {
    const noLd = (h: string) =>
      h.replace(/<script type="application\/ld\+json">.*?<\/script>/s, "");
    const r = await measure(noLd(pdp(RUNNER)), noLd(pdp(BOOT)));
    expect(r.products).toEqual([]);
    expect(live(r.allIssues).map((i) => i.id.split(":")[0])).toEqual(
      expect.arrayContaining(["meta-seo", "html-structural"]),
    );
  });
});

describe("what reads a run with different products (#1067)", () => {
  /** A migration dir with one run of the page; `products` is what the run wrote. */
  function withRun(products: unknown) {
    const t = makeTmpDir("diff-products-");
    const dir = join(t.path, ".parity");
    const json = (p: string, v: unknown) => {
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, JSON.stringify(v));
    };
    json(join(dir, "migration-plan.json"), {
      url: "https://www.example.com",
      components: [],
      pages: [{ path: PATH, kind: "pdp" }],
    });
    json(join(dir, "runs", "r1", "runs", "01", "report.json"), {
      timestamp: "2026-12-01T00:00:00.000Z",
      prodUrl: "https://www.example.com",
      candUrl: "https://cand.example.com",
      viewports: ["mobile"],
      verdict: { status: "warn", score: 90 },
      checks: JUDGED,
      pagePairs: [
        { viewport: "mobile", requested: { prod: PATH }, measured: { prod: PATH, cand: PATH } },
      ],
      issues: [],
      ...(products ? { products } : {}),
    });
    return { dir, cleanup: t.cleanup };
  }
  const entry = (comparable: boolean) => [
    {
      page: PATH,
      by: "name",
      prod: "runner shoe",
      cand: "trail boot",
      notCompared: [],
      comparable,
    },
  ];
  const score = (dir: string) => pageScoresOfRecord(dir, join(dir, "no-output"), [PATH]).get(PATH);

  it("a page with nothing comparable left has no score; one with structure compared keeps it", () => {
    for (const [products, expected] of [
      [undefined, 100],
      [entry(true), 100],
      [entry(false), null],
    ] as const) {
      const m = withRun(products);
      try {
        // Floor: the run was read as the page's record either way.
        expect(score(m.dir)?.runId).toBe("01");
        expect(score(m.dir)?.score).toBe(expected);
      } finally {
        m.cleanup();
      }
    }
  });

  it("the page's brief says it in one line, and says nothing when the products are the same", () => {
    const m = withRun(entry(true));
    const none = withRun(undefined);
    try {
      expect(productsLine(m.dir, PATH)).toEqual([
        "products: prod and cand show different products on this page; judge and port its structure, not its texts, images or prices",
      ]);
      expect(productsLine(none.dir, PATH)).toEqual([]);
    } finally {
      m.cleanup();
      none.cleanup();
    }
  });
});
