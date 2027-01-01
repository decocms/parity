import { describe, expect, it } from "vitest";
import { platformDeclared, platformSections } from "../../src/engine/platforms/index.ts";
import {
  type BoxTreeNode,
  type DeclaredPageInput,
  boxFromTree,
  declaredPlan,
  pageCoverage,
} from "../../src/migrate/declared-plan.ts";
import { declaredView } from "../../src/migrate/declared-read.ts";
import { buildMigrationPlan } from "../../src/migrate/plan.ts";
import type { MigratedComponent, MigratedPage, MigrationBundle } from "../../src/types/migrate.ts";
import { acmeHelp, acmeHome, acmeProduct } from "../helpers/io-page.ts";

const view = (html: string, viewport = "mobile") => {
  const v = declaredView(viewport, html);
  if (!v) throw new Error("the page declared nothing");
  return v;
};
const page = (path: string, kind: string, html: string): DeclaredPageInput => ({
  path,
  kind,
  views: [view(html)],
});

describe("the VTEX IO adapter finds each declared section's element", () => {
  const home = platformDeclared(acmeHome());

  it("lists the home's eleven sections between its header and footer, in page order", () => {
    expect(home?.platform).toBe("vtex");
    const ids = home?.sections.map((s) => s.id) ?? [];
    expect(ids).toHaveLength(13);
    expect(ids[0]).toBe("acme-header");
    expect(ids.at(-1)).toBe("footer");
    expect(ids.slice(1, 4)).toEqual([
      "flex-layout.row#hero",
      "head-tag#home",
      "flex-layout.row#benefits",
    ]);
    // The tracker slot is the page's, never a section.
    expect(ids.some((i) => i.startsWith("pixel"))).toBe(false);
  });

  it("finds the page's own sections by the runtime's wrapper and the slots by what comes before and after", () => {
    const by = Object.fromEntries(home?.sections.map((s) => [s.id, s.by ?? null]) ?? []);
    expect(by["flex-layout.row#hero"]).toBe("container");
    expect(by["acme-header"]).toBe("order");
    expect(by.footer).toBe("order");
    const header = home?.sections.find((s) => s.slot === "header");
    // The header's biggest element is the row's: the <header>, not the top bar.
    expect(header?.selector).toBe("header.site-header");
    expect(header?.elements).toHaveLength(2);
    expect(home?.sections.find((s) => s.id === "footer")?.selector).toBe(
      ".acme-store-footer-1-x-footerLayout",
    );
    expect(home?.sections.find((s) => s.id === "flex-layout.row#hero")?.selector).toBe(
      ".vtex-render__container-id-hero",
    );
  });

  it("makes up no selector for a section the page gives no element to", () => {
    const lost = home?.sections.find((s) => s.id === "acme-countdown");
    expect(lost?.elements).toEqual([]);
    expect(lost?.selector).toBeUndefined();
  });

  it("names a head tag by what it is", () => {
    expect(home?.sections.find((s) => s.id === "head-tag#home")?.kind).toBe("head");
    expect(
      platformDeclared(acmeHelp())?.sections.find((s) => s.id === "meta-tags#help")?.kind,
    ).toBe("head");
  });

  it("reads nothing from a page no platform declares sections on, and nothing from a deco page", () => {
    expect(
      platformDeclared("<html><body><header>x</header><main>y</main></body></html>"),
    ).toBeNull();
    const deco = `<html><body><section data-manifest-key="site/sections/Hero.tsx">x</section></body></html>`;
    expect(platformSections(deco)?.platform).toBe("deco");
    expect(platformDeclared(deco)).toBeNull();
  });
});

