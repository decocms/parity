import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { seoDeepAudit } from "../../src/checks/seo-deep-audit.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { mockFetch } from "../helpers/mock-fetch.ts";

const ROBOTS_OK = "User-agent: *\nDisallow: /admin\n";
const ROBOTS_NOINDEX = "User-agent: *\nDisallow: /\n";
const SITEMAP_OK = `<?xml version="1.0"?><urlset><url><loc>https://x.com/a</loc></url><url><loc>https://x.com/b</loc></url></urlset>`;

const HTML_OK = `<!doctype html><html><head>
  <title>X</title>
  <meta name="description" content="d"/>
  <link rel="canonical" href="https://x.com/"/>
  <meta name="robots" content="index,follow"/>
  <script type="application/ld+json">{"@type":"Product","name":"P","sku":"1","offers":{"price":100,"priceCurrency":"BRL","availability":"InStock"},"image":"i","brand":"b","description":"d"}</script>
</head><body></body></html>`;

const HTML_NOINDEX = HTML_OK.replace('content="index,follow"', 'content="noindex,nofollow"');

describe("seoDeepAudit", () => {
  let restore: () => void = () => undefined;
  afterEach(() => restore());

  it("returns skipped when no pairs exist", async () => {
    const r = await seoDeepAudit(makeContext({}));
    expect(r.status).toBe("skipped");
  });

  it("emits zero per-page issues when both sides have identical SEO signals", async () => {
    ({ restore } = mockFetch({
      "/robots.txt": { status: 200, body: ROBOTS_OK },
      "/sitemap.xml": { status: 200, body: SITEMAP_OK },
    }));
    const r = await seoDeepAudit(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: HTML_OK })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: HTML_OK })],
      }),
    );
    // Per-page checks (meta robots, canonical, hreflang, jsonld) should all be clean.
    const perPageIssues = r.issues.filter(
      (i) => i.page && !i.id.startsWith("seo:sitemap-") && !i.id.startsWith("seo:robots-txt"),
    );
    expect(perPageIssues).toEqual([]);
    expect(r.data?.seo).toBeDefined();
  });

  it("flags noindex regression in cand as CRITICAL", async () => {
    ({ restore } = mockFetch({
      "/robots.txt": { status: 200, body: ROBOTS_OK },
      "/sitemap.xml": { status: 200, body: SITEMAP_OK },
    }));
    const r = await seoDeepAudit(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: HTML_OK })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: HTML_NOINDEX })],
      }),
    );
    expect(r.status).toBe("fail");
    const noindex = r.issues.find((i) => i.id.includes("noindex-introduced"));
    expect(noindex?.severity).toBe("critical");
  });

  it("flags canonical missing in cand as HIGH", async () => {
    ({ restore } = mockFetch({
      "/robots.txt": { status: 404, body: "" },
      "/sitemap.xml": { status: 404, body: "" },
    }));
    const prodHtml = HTML_OK;
    const candHtml = HTML_OK.replace('<link rel="canonical" href="https://x.com/"/>', "");
    const r = await seoDeepAudit(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: prodHtml })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: candHtml })],
      }),
    );
    expect(r.issues.find((i) => i.id.includes("canonical-missing"))?.severity).toBe("high");
  });

  it("flags relative canonical in cand", async () => {
    ({ restore } = mockFetch({
      "/robots.txt": { status: 404, body: "" },
      "/sitemap.xml": { status: 404, body: "" },
    }));
    const candHtml = HTML_OK.replace('href="https://x.com/"', 'href="/relative-path"');
    const r = await seoDeepAudit(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: HTML_OK })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: candHtml })],
      }),
    );
    expect(r.issues.find((i) => i.id.includes("canonical-relative"))).toBeDefined();
  });

  it("flags robots.txt present in prod but missing in cand", async () => {
    ({ restore } = mockFetch((url) => {
      if (url.includes("https://x.com/robots.txt")) return { status: 200, body: ROBOTS_OK };
      if (url.includes("https://other.example/robots.txt")) return { status: 404, body: "" };
      if (url.includes("sitemap")) return { status: 404, body: "" };
      return undefined;
    }));
    const r = await seoDeepAudit(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: HTML_OK })],
        candPages: [
          makePageCapture({ url: "https://other.example/", side: "cand", html: HTML_OK }),
        ],
      }),
    );
    expect(r.issues.find((i) => i.id === "seo:robots-txt-missing")).toBeDefined();
  });

  it("flags sitemap URL count regression (>5% drop)", async () => {
    ({ restore } = mockFetch((url) => {
      if (url.includes("https://x.com/robots.txt")) return { status: 200, body: ROBOTS_OK };
      if (url.includes("https://other.example/robots.txt")) return { status: 200, body: ROBOTS_OK };
      if (url.includes("https://x.com/sitemap.xml")) {
        const urls = Array.from(
          { length: 100 },
          (_, i) => `<url><loc>https://x.com/${i}</loc></url>`,
        ).join("");
        return { status: 200, body: `<?xml version="1.0"?><urlset>${urls}</urlset>` };
      }
      if (url.includes("https://other.example/sitemap.xml")) {
        const urls = Array.from(
          { length: 10 },
          (_, i) => `<url><loc>https://other.example/${i}</loc></url>`,
        ).join("");
        return { status: 200, body: `<?xml version="1.0"?><urlset>${urls}</urlset>` };
      }
      return { status: 404, body: "" };
    }));
    const r = await seoDeepAudit(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: HTML_OK })],
        candPages: [
          makePageCapture({ url: "https://other.example/", side: "cand", html: HTML_OK }),
        ],
      }),
    );
    expect(r.issues.find((i) => i.id === "seo:sitemap-url-count")).toBeDefined();
  });

  describe("addresses of pages not migrated yet", () => {
    const sitemap = (host: string, paths: string[]) => ({
      status: 200,
      body: `<?xml version="1.0"?><urlset>${paths.map((p) => `<url><loc>https://${host}${p}</loc></url>`).join("")}</urlset>`,
    });
    const products = Array.from({ length: 50 }, (_, i) => `/p${i}/p`);
    const audit = async (prod: string[], cand: string[], waitingPaths?: Record<string, string>) => {
      ({ restore } = mockFetch((url) => {
        if (url === "https://x.com/sitemap.xml") return sitemap("x.com", prod);
        if (url === "https://other.example/sitemap.xml") return sitemap("other.example", cand);
        return { status: 404, body: "" };
      }));
      const page = { html: HTML_OK };
      const ctx = makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", ...page })],
        candPages: [makePageCapture({ url: "https://other.example/", side: "cand", ...page })],
      });
      const r = await seoDeepAudit({ ...ctx, waitingPaths });
      const of = (id: string) => r.issues.find((i) => i.id === `seo:sitemap-${id}`);
      return { r, count: of("url-count"), waiting: of("waiting") };
    };
    const pending = Object.fromEntries(products.map((p) => [p, "/shirt/p"]));

    it("wait, and are said: the check is no pass", async () => {
      const { r, count, waiting } = await audit(["/", "/a", ...products], ["/", "/a"], pending);
      expect(count).toBeUndefined();
      expect(waiting).toMatchObject({ inconclusive: true, details: "/shirt/p: 50 URL(s)" });
      expect(r.status).not.toBe("pass");
      expect(r.data?.seo).toMatchObject({
        sitemap: { prodCount: 52, candCount: 2, waiting: [{ page: "/shirt/p", urls: 50 }] },
      });
    });

    it("one that belongs to no pending page still counts, and is the only one named", async () => {
      const { count } = await audit(["/", "/a", "/gone", ...products], ["/", "/a"], pending);
      expect(count?.summary).toContain("33% menos URLs que prod (2 vs 3");
      expect(count?.details?.split("\n").slice(1)).toEqual(["https://x.com/gone"]);
    });

    it("with no pending page every one counts", async () => {
      const { count, waiting } = await audit(["/", "/a", ...products], ["/", "/a"]);
      expect(count?.summary).toContain("(2 vs 52)");
      expect(waiting).toBeUndefined();
    });

    it("a candidate with no sitemap at all is a finding whatever waits", async () => {
      const { r } = await audit(["/", ...products], [], pending);
      expect(r.issues.map((i) => i.id)).toContain("seo:sitemap-missing");
    });
  });

  it("flags Product JSON-LD missing in cand as HIGH", async () => {
    ({ restore } = mockFetch({
      "/robots.txt": { status: 404, body: "" },
      "/sitemap.xml": { status: 404, body: "" },
    }));
    const candHtml = HTML_OK.replace(/<script type="application\/ld\+json">[^<]+<\/script>/, "");
    const r = await seoDeepAudit(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: HTML_OK })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: candHtml })],
      }),
    );
    expect(r.issues.find((i) => i.id.includes("jsonld-product-missing"))?.severity).toBe("high");
  });

  it("JSON-LD key order is not a finding; a lost key is one issue per key", async () => {
    ({ restore } = mockFetch({
      "/robots.txt": { status: 404, body: "" },
      "/sitemap.xml": { status: 404, body: "" },
    }));
    const run = async (candLd: string) => {
      const candHtml = HTML_OK.replace(
        /<script type="application\/ld\+json">[^<]+<\/script>/,
        `<script type="application/ld+json">${candLd}</script>`,
      );
      return seoDeepAudit(
        makeContext({
          prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: HTML_OK })],
          candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: candHtml })],
        }),
      );
    };
    const reordered = await run(
      '{"description":"d","brand":"b","image":"i","offers":{"availability":"InStock","priceCurrency":"BRL","price":100},"sku":"1","name":"P","@type":"Product"}',
    );
    expect(reordered.issues.filter((i) => i.id.startsWith("seo:jsonld"))).toEqual([]);
    const lost = await run(
      '{"@type":"Product","name":"P","sku":"1","offers":{"price":100,"priceCurrency":"BRL","availability":"InStock"},"image":"i"}',
    );
    expect(lost.issues.filter((i) => i.id.startsWith("seo:jsonld-key")).map((i) => i.id)).toEqual([
      "seo:jsonld-key:Product.brand:/::mobile",
      "seo:jsonld-key:Product.description:/::mobile",
    ]);
  });

  it("data.seo carries SeoSummary structure (pages, robotsTxt, sitemap)", async () => {
    ({ restore } = mockFetch({
      "/robots.txt": { status: 200, body: ROBOTS_OK },
      "/sitemap.xml": { status: 200, body: SITEMAP_OK },
    }));
    const r = await seoDeepAudit(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: HTML_OK })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: HTML_OK })],
      }),
    );
    const seo = r.data?.seo as {
      pages: unknown[];
      robotsTxt: { prodPresent: boolean; candPresent: boolean };
      sitemap: { prodCount: number; candCount: number };
    };
    expect(seo.pages).toHaveLength(1);
    expect(seo.robotsTxt.prodPresent).toBe(true);
    expect(seo.robotsTxt.candPresent).toBe(true);
    expect(seo.sitemap.prodCount).toBe(2);
    expect(seo.sitemap.candCount).toBe(2);
  });

  it("flags noindex via X-Robots-Tag header even when meta says index", async () => {
    ({ restore } = mockFetch({
      "/robots.txt": { status: 404, body: "" },
      "/sitemap.xml": { status: 404, body: "" },
    }));
    const r = await seoDeepAudit(
      makeContext({
        prodPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "prod",
            html: HTML_OK,
            xRobotsTag: "all",
          }),
        ],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "cand",
            html: HTML_OK,
            xRobotsTag: "noindex",
          }),
        ],
      }),
    );
    expect(r.issues.find((i) => i.id.includes("x-robots-noindex"))?.severity).toBe("critical");
  });

  it("flags sitemap.xml absent on BOTH sides as an SEO gap (not a parity pass)", async () => {
    // robots present, but no /sitemap.xml anywhere and no deco fallback in the audit.
    ({ restore } = mockFetch({ "/robots.txt": { status: 200, body: ROBOTS_OK } }));
    const r = await seoDeepAudit(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: HTML_OK })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: HTML_OK })],
      }),
    );
    expect(r.issues.find((i) => i.id === "seo:sitemap-absent")).toBeDefined();
  });

  it("flags robots.txt with no Sitemap: directive", async () => {
    ({ restore } = mockFetch({
      "/robots.txt": { status: 200, body: ROBOTS_OK }, // no `Sitemap:` line
      "/sitemap.xml": { status: 200, body: SITEMAP_OK },
    }));
    const r = await seoDeepAudit(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: HTML_OK })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: HTML_OK })],
      }),
    );
    expect(r.issues.find((i) => i.id === "seo:robots-no-sitemap-directive")).toBeDefined();
  });

  it("flags missing /llms.txt, and stays quiet when cand serves one", async () => {
    ({ restore } = mockFetch({
      "/robots.txt": { status: 200, body: ROBOTS_OK },
      "/sitemap.xml": { status: 200, body: SITEMAP_OK },
    }));
    const missing = await seoDeepAudit(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: HTML_OK })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: HTML_OK })],
      }),
    );
    expect(missing.issues.find((i) => i.id === "seo:llms-txt-absent")).toBeDefined();
    restore();

    ({ restore } = mockFetch({
      "/robots.txt": { status: 200, body: ROBOTS_OK },
      "/sitemap.xml": { status: 200, body: SITEMAP_OK },
      "/llms.txt": {
        status: 200,
        body: "# Site\n\n- [Home](https://x.com/)\n",
        headers: { "content-type": "text/plain" },
      },
    }));
    const present = await seoDeepAudit(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: HTML_OK })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: HTML_OK })],
      }),
    );
    expect(present.issues.find((i) => i.id === "seo:llms-txt-absent")).toBeUndefined();
  });
});
