import { describe, expect, it } from "vitest";
import {
  buildDecofiles,
  decofileText,
  pageSlug,
  registeredSections,
} from "../../src/migrate/vtex/decofile.ts";
import type { VtexBlock } from "../../src/migrate/vtex/runtime.ts";
import { blockNameFromTreePath, parentTreePath } from "../../src/migrate/vtex/runtime.ts";

const block = (treePath: string, props: Record<string, unknown> | null = null): VtexBlock => ({
  treePath,
  blockName: blockNameFromTreePath(treePath),
  component: null,
  parent: parentTreePath(treePath),
  props,
});

const IMG = "https://acme.vtexassets.com/arquivos/ids/1/banner.jpg";
const MISSED = "https://acme.vtexassets.com/arquivos/ids/2/other.jpg";

/** A store as its runtime serialises it: a home, a listing and a product page, a header and a footer. */
const BLOCKS: VtexBlock[] = [
  block("store.home/header.full"),
  block("store.home/header.full/logo#main", {
    title: "Acme",
    url: "https://acme.vtexassets.com/logo.png",
  }),
  block("store.home/header.full/menu#top"),
  block("store.home/header.full/menu#top/menu-item#a", {
    itemProps: { text: "Women", href: "/women" },
  }),
  block("store.home/header.full/menu#top/menu-item#b", {
    itemProps: { text: "Sale", href: "/sale" },
  }),
  block("store.home/flex-layout.row#hero"),
  block("store.home/flex-layout.row#hero/slider-layout#banners"),
  block("store.home/flex-layout.row#hero/slider-layout#banners/image#1", {
    src: IMG,
    alt: "Summer",
    link: { url: "/summer" },
  }),
  block("store.home/flex-layout.row#hero/slider-layout#banners/image#2", {
    src: MISSED,
    alt: "Winter",
  }),
  block("store.home/rich-text#promo", { text: "**Free shipping** over 100" }),
  block("store.home/list-context.product-list#deals", {
    collection: "137",
    orderBy: "OrderByTopSaleDESC",
    maxItems: 8,
  }),
  block("store.home/list-context.product-list#deals/product-summary.shelf", { showBadge: true }),
  block("store.home/condition-layout.binding#b2b"),
  block("store.home/condition-layout.binding#b2b/info-card#b2b", {
    headline: "For companies",
    subhead: "Bulk prices",
    callToActionText: "Apply",
    callToActionUrl: "/b2b",
  }),
  block("store.home/custom-countdown#black", {
    label: "Black Friday starts in",
    endDate: "2026-11-27",
  }),
  block("store.home/responsive-layout.mobile#m"),
  block("store.home/responsive-layout.mobile#m/rich-text#m", { text: "Mobile only copy" }),
  block("store.home/footer.full"),
  block("store.home/footer.full/menu#help", { title: "Help" }),
  block("store.home/footer.full/menu#help/menu-item#faq", {
    itemProps: { text: "FAQ", href: "/faq" },
  }),
  block("store.home/footer.full/rich-text#copy", { text: "© 2026 Acme" }),
  block("store.search#category/search-result-layout"),
  block("store.search#category/search-result-layout/rich-text#seo", { text: "Women's clothing" }),
  block("store.product/flex-layout.row#pdp"),
  block("store.product/flex-layout.row#pdp/product-name"),
];

const PAGES = [
  {
    path: "/",
    kind: "home" as const,
    vtexRoots: ["store.home"],
    head: { title: "Acme Store", description: "Clothes" },
  },
  { path: "/women", kind: "other" as const, vtexRoots: ["store.search#category"] },
  { path: "/shirt-a/p", kind: "pdp" as const, vtexRoots: ["store.product"] },
  { path: "/shirt-b/p", kind: "pdp" as const, vtexRoots: ["store.product"] },
  { path: "/about", kind: "other" as const },
];

const build = () =>
  buildDecofiles({ pages: PAGES, blocks: BLOCKS, images: { [IMG]: "assets/content/banner.jpg" } });

