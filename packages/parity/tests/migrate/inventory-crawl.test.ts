import { existsSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { describeInventory, storeInventoryCommand } from "../../src/commands/store-inventory.ts";
import { crawlInventory } from "../../src/migrate/inventory-crawl.ts";
import type { Inventory } from "../../src/migrate/inventory.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/** A tiny store on loopback: `routes` maps a path to [status, body, headers]. Counts hits and peak concurrency. */
async function serve(
  routes: (path: string) => [number, string, Record<string, string>?] | undefined,
  latencyMs = 5,
) {
  const hits: string[] = [];
  let inFlight = 0;
  let peak = 0;
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    hits.push(path);
    inFlight++;
    peak = Math.max(peak, inFlight);
    setTimeout(() => {
      inFlight--;
      const r = routes(path) ?? [
        404,
        "<html><head><title>Not found</title></head><body>404</body></html>",
      ];
      res.writeHead(r[0], { "content-type": "text/html", ...(r[2] ?? {}) });
      res.end(r[1]);
    }, latencyMs);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    hits,
    peak: () => peak,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

// ---- an IO-shaped store -------------------------------------------------------------------------------

const block = (vendor: string, app: string, major: number, id: string) =>
  `${vendor}.${app}@${major}.x:${id}`;

/** One page's render runtime, as IO serializes it into the server HTML. */
function ioPage(page: string, blocks: Array<[string, string?]>, body: string, links: string) {
  const extensions: Record<string, unknown> = {
    [page]: { blockId: block("vtex", "store", 2, page) },
  };
  for (const [tree, id] of blocks) extensions[`${page}/${tree}`] = id ? { blockId: id } : {};
  const rt = JSON.stringify({ account: "acme", page, extensions });
  return `<!doctype html><html><head><title>Acme</title></head><body>
<template data-type="json" data-varname="__RUNTIME__"><script>${rt}</script></template>
<div class="render-container">${links}<main>${body}</main></div></body></html>`;
}

const HEADER: Array<[string, string?]> = [
  ["$before_header.full", undefined],
  ["$before_header.full/header.full", block("vtex", "store-header", 2, "header.full")],
];
const FOOTER: Array<[string, string?]> = [
  ["footer.full", block("vtex", "store-footer", 2, "footer.full")],
];

const PRODUCTS = Array.from({ length: 60 }, (_, i) => `/produto-${i + 1}/p`);
const urlset = (base: string, paths: string[]) =>
  `<?xml version="1.0"?><urlset>${paths.map((p) => `<url><loc>${base}${p}</loc></url>`).join("")}</urlset>`;

function ioStore(base: () => string) {
  const nav = `<header><nav><a href="/roupas">Roupas</a><a href="/calcados">Calçados</a><a href="/lp/verao">Verão</a></nav></header>`;
  const foot = `<footer><a href="/institucional/contato">Contato</a></footer>`;
  const homeBody = `<a href="/produto-1/p">P1</a><a href="/produto-quebrado/p">Quebrado</a><a href="/promo-antiga">Promo</a><a href="/bloqueada">Oferta</a>`;
  const product = (n: number, phoneBanner: boolean) =>
    ioPage(
      "store.product",
      [
        ...HEADER,
        [
          "flex-layout.row#product-main",
          block("vtex", "flex-layout", 0, "flex-layout.row#product-main"),
        ],
        [
          "flex-layout.row#product-main/stack-layout",
          block("vtex", "stack-layout", 0, "stack-layout"),
        ],
        ...(phoneBanner
          ? ([
              [
                "responsive-layout.mobile#app-banner",
                block("vtex", "responsive-layout", 0, "responsive-layout.mobile#app-banner"),
              ],
            ] as Array<[string, string]>)
          : []),
        ["shelf#related", block("acme", "custom-shelf", 1, "shelf#related")],
        ["reviews", block("thirdco", "reviews", 2, "reviews")],
        ...FOOTER,
      ],
      // Different products: different names, images and prices. Never a different template.
      `<h1>Produto ${n}</h1><img src="/img/${n}.jpg"><span>R$ ${n * 10},00</span>`,
      nav + foot,
    );
  return (path: string): [number, string, Record<string, string>?] | undefined => {
    const b = base();
    if (path === "/robots.txt")
      return [200, `User-agent: *\nDisallow: /checkout\nSitemap: ${b}/sitemap.xml\n`];
    if (path === "/sitemap.xml")
      return [
        200,
        `<?xml version="1.0"?><sitemapindex>${[
          "product-0",
          "product-1",
          "category-0",
          "custom-routes",
        ]
          .map((s) => `<sitemap><loc>${b}/sitemap/${s}.xml</loc></sitemap>`)
          .join("")}</sitemapindex>`,
      ];
    if (path === "/sitemap/product-0.xml") return [200, urlset(b, PRODUCTS.slice(0, 30))];
    if (path === "/sitemap/product-1.xml") return [200, urlset(b, PRODUCTS.slice(30))];
    if (path === "/sitemap/category-0.xml") return [200, urlset(b, ["/roupas", "/calcados"])];
    if (path === "/sitemap/custom-routes.xml")
      return [200, urlset(b, ["/", "/lp/verao", "/lp/escondida"])];
    if (path === "/")
      return [
        200,
        ioPage(
          "store.home",
          [
            ...HEADER,
            ["carousel#home", block("vtex", "carousel", 2, "carousel#home")],
            ["shelf#home", block("acme", "custom-shelf", 1, "shelf#home")],
            ...FOOTER,
          ],
          homeBody,
          nav + foot,
        ),
      ];
    if (path === "/roupas" || path === "/calcados")
      return [
        200,
        ioPage(
          "store.search",
          [
            ...HEADER,
            ["search-result-layout", block("vtex", "search-result", 3, "search-result-layout")],
            ...FOOTER,
          ],
          `<h1>${path}</h1>`,
          nav + foot,
        ),
      ];
    if (path === "/lp/verao" || path === "/lp/escondida" || path === "/institucional/contato")
      return [
        200,
        ioPage(
          "store.custom#lp",
          [
            ...HEADER,
            ["rich-text#lp-hero", block("vtex", "rich-text", 0, "rich-text#lp-hero")],
            ...FOOTER,
          ],
          `<h1>${path}</h1>`,
          nav + foot,
        ),
      ];
    if (path === "/promo-antiga") return [301, "", { location: "/roupas" }];
    if (path === "/bloqueada")
      return [
        200,
        `<html><head><title>Just a moment...</title><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></head><body>Checking your browser</body></html>`,
      ];
    const m = path.match(/^\/produto-(\d+)\/p$/);
    if (m && Number(m[1]) <= 60) return [200, product(Number(m[1]), m[1] === "1")];
    return undefined;
  };
}

describe("parity inventory: an IO-shaped store", () => {
  let store: Awaited<ReturnType<typeof serve>>;
  let inv: Inventory;
  beforeAll(async () => {
    store = await serve(ioStore(() => store.url));
    const r = await crawlInventory({
      prod: store.url,
      bounds: { delayMs: 0, concurrency: 2, sample: 3, maxPages: 100 },
    });
    if (!r.ok) throw new Error(r.error);
    inv = r.inventory;
  });
  afterAll(() => store.close());

  it("finds the routes in every child sitemap, the navigation and the crawl, each with where it was found", () => {
    expect(inv.status).toBe("complete");
    expect(inv.sitemaps).toMatchObject({ read: 5, found: 5, failed: [] });
    expect(inv.platform).toBe("vtex");
    const route = (p: string) => inv.routes.find((r) => r.path === p);
    expect(inv.routes.length).toBeGreaterThanOrEqual(60 + 6);
    expect(route("/produto-42/p")?.found).toEqual(["sitemap"]);
    expect(route("/calcados")?.found).toEqual(["sitemap", "nav"]);
    // A redirect target is found by following it.
    expect(route("/roupas")?.found).toEqual(["sitemap", "nav", "crawl"]);
    expect(route("/institucional/contato")?.found).toEqual(["nav"]);
    expect(route("/produto-quebrado/p")?.found).toEqual(["crawl"]);
    expect(route("/promo-antiga")).toMatchObject({ status: 301, redirect: "/roupas" });
  });

  it("opens a few products, not sixty, and records the sample", () => {
    const opened = store.hits.filter((h) => /^\/produto-\d+\/p$/.test(h));
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.length).toBeLessThanOrEqual(3);
    expect(inv.kinds.pdp).toMatchObject({ routes: 61, read: opened.length });
    expect(store.peak()).toBeLessThanOrEqual(2);
  });

  it("different products and a phone-only row are ONE product template", () => {
    const pdps = inv.templates.filter((t) => t.kind === "pdp");
    expect(pdps).toHaveLength(1);
    const t = pdps[0] as Inventory["templates"][number];
    expect(t.count).toBeGreaterThanOrEqual(2);
    expect(t.of).toEqual({ routes: 61, read: t.count });
    expect(t.sections).toEqual([
      "header.full",
      "flex-layout.row#product-main",
      "shelf#related",
      "reviews",
      "footer.full",
    ]);
    expect(t.viewportOnly).toEqual(["responsive-layout.mobile#app-banner"]);
  });

  it("names each section's block and app, and how many templates it repeats in", () => {
    const s = (id: string) => inv.sections.find((x) => x.id === id);
    expect(inv.templates.length).toBe(4); // home, plp, pdp, the landing template
    expect(s("header.full")?.repeats).toBe(4);
    expect(s("flex-layout.row#product-main")).toMatchObject({
      component: "flex-layout.row",
      block: "vtex.flex-layout@0.x:flex-layout.row#product-main",
      app: { vendor: "vtex", name: "flex-layout", major: 0, origin: "native" },
      repeats: 1,
    });
    expect(s("shelf#related")?.app?.origin).toBe("own");
    expect(s("reviews")?.app?.origin).toBe("third-party");
    // Inner blocks are part of their row, not sections of the page.
    expect(s("stack-layout")).toBeUndefined();
    const apps = inv.apps.map((a) => `${a.vendor}.${a.name}@${a.major}:${a.origin}`);
    expect(apps.length).toBeGreaterThanOrEqual(6);
    expect(apps).toEqual(
      expect.arrayContaining([
        "acme.custom-shelf@1:own",
        "thirdco.reviews@2:third-party",
        "vtex.flex-layout@0:native",
      ]),
    );
    expect(inv.apps.every((a) => a.decision === null)).toBe(true);
    expect(inv.apps.find((a) => a.name === "custom-shelf")?.sections.sort()).toEqual([
      "shelf#home",
      "shelf#related",
    ]);
  });

  it("lists what a migration forgets", () => {
    const of = (type: string) => inv.attention.filter((a) => a.type === type).map((a) => a.path);
    expect(inv.attention.length).toBeGreaterThanOrEqual(9);
    expect(of("landing")).toEqual(
      expect.arrayContaining(["/lp/verao", "/lp/escondida", "/institucional/contato"]),
    );
    expect(of("orphan")).toEqual(["/lp/escondida"]);
    expect(of("unlisted").sort()).toEqual([
      "/bloqueada",
      "/institucional/contato",
      "/produto-quebrado/p",
      "/promo-antiga",
    ]);
    expect(of("redirect")).toEqual(["/promo-antiga"]);
    expect(of("error")).toEqual(["/produto-quebrado/p"]);
    expect(inv.attention.find((a) => a.type === "error")?.detail).toContain("linked from /");
    // A challenge is not read, never an empty page or a template.
    expect(of("not-read")).toEqual(["/bloqueada"]);
    expect(inv.routes.find((r) => r.path === "/bloqueada")?.template).toBeUndefined();
  });

  it("a page bound stops it as partial, with the number left", async () => {
    const r = await crawlInventory({ prod: store.url, bounds: { delayMs: 0, maxPages: 3 } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.inventory.status).toBe("partial");
    expect(r.inventory.partial?.reason).toContain("page bound (3)");
    expect(r.inventory.partial?.left).toBeGreaterThan(0);
  });
});

describe("parity inventory: the kind the platform's markup says", () => {
  it("wins over the URL for a page read; an unknown address answered with the home is one item", async () => {
    const hero = (id: string): Array<[string, string]> => [
      [`rich-text#${id}`, block("vtex", "rich-text", 0, `rich-text#${id}`)],
    ];
    const pages: Record<string, string> = {
      "/": "store.home",
      "/verao": "store.custom#verao", // a department's URL shape
      "/roupas/camisas": "store.search#category", // a content page's
      "/outlet": "store.home#outlet", // a home of its own, not the home
      "/busca": "store.search#busca",
      "/acesso-cliente": "store.login",
      "/quebrado”": "store.home",
      "/quebrado”/p": "store.home",
    };
    const store = await serve((raw) => {
      const path = decodeURIComponent(raw);
      if (path === "/sitemap.xml")
        return [
          200,
          urlset(store.url, [...Object.keys(pages).filter((p) => !p.includes("”")), "/longe"]),
        ];
      const id = pages[path];
      if (!id) return undefined;
      const links = path === "/" ? `<a href="/quebrado”">x</a><a href="/quebrado”/p">y</a>` : "";
      return [200, ioPage(id, hero(id), `<h1>${id}</h1>`, links)];
    });
    try {
      const r = await crawlInventory({ prod: store.url, bounds: { delayMs: 0, sample: 4 } });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const inv = r.inventory;
      const kind = (p: string) => {
        const x = inv.routes.find((y) => decodeURIComponent(y.path) === p);
        return [x?.kind, x?.kindFrom];
      };
      expect(kind("/")).toEqual(["home", "url"]);
      expect(kind("/verao")).toEqual(["other", "page"]);
      expect(kind("/roupas/camisas")).toEqual(["plp", "page"]);
      expect(kind("/outlet")).toEqual(["other", "page"]);
      expect(kind("/busca")).toEqual(["search", "page"]);
      expect(kind("/longe")).toEqual(["plp", "url"]); // a 404: nothing said what it is
      expect(inv.templates.map((t) => t.kind).sort()).toEqual([
        "home",
        "other",
        "other",
        "plp",
        "search",
      ]);
      expect(inv.templates.find((t) => t.kind === "home")?.count).toBe(1);
      const login = inv.routes.find((x) => x.path === "/acesso-cliente");
      expect(login).toMatchObject({ kind: "auth", status: 200 });
      expect(login?.notRead).toContain("the platform's own page");
      const broken = inv.attention.filter((a) => decodeURIComponent(a.path).includes("quebrado”"));
      expect(broken.map((a) => a.type)).toEqual(["home-copy", "home-copy"]);
      expect(broken[0]?.detail).toContain("linked from /");
      const copies = inv.routes.filter((x) => x.sameAs === "/");
      expect(copies).toHaveLength(2);
      expect(copies.every((x) => !x.template && x.kind !== "home")).toBe(true);
    } finally {
      await store.close();
    }
  });
});

// ---- a store of another platform ----------------------------------------------------------------------

function plainStore(base: () => string) {
  const page = (main: string) =>
    `<!doctype html><html><head><title>Shop</title></head><body><div id="app"><header class="site-header"><a href="/collections/all">All</a><a href="/pages/about">About</a></header><main>${main}</main><footer class="site-footer"><a href="/pages/about">About</a></footer></div></body></html>`;
  const product = (n: number) =>
    page(
      `<section class="product-detail product-${n}"><h1>Shirt ${n}</h1><img src="/i/${n}.jpg"><span>$${n}</span></section>${
        n === 2
          ? `<section class="app-banner md:hidden"><a href="/app">Get the app</a></section>`
          : ""
      }<section class="related"><a href="/products/shirt-${n + 1}">Next</a></section>`,
    );
  return (path: string): [number, string, Record<string, string>?] | undefined => {
    if (path === "/sitemap.xml")
      return [
        200,
        urlset(base(), [
          "/",
          "/collections/all",
          "/pages/about",
          ...[1, 2, 3, 4].map((n) => `/products/shirt-${n}`),
        ]),
      ];
    if (path === "/")
      return [
        200,
        page(
          `<section class="hero"><a href="/products/shirt-2">Shirt</a></section><section class="featured"><a href="/products/shirt-1">x</a></section>`,
        ),
      ];
    if (path === "/collections/all")
      return [
        200,
        page(`<section class="product-grid"><a href="/products/shirt-1">1</a></section>`),
      ];
    if (path === "/pages/about")
      return [200, page(`<section class="rich-text"><p>About us</p></section>`)];
    const m = path.match(/^\/products\/shirt-(\d)$/);
    if (m && Number(m[1]) <= 4) return [200, product(Number(m[1]))];
    return undefined;
  };
}

describe("parity inventory: a store with no platform markup", () => {
  let store: Awaited<ReturnType<typeof serve>>;
  beforeAll(async () => {
    store = await serve(plainStore(() => store.url));
  });
  afterAll(() => store.close());

  it("groups by landmarks: two different products, one with a phone-only row, are the same template", async () => {
    const r = await crawlInventory({ prod: store.url, bounds: { delayMs: 0, sample: 4 } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const inv = r.inventory;
    expect(inv.platform).toBeNull();
    expect(inv.apps).toEqual([]);
    const pdps = inv.templates.filter((t) => t.kind === "pdp");
    expect(inv.kinds.pdp?.read).toBe(4);
    expect(pdps).toHaveLength(1);
    expect(pdps[0]?.count).toBe(4);
    expect(pdps[0]?.sections).toEqual([
      "header.site-header",
      "section.product-detail",
      "section.related",
      "footer.site-footer",
    ]);
    expect(pdps[0]?.viewportOnly).toEqual(["section.app-banner"]);
    expect(inv.templates.map((t) => t.kind).sort()).toEqual(["home", "other", "pdp", "plp"]);
  });
});

// ---- pages with no structure to read ------------------------------------------------------------------

describe("parity inventory: a structure nobody recognises", () => {
  /** `shells` of the eight pages are one anonymous wrapper; the rest have landmarks. */
  const shellStore = (base: () => string, shells: number) => (path: string) => {
    const paths = ["/", ...Array.from({ length: 7 }, (_, i) => `/pages/p${i}`)];
    if (path === "/sitemap.xml")
      return [200, urlset(base(), [...paths, "/login", "/checkout"])] as [number, string];
    const i = paths.indexOf(path);
    if (i < 0) return undefined;
    if (path === "/pages/p6")
      return [301, "", { location: "/pages/p0" }] as [number, string, Record<string, string>];
    const body =
      i >= paths.length - 1 - shells
        ? `<div class="styles"></div><div class="render-container"><p>Page ${i}</p><a href="/pages/p1">x</a></div>`
        : `<header class="top">Acme</header><main><section class="hero">Page ${i}</section></main>`;
    return [200, `<html><body>${body}</body></html>`] as [number, string];
  };
  const run = async (shells: number) => {
    const store = await serve(shellStore(() => store.url, shells));
    try {
      return {
        r: await crawlInventory({ prod: store.url, bounds: { delayMs: 0 } }),
        hits: store.hits,
      };
    } finally {
      await store.close();
    }
  };

  it("most pages unrecognised: fails with the count, never a complete inventory of the few read", async () => {
    const { r } = await run(4);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain("the structure of 4 of the 7 pages that answered was not recognised");
    expect(r.inventory?.templates.flatMap((t) => t.sections)).not.toContain("div.render-container");
  });

  it("a few unrecognised: those are not read; the platform's own pages are neither requested nor templates", async () => {
    const { r, hits } = await run(2);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const inv = r.inventory;
    expect(inv.routes.filter((x) => x.notRead?.includes("one anonymous block"))).toHaveLength(2);
    for (const path of ["/login", "/checkout"]) {
      const route = inv.routes.find((x) => x.path === path);
      expect(route?.notRead).toContain("the platform's own page");
      expect(route?.kind).not.toBe("plp");
      expect(hits).not.toContain(path);
    }
    expect(inv.templates.map((t) => t.kind).sort()).toEqual(["home", "other"]);
    // A redirect that is also an orphan is one item, and says both.
    const p6 = inv.attention.filter((a) => a.path === "/pages/p6");
    expect(p6).toHaveLength(1);
    expect(p6[0]).toMatchObject({ type: "redirect" });
    expect(p6[0]?.detail).toContain("linked from none");
    // In the text, each type once with its count and a few examples; the JSON keeps every item.
    const orphans = inv.attention.filter((a) => a.type === "orphan");
    expect(orphans.length).toBeGreaterThan(3);
    const text = describeInventory(inv).split("\n");
    expect(text).toContain(`  orphan ${orphans.length}`);
    expect(text).toContain(`    … ${orphans.length - 3} more`);
    expect(text.filter((l) => l.includes("in the sitemap, linked from none")).length).toBe(4);
  });
});

// ---- nothing read -------------------------------------------------------------------------------------

describe("parity inventory: nothing read", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  afterEach(() => tmp?.cleanup());

  it("a store that refuses every page is exit 2 and writes nothing", async () => {
    const store = await serve(() => [403, "<html><body>Access Denied</body></html>"]);
    tmp = makeTmpDir();
    const lines: string[] = [];
    try {
      const r = await crawlInventory({ prod: store.url, bounds: { delayMs: 0 } });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("no route could be read");
      const exit = await storeInventoryCommand(
        { prod: store.url, dir: tmp.path, delay: "0", json: true },
        { log: (s) => lines.push(s) },
      );
      expect(exit).toBe(2);
      expect(JSON.parse(lines.at(-1) as string)).toMatchObject({ ok: false, exit: 2 });
      expect(existsSync(join(tmp.path, "inventory.json"))).toBe(false);
    } finally {
      await store.close();
    }
  });

  it("a page the server sends empty (rendered client-side) is not read, never an empty template", async () => {
    const store = await serve((p) =>
      p === "/"
        ? [200, `<html><body><div id="root"></div><script src="/app.js"></script></body></html>`]
        : undefined,
    );
    try {
      const r = await crawlInventory({ prod: store.url, bounds: { delayMs: 0 } });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.inventory?.templates).toEqual([]);
      expect(r.inventory?.attention.find((a) => a.path === "/")).toMatchObject({
        type: "not-read",
      });
    } finally {
      await store.close();
    }
  });
});