describe("declaredPlan: one row per port, every section listed", () => {
  const pages = [
    page("/", "home", acmeHome()),
    page("/phone/p", "pdp", acmeProduct()),
    page("/help", "other", acmeHelp()),
  ];
  const plan = declaredPlan(pages);
  const row = (name: string) => plan.rows.find((r) => r.name === name);

  it("gives the home its sections as rows, in page order, and lists the ones that are no row", () => {
    const home = plan.pages[0];
    expect(home?.sections).toHaveLength(13);
    expect(home?.components).toEqual([
      "header",
      "hero",
      "benefits",
      // The home's and the product page's shelves are one component.
      "shelf",
      "home-services",
      "acme-countdown",
      "home-faq",
      "whatsapp-button",
      "footer",
    ]);
    // Three banners of one structure: one port, three times on the page.
    expect(home?.instances).toEqual({ hero: 3 });
    const kind = Object.fromEntries(home?.sections.map((s) => [s.id, s.kind]) ?? []);
    expect(kind["head-tag#home"]).toBe("head");
    // Rendered, and empty at load: not a row, still on the page's list.
    expect(kind["experimental__visibility-layout#off-season"]).toBe("hidden");
    expect(kind["acme-countdown"]).toBe("unmatched");
  });

  it("a header one page has alone is that page's row, not the store's shell", () => {
    const blog = acmeHelp()
      .replaceAll("acme-header", "blog-header")
      .replaceAll("acme.store@1.2.0/Header", "acme.blog@1.0.0/BlogHeader");
    const two = declaredPlan([...pages, page("/blog", "other", blog)]);
    const headers = two.rows.filter((r) => r.role === "header");
    expect(headers.map((h) => [h.pages, h.scope])).toEqual([
      [3, "global"],
      [1, "page"],
    ]);
    expect(two.pages[3]?.components).toContain(headers[1]?.name);
    expect(two.rows.filter((r) => r.role === "footer").map((r) => r.scope)).toEqual(["global"]);
  });

  it("keeps a section with no element as a row with no selector, marked", () => {
    expect(row("acme-countdown")).toMatchObject({ selector: null, unmatched: true });
  });

  it("makes the header one row: its menus, however many and however named, are parts of it", () => {
    const headers = plan.rows.filter((r) => r.role === "header");
    expect(headers).toHaveLength(1);
    expect(headers[0]).toMatchObject({ scope: "global", selector: "header.site-header", pages: 3 });
    const roles = headers[0]?.parts?.map((p) => p.role) ?? [];
    expect(roles.length).toBeGreaterThan(0);
    expect(roles).toEqual(expect.arrayContaining(["menu", "minicart", "search", "login"]));
    expect(headers[0]?.parts?.find((p) => p.role === "minicart")?.selector).toBe(
      ".vtex-minicart-2-x-minicartWrapperContainer--header-cart",
    );
    expect(plan.rows.some((r) => /menu/.test(r.name))).toBe(false);
  });

  it("ports the same FAQ once, for every page it serves, whatever the store named it", () => {
    const faqs = plan.rows.filter(
      (r) => r.liveType?.includes("faq") || r.aliases?.some((a) => a.includes("faq")),
    );
    expect(faqs).toHaveLength(1);
    expect(faqs[0]).toMatchObject({
      name: "home-faq",
      pages: 2,
      aliases: ["flex-layout.row#help-faq"],
    });
    expect(plan.pages[2]?.components).toContain("home-faq");
  });

  it("does not join two layout rows because they are rows: what they hold decides", () => {
    // The banners, the benefits and the FAQ are all flex rows; only the banners hold the same thing.
    expect(row("hero")?.aliases).toEqual(["flex-layout.row#categories", "flex-layout.row#news"]);
    expect(row("benefits")?.aliases).toBeUndefined();
    expect(row("home-faq")?.aliases).toEqual(["flex-layout.row#help-faq"]);
  });

  it("joins a component with a look of its own wherever it is, and names it by the component", () => {
    expect(row("whatsapp-button")).toMatchObject({ pages: 2, liveType: "whatsapp-button#home" });
  });

  it("gives the product page its gallery, name, price, variations, buy button, description, reviews and shelf", () => {
    const pdp = plan.pages[1];
    const parts = new Set(
      (pdp?.components ?? []).flatMap((n) => (row(n)?.parts ?? []).map((p) => p.role)),
    );
    for (const role of ["gallery", "name", "price", "variations", "buy", "reviews", "shelf"])
      expect(parts.has(role), role).toBe(true);
    expect(pdp?.components).toContain("product-description");
  });

  it("measures the sections a plan holds, and finds a row that is the whole app holding none", () => {
    expect(plan.pages[0]?.coverage).toEqual({
      sections: { visual: 11, inRows: 10 },
      missing: ["acme-countdown"],
    });
    const p = pages[0] as DeclaredPageInput;
    // A detector's plan: the header, a menu inside it, and "a banner" that is the store's whole template.
    const v = p.views[0] as (typeof p.views)[number];
    v.located = {
      "header.site-header": { key: v.sections[0]?.elements[0] as string },
      "#header-menu > li:nth-of-type(8) > nav": {
        key: `${v.sections[0]?.elements[0]}>nav[0]>ul[0]>li[7]>nav[0]`,
      },
      "div.render-container": { key: "body>div[0]" },
    };
    const thin = pageCoverage(p, Object.keys(v.located));
    expect(thin?.sections).toEqual({ visual: 11, inRows: 1 });
    expect(thin?.missing).toHaveLength(10);
  });
});

