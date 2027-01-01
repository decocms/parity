import { describe, expect, it } from "vitest";
import { metaSeoParity } from "../../src/checks/meta-seo.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

const buildHtml = (
  title: string,
  desc: string,
  canonical: string,
  og: Record<string, string> = {},
) => `
<!doctype html>
<html><head>
  <title>${title}</title>
  <meta name="description" content="${desc}"/>
  <link rel="canonical" href="${canonical}"/>
  ${Object.entries(og)
    .map(([k, v]) => `<meta property="${k}" content="${v}"/>`)
    .join("\n")}
</head><body></body></html>`;

describe("metaSeoParity", () => {
  it("passes when title/description/canonical match", () => {
    const html = buildHtml("Loja X", "best store", "https://x.com/");
    const r = metaSeoParity(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html })],
        candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html })],
      }),
    );
    expect(r.status).toBe("pass");
  });

  it("flags title divergence as high severity", () => {
    const r = metaSeoParity(
      makeContext({
        prodPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "prod",
            html: buildHtml("Loja X", "d", "https://x.com/"),
          }),
        ],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "cand",
            html: buildHtml("WRONG", "d", "https://x.com/"),
          }),
        ],
      }),
    );
    expect(r.status).toBe("fail");
    expect(r.issues[0]?.severity).toBe("high");
    expect(r.issues[0]?.summary).toMatch(/title/);
  });

  it("flags canonical divergence as high severity", () => {
    const r = metaSeoParity(
      makeContext({
        prodPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "prod",
            html: buildHtml("X", "d", "https://x.com/"),
          }),
        ],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "cand",
            html: buildHtml("X", "d", "https://other.com/"),
          }),
        ],
      }),
    );
    expect(r.issues[0]?.severity).toBe("high");
  });

  it("flags description divergence as medium severity", () => {
    const r = metaSeoParity(
      makeContext({
        prodPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "prod",
            html: buildHtml("X", "DESC PROD", "https://x.com/"),
          }),
        ],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "cand",
            html: buildHtml("X", "DESC CAND", "https://x.com/"),
          }),
        ],
      }),
    );
    expect(r.issues[0]?.severity).toBe("medium");
  });

  it("flags og:image divergence", () => {
    const r = metaSeoParity(
      makeContext({
        prodPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "prod",
            html: buildHtml("X", "d", "https://x.com/", { "og:image": "https://x.com/p.png" }),
          }),
        ],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "cand",
            html: buildHtml("X", "d", "https://x.com/", { "og:image": "https://x.com/c.png" }),
          }),
        ],
      }),
    );
    expect(r.status).toBe("fail");
  });

  it("respects ignoreMetaKeys", () => {
    const r = metaSeoParity(
      makeContext({
        prodPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "prod",
            html: buildHtml("OLD", "d", "https://x.com/"),
          }),
        ],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            side: "cand",
            html: buildHtml("NEW", "d", "https://x.com/"),
          }),
        ],
        ignore: { ignoreMetaKeys: ["title"] },
      }),
    );
    expect(r.status).toBe("pass");
  });

  describe("prod empty, cand set (cand adds)", () => {
    const run = (prodHtml: string, candHtml: string) =>
      metaSeoParity(
        makeContext({
          prodPages: [makePageCapture({ url: "https://x.com/", side: "prod", html: prodHtml })],
          candPages: [makePageCapture({ url: "https://x.com/", side: "cand", html: candHtml })],
        }),
      );
    const bare = "<!doctype html><html><head></head><body></body></html>";

    it("a title/description/og:* only cand declares is info, never a fail", () => {
      const r = run(
        bare,
        buildHtml("Loja X", "best store", "", { "og:title": "Loja X", "og:type": "website" }).replace(
          '<link rel="canonical" href=""/>',
          "",
        ),
      );
      expect(r.status).toBe("pass");
      expect(r.issues.every((i) => i.inconclusive && i.severity === "low")).toBe(true);
      expect(r.issues[0]?.summary).toMatch(/Cand adiciona.*title/);
    });

    it("prod set and cand missing is still high", () => {
      const r = run(buildHtml("Loja X", "d", "https://x.com/"), bare);
      expect(r.status).toBe("fail");
      expect(r.issues.find((i) => !i.inconclusive)?.severity).toBe("high");
    });

    it("cand adds og:image while the title genuinely differs: only the title is live", () => {
      const r = run(
        buildHtml("Loja X", "d", "https://x.com/"),
        buildHtml("WRONG", "d", "https://x.com/", { "og:image": "https://x.com/i.jpg" }),
      );
      const live = r.issues.find((i) => !i.inconclusive);
      expect(live?.severity).toBe("high");
      expect(live?.summary).toMatch(/title/);
      expect(live?.summary).not.toMatch(/og:image/);
      expect(r.issues.find((i) => i.inconclusive)?.summary).toMatch(/og:image/);
    });
  });
});

describe("metaSeoParity: JSON-LD a tag manager injects", () => {
  const ld = (...types: string[]) =>
    types.map((t) => `<script type="application/ld+json">{"@type":"${t}"}</script>`).join("");
  const doc = (body: string, title = "T") =>
    `<html><head><title>${title}</title></head><body>${body}</body></html>`;
  const gtm = [
    {
      url: "https://www.googletagmanager.com/gtm.js?id=GTM-TEST",
      method: "GET",
      status: 200,
      resourceType: "script",
      fromCache: false,
      bytes: 1,
      durationMs: 1,
      cacheControl: null,
      serverTiming: null,
      decoSection: null,
    },
  ];
  const run = (
    prod: { html: string; serverHtml?: string },
    candHtml: string,
    candNetwork: typeof gtm = [],
  ) =>
    metaSeoParity(
      makeContext({
        prodPages: [makePageCapture({ side: "prod", network: gtm, ...prod })],
        candPages: [makePageCapture({ side: "cand", html: candHtml, network: candNetwork })],
      }),
    );
  const injected = { html: doc(ld("Organization", "FAQPage")), serverHtml: doc(ld("Organization")) };

  it("FALSE POSITIVE: only in prod's rendered DOM, container not on cand → inconclusive, named, not a pass", () => {
    const r = run(injected, doc(ld("Organization")));
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({ severity: "low", inconclusive: true });
    expect(r.issues[0]?.summary).toContain("FAQPage");
    expect(r.issues[0]?.summary).not.toContain("Organization");
    expect(r.issues[0]?.details).toContain("GTM-TEST");
    expect(r.status).toBe("warn");
  });

  it("in prod's server HTML: a real loss, live, even beside an injected one", () => {
    const r = run(injected, doc(""));
    const live = r.issues.filter((i) => !i.inconclusive);
    expect(live).toHaveLength(1);
    expect(live[0]?.details).toMatch(/prod: Organization\n/);
    expect(r.status).toBe("fail");
  });

  it("a second copy the script added does not excuse the one the server sent", () => {
    const r = run({ html: doc(ld("Product", "Product")), serverHtml: doc(ld("Product")) }, doc(""));
    expect(r.issues.find((i) => !i.inconclusive)?.details).toMatch(/prod: Product\n/);
  });

  it("stays live when the container is on cand, and when no server HTML was recorded", () => {
    expect(run(injected, doc(ld("Organization")), gtm).status).toBe("fail");
    expect(run({ html: injected.html }, doc(ld("Organization"))).status).toBe("fail");
  });

  it("does not excuse another divergence of the page", () => {
    const r = run(injected, doc(ld("Organization"), "WRONG"));
    expect(r.issues.find((i) => !i.inconclusive)?.severity).toBe("high");
  });
});