describe("buildDecofiles", () => {
  it("writes the home, the listing, one product template, the header and the footer", () => {
    const out = build();
    expect(Object.keys(out.files).sort()).toEqual([
      ".deco/blocks/Footer.json",
      ".deco/blocks/Header.json",
      ".deco/blocks/pages-home.json",
      ".deco/blocks/pages-slug-p.json",
      ".deco/blocks/pages-women.json",
    ]);
    const home = out.files[".deco/blocks/pages-home.json"] as Record<string, any>;
    expect(home.path).toBe("/");
    expect(home.seo).toEqual({
      __resolveType: "site/sections/Seo.ts",
      title: "Acme Store",
      description: "Clothes",
    });
    expect(home.sections.map((s: any) => s.__resolveType)).toEqual([
      "site/sections/BannerCarousel.tsx",
      "site/sections/RichText.tsx",
      "site/sections/ProductShelf.tsx",
      "site/sections/Hero.tsx",
    ]);
    expect(home.sections[0].slides).toEqual([
      { image: "/content/banner.jpg", alt: "Summer", href: "/summer" },
      { image: MISSED, alt: "Winter" },
    ]);
    expect(home.sections[2]).toEqual({
      __resolveType: "site/sections/ProductShelf.tsx",
      collection: "137",
      orderBy: "OrderByTopSaleDESC",
      count: 8,
    });
    expect(out.files[".deco/blocks/Header.json"]).toEqual({
      __resolveType: "site/sections/Header.tsx",
      logoText: "Acme",
      logo: "https://acme.vtexassets.com/logo.png",
      links: [
        { label: "Women", href: "/women" },
        { label: "Sale", href: "/sale" },
      ],
    });
    expect(out.files[".deco/blocks/Footer.json"]).toEqual({
      __resolveType: "site/sections/Footer.tsx",
      columns: [{ heading: "Help", links: [{ label: "FAQ", href: "/faq" }] }],
      copyright: "© 2026 Acme",
    });
    const pdp = out.files[".deco/blocks/pages-slug-p.json"] as Record<string, any>;
    expect(pdp.path).toBe("/:slug/p");
    expect(pdp.sections[0].__resolveType).toBe("site/sections/ProductDetails.tsx");
    expect(out.assets).toEqual([
      { from: "assets/content/banner.jpg", to: "public/content/banner.jpg" },
    ]);
    expect(out.unsourced).toEqual(["/about"]);
  });

  it("lists what the outside cannot know, with where it was seen, and invents none of it", () => {
    const { open, files } = build();
    const at = (what: RegExp) =>
      open.filter((o) => what.test(o.what)).map((o) => `${o.page} ${o.at}`);
    expect(open.length).toBeGreaterThanOrEqual(5);
    expect(at(/collection 137/)).toEqual(["/ store.home/list-context.product-list#deals"]);
    expect(at(/under a condition/)).toEqual(["/ store.home/condition-layout.binding#b2b"]);
    expect(at(/not placed: custom-countdown/)).toEqual(["/ store.home/custom-countdown#black"]);
    expect(at(/not downloaded/)).toEqual([
      "null store.home/header.full",
      "/ store.home/flex-layout.row#hero/slider-layout#banners",
    ]);
    expect(at(/mobile-only/)).toEqual(["/ store.home/responsive-layout.mobile#m"]);
    expect(at(/every other category path/)).toEqual([
      "/women store.search#category/search-result-layout",
    ]);
    // False positive: the countdown's text and the mobile copy are not anywhere in what was written.
    const written = Object.values(files).map(decofileText).join("");
    expect(written).not.toContain("Black Friday");
    expect(written).not.toContain("Mobile only copy");
    // The per-product template of a shelf is no content of the page.
    expect(written).not.toContain("showBadge");
  });

  it("writes the header and the footer a store serialises in the slots around the page (#908)", () => {
    // As the capture leaves them: the `$` slot itself is dropped (`readVtexBlockTree`), its blocks are kept.
    const slotted = [
      block("store.home/$before_header.full/header.full"),
      block("store.home/$before_header.full/header.full/header-layout.desktop"),
      block("store.home/$before_header.full/header.full/header-layout.desktop/menu#d"),
      block("store.home/$before_header.full/header.full/header-layout.desktop/menu#d/menu-item#a", {
        itemProps: { text: "Women", href: "/women" },
      }),
      // The same menu again in the phone's header: one link, not two.
      block("store.home/$before_header.full/header.full/header-layout.mobile"),
      block("store.home/$before_header.full/header.full/header-layout.mobile/menu#m"),
      block("store.home/$before_header.full/header.full/header-layout.mobile/menu#m/menu-item#a", {
        itemProps: { text: "Women", href: "/women" },
      }),
      // False positive: a slot that is not the header's holds no header link.
      block("store.home/$before_promo-bar/link#promo", { label: "Promo", href: "/promo" }),
      block("store.home/rich-text#promo", { text: "Free shipping" }),
      block("store.home/$after_footer/menu#help", { title: "Help" }),
      block("store.home/$after_footer/menu#help/menu-item#faq", {
        itemProps: { text: "FAQ", href: "/faq" },
      }),
      block("store.home/$after_footer/rich-text#copy", { text: "© 2026 Acme" }),
    ];
    const { files, pages } = buildDecofiles({
      pages: PAGES.slice(0, 1),
      blocks: slotted,
      images: {},
    });
    expect(files[".deco/blocks/Header.json"]).toMatchObject({
      __resolveType: "site/sections/Header.tsx",
      links: [{ label: "Women", href: "/women" }],
    });
    expect(files[".deco/blocks/Footer.json"]).toEqual({
      __resolveType: "site/sections/Footer.tsx",
      columns: [{ heading: "Help", links: [{ label: "FAQ", href: "/faq" }] }],
      copyright: "© 2026 Acme",
    });
    // The page holds its own rows only: the layout is not a section of it.
    expect(pages).toEqual([
      { path: "/", file: ".deco/blocks/pages-home.json", sections: ["site/sections/RichText.tsx"] },
    ]);
  });

  it("names a row that gives no section and said nothing, never leaves it out in silence (#908)", () => {
    const rows = [
      block("store.home/rich-text#promo", { text: "Free shipping" }),
      // A third party's widget: an id, no text, nothing a section here maps.
      {
        ...block("store.home/reviews-carousel#home", { storeKey: "ak-1" }),
        component: "thirdco.reviews@2.x/Reviews",
      },
      block("store.home/custom-countdown#black", { label: "Black Friday starts in" }),
    ];
    const { open, pages } = buildDecofiles({ pages: PAGES.slice(0, 1), blocks: rows, images: {} });
    expect(pages[0]?.sections).toEqual(["site/sections/RichText.tsx"]);
    expect(open.map((o) => `${o.at}: ${o.what.split(":")[0]}`)).toEqual([
      "store.home/reviews-carousel#home: nothing written for reviews-carousel (thirdco.reviews@2.x)",
      // Said once, by what already named it.
      "store.home/custom-countdown#black: not placed",
    ]);
  });

  it("gives the same bytes for the same capture", () => {
    const a = build();
    const b = build();
    const bytes = (x: typeof a) =>
      Object.entries(x.files)
        .map(([k, v]) => k + decofileText(v))
        .join("\n");
    expect(bytes(a)).toBe(bytes(b));
    expect(JSON.stringify(a.open)).toBe(JSON.stringify(b.open));
  });

  it("writes nothing for a capture that read no block tree", () => {
    const out = buildDecofiles({ pages: PAGES, blocks: [], images: {} });
    expect(out.files).toEqual({});
    expect(out.unsourced).toEqual(PAGES.map((p) => p.path));
  });
});

describe("helpers", () => {
  it("names a page's file after its route", () => {
    expect(["/", "/s", "/:slug/p", "/Women/Shirts/"].map(pageSlug)).toEqual([
      "home",
      "s",
      "slug-p",
      "women-shirts",
    ]);
  });

  it("reads the section keys a .deco/index.ts registers", () => {
    const keys = registeredSections(`export default {
  page: (input: ResolvedPage) => input,
  "site/sections/Header.tsx": section<HeaderProps>("site/sections/Header.tsx"),
  'site/sections/Hero.tsx': section<HeroProps>('site/sections/Hero.tsx'),
  "site/sections/Seo.ts": (props: SeoProps): PageSeo => props,
}`);
    expect([...keys]).toEqual([
      "site/sections/Header.tsx",
      "site/sections/Hero.tsx",
      "site/sections/Seo.ts",
    ]);
  });
});