describe("boxes and heights", () => {
  const html = acmeHome();
  const v = view(html);
  const key = (id: string) => v.sections.find((s) => s.id === id)?.elements[0] as string;

  it("takes an element's own box, not the text that overflows it, nor a drawer parked beside the page", () => {
    const nodes: BoxTreeNode[] = [
      { key: "body", rect: { x: 0, y: 0, width: 400, height: 3000 } },
      { key: key("flex-layout.row#hero"), rect: { x: 0, y: 100, width: 400, height: 300 } },
      {
        key: `${key("flex-layout.row#hero")}>img[0]`,
        rect: { x: 0, y: 100, width: 400, height: 2000 },
      },
      { key: key("whatsapp-button#home"), rect: { x: 0, y: 0, width: 0, height: 0 } },
      {
        key: `${key("whatsapp-button#home")}>a[0]`,
        rect: { x: 340, y: 700, width: 40, height: 40 },
      },
      {
        key: `${key("whatsapp-button#home")}>a[1]`,
        rect: { x: 420, y: 0, width: 300, height: 900 },
      },
    ];
    expect(boxFromTree(nodes, [key("flex-layout.row#hero")])).toEqual({
      x: 0,
      y: 100,
      width: 400,
      height: 300,
    });
    expect(boxFromTree(nodes, [key("whatsapp-button#home")])).toEqual({
      x: 340,
      y: 700,
      width: 40,
      height: 40,
    });
    // Read, and nothing of it seen: hidden. Past a cap: unknown.
    expect(boxFromTree(nodes, [key("flex-layout.row#news")])).toBeNull();
    expect(boxFromTree(nodes, [key("flex-layout.row#news")], true)).toBeUndefined();
  });

  it("gives a page's height share only when every row's box was read", () => {
    const h = declaredView("desktop", html, {
      nodes: [
        { key: "body", rect: { x: 0, y: 0, width: 1440, height: 1000 } },
        ...v.sections.flatMap((s, i) =>
          s.elements[0]
            ? [{ key: s.elements[0], rect: { x: 0, y: i * 60, width: 1440, height: 50 } }]
            : [],
        ),
      ],
    });
    if (!h) throw new Error("no view");
    const two = declaredPlan([{ path: "/", kind: "home", views: [view(html), h] }]);
    const cov = two.pages[0]?.coverage;
    // Mobile was read with no geometry: no height there, never a guess.
    expect(Object.keys(cov?.height ?? {})).toEqual(["desktop"]);
    expect(cov?.height?.desktop).toBeGreaterThan(0.4);
    expect(cov?.height?.desktop).toBeLessThan(1);
  });
});

describe("buildMigrationPlan with declared pages", () => {
  const component = (role: string, selector: string): MigratedComponent =>
    ({
      role,
      selector,
      html: "",
      computedStyles: null,
      screenshotPath: "",
      assets: { images: [], backgroundImages: [], fonts: [] },
      links: [],
      textContent: [],
      tailwind: [],
      interactions: [],
      scope: "page",
      nameFrom: "heuristic",
    }) as MigratedComponent;
  const bundle = (pages: MigratedPage[]): MigrationBundle =>
    ({
      url: "https://www.example.com",
      timestamp: "2027-01-01T00:00:00.000Z",
      viewport: "mobile",
      platform: "vtex",
      theme: {},
      assets: {},
      pages,
      components: pages.flatMap((p) => p.components),
    }) as unknown as MigrationBundle;
  const guessed = ["submenu", "submenu-nav", "product-submenu"].map((r) =>
    component(r, "#header-menu > li:nth-of-type(8) > nav"),
  );
  const input = (declared: boolean) => ({
    bundle: bundle([
      {
        url: "https://www.example.com/",
        path: "/",
        kind: "home",
        components: guessed,
        ...(declared ? { declared: [view(acmeHome())] } : {}),
      },
    ]),
    source: { kind: "live-only", label: "live", dir: null },
    inventory: { components: [], notes: [] },
  });

  it("takes the declared sections for rows, not the detector's guesses", () => {
    const plan = buildMigrationPlan(input(true));
    expect(plan.components.length).toBe(9);
    expect(plan.components.some((c) => c.name.includes("submenu"))).toBe(false);
    expect(plan.pages[0]?.sections).toHaveLength(13);
    expect(plan.pages[0]?.coverage?.sections).toEqual({ visual: 11, inRows: 10 });
  });

  it("leaves a store with no declared sections as it was", () => {
    const plan = buildMigrationPlan(input(false));
    expect(plan.components.map((c) => c.name)).toEqual([
      "submenu",
      "submenu-nav",
      "product-submenu",
    ]);
    expect(plan.pages[0]).not.toHaveProperty("sections");
    expect(plan.pages[0]).not.toHaveProperty("coverage");
  });
});
