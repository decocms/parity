/**
 * A rendered VTEX IO page, made up: the render runtime's block tree (`__RUNTIME__`, split with the tree in its own
 * template as a live store serves it) and the DOM the store renders from it. The shape follows a real store read
 * during a migration: a header slot that renders several siblings before the page's own list, the runtime's
 * `vtex-render__container-id-<instance>` wrapper around every block of that list, the footer's siblings after it.
 */

export interface IoBlock {
  /** The block id, `component#instance`. */
  id: string;
  /** `vendor.app@x.y.z/Component`. */
  component: string;
  blockClass?: string;
  children?: IoBlock[];
}

export interface IoSection extends IoBlock {
  /** The section's rendered body inside its wrapper; absent = the runtime rendered no wrapper for it. */
  html?: string;
}

export interface IoPage {
  page?: string;
  header?: IoBlock & { html: string };
  sections: IoSection[];
  footer?: IoBlock & { html: string };
}

function flatten(base: string, b: IoBlock, out: Record<string, unknown>) {
  const path = `${base}/${b.id}`;
  out[path] = {
    blockId: `acme.store@1.x:${b.id}`,
    component: b.component,
    props: b.blockClass ? { blockClass: b.blockClass } : {},
  };
  for (const c of b.children ?? []) flatten(path, c, out);
}

export function ioPage(o: IoPage): string {
  const page = o.page ?? "store.home";
  const ext: Record<string, unknown> = {
    [page]: {
      blockId: `vtex.store@2.x:${page}`,
      component: "vtex.render-runtime@8.1.0/LayoutContainer",
    },
  };
  if (o.header) flatten(page, { ...o.header, id: `$before_${o.header.id}` }, ext);
  for (const s of o.sections) flatten(page, s, ext);
  if (o.footer) flatten(page, { ...o.footer, id: `$after_${o.footer.id}` }, ext);
  ext[`${page}/$after_pixels`] = { component: "vtex.render-runtime@8.1.0/ExtensionContainer" };
  ext[`${page}/$after_pixels/pixel.gtm`] = { component: "vtex.google-tag-manager@3.0.0/index" };
  const instance = (id: string) => (id.includes("#") ? id.slice(id.indexOf("#") + 1) : id);
  const body = o.sections
    .filter((s) => s.html !== undefined)
    .map((s) => `<div class="vtex-render__container-id-${instance(s.id)}">${s.html}</div>`)
    .join("");
  return `<!doctype html><html><head><title>acme</title>
<template data-type="json" data-varname="__RUNTIME__"><script>${JSON.stringify({ account: "acme", page })}</script></template>
<template data-type="json" data-varname="__RUNTIME__" data-field="extensions"><script>${JSON.stringify(ext)}</script></template>
</head><body><div class="render-container"><div class="render-provider"><div class="vtex-store__template"><div class="flex flex-column">${o.header?.html ?? ""}<div><div class="flex flex-grow-1">${body}</div></div>${o.footer?.html ?? ""}</div></div></div></div></body></html>`;
}

/** The store's header: a top bar and the header itself, the header holding a menu with many nested menus. */
export const ACME_HEADER: IoBlock & { html: string } = {
  id: "acme-header",
  component: "acme.store@1.2.0/Header",
  children: [
    { id: "menu#main", component: "vtex.menu@2.35.0/Menu", blockClass: "main-menu" },
    {
      id: "minicart.v2#header",
      component: "vtex.minicart@2.69.0/Minicart",
      blockClass: "header-cart",
    },
    {
      id: "search-bar",
      component: "vtex.store-components@3.179.1/SearchBar",
      blockClass: "header-search",
    },
    { id: "login-content", component: "vtex.login@2.70.0/LoginContent" },
    { id: "vwo-script", component: "acme.store@1.2.0/VwoScript" },
  ],
  html: `<div class="topbar">free shipping over 100</div><header class="site-header"><nav class="vtex-menu-2-x-menuContainer vtex-menu-2-x-menuContainer--main-menu"><ul id="header-menu">${[
    "phones",
    "tablets",
    "watches",
    "audio",
    "deals",
    "support",
    "stores",
    "more",
  ]
    .map(
      (m) =>
        `<li><a href="/${m}">${m}</a><nav class="submenu"><a href="/${m}/all">all ${m}</a></nav></li>`,
    )
    .join(
      "",
    )}</ul></nav><div class="vtex-minicart-2-x-minicartWrapperContainer vtex-minicart-2-x-minicartWrapperContainer--header-cart">cart</div><div class="vtex-store-components-3-x-searchBarContainer vtex-store-components-3-x-searchBarContainer--header-search"><input placeholder="search"></div></header>`,
};

export const ACME_FOOTER: IoBlock & { html: string } = {
  id: "footer",
  component: "acme.store-footer@1.0.0/Footer",
  html: `<div class="acme-store-footer-1-x-footerSpacer"></div><div class="acme-store-footer-1-x-footerLayout"><a href="/about">about</a><a href="/help">help</a></div>`,
};

/** A FAQ block: a title and a list of questions, the same structure wherever the store places it. */
export const faq = (id: string, questions: number): IoSection => ({
  id,
  component: "vtex.flex-layout@0.21.6/FlexLayout",
  children: [
    { id: `rich-text#${id}-title`, component: "vtex.rich-text@0.16.0/index" },
    {
      id: `disclosure-layout-group#${id}`,
      component: "vtex.disclosure-layout@1.6.0/DisclosureLayoutGroup",
      children: Array.from({ length: questions }, (_, i) => ({
        id: `disclosure-layout#${id}-q${i}`,
        component: "vtex.disclosure-layout@1.6.0/DisclosureLayout",
      })),
    },
  ],
  html: `<h2>Questions</h2>${Array.from({ length: questions }, (_, i) => `<details><summary>question ${i}</summary>answer</details>`).join("")}`,
});

/** The home: eleven sections of its own, a head tag among them and one the runtime rendered no wrapper for. */
export function acmeHome(): string {
  const banner = (id: string): IoSection => ({
    id,
    component: "vtex.flex-layout@0.21.6/FlexLayout",
    children: [
      { id: `list-context.image-list#${id}`, component: "vtex.store-image@0.20.0/ImageList" },
    ],
    html: `<img src="/${id}.jpg" alt="${id}">`,
  });
  return ioPage({
    header: ACME_HEADER,
    footer: ACME_FOOTER,
    sections: [
      banner("flex-layout.row#hero"),
      { id: "head-tag#home", component: "acme.store@1.2.0/HeadTag", html: "" },
      {
        id: "flex-layout.row#benefits",
        component: "vtex.flex-layout@0.21.6/FlexLayout",
        children: [1, 2, 3].map((i) => ({
          id: `rich-text#benefit-${i}`,
          component: "vtex.rich-text@0.16.0/index",
        })),
        html: "<p>free shipping</p><p>12x</p><p>pickup</p>",
      },
      {
        id: "shelf#best-sellers",
        component: "vtex.shelf@1.50.0/Shelf",
        children: [
          {
            id: "product-summary.shelf",
            component: "vtex.product-summary@2.90.0/ProductSummaryCustom",
          },
        ],
        html: "<section><a>phone one</a><a>phone two</a></section>",
      },
      banner("flex-layout.row#categories"),
      {
        id: "home-services",
        component: "acme.store@1.2.0/HomeServices",
        html: "<p>repairs and trade-in</p>",
      },
      {
        id: "experimental__visibility-layout#off-season",
        component: "vtex.visibility-layout@0.2.1/Experimental__VisibilityLayout",
        html: "",
      },
      banner("flex-layout.row#news"),
      // The runtime wrote no wrapper for it, and it has no blockClass: nothing on the page says where it is.
      { id: "acme-countdown", component: "acme.store@1.2.0/Countdown" },
      faq("flex-layout.row#home-faq", 4),
      {
        id: "whatsapp-button#home",
        component: "acme.store@1.2.0/WhatsAppButton",
        html: "<a href='https://wa.example.com'>chat</a>",
      },
    ],
  });
}

/** A product page: one section holding the gallery, name, price, variations and buy button; reviews; a shelf. */
export function acmeProduct(): string {
  return ioPage({
    page: "store.product",
    header: ACME_HEADER,
    footer: ACME_FOOTER,
    sections: [
      {
        id: "flex-layout.row#product-main",
        component: "vtex.flex-layout@0.21.6/FlexLayout",
        children: [
          { id: "product-images", component: "vtex.store-components@3.179.1/ProductImages" },
          { id: "product-name", component: "vtex.store-components@3.179.1/ProductName" },
          { id: "product-price#main", component: "vtex.product-price@1.30.0/SellingPrice" },
          { id: "sku-selector", component: "acme.store@1.2.0/SkuSelectorCustom" },
          { id: "add-to-cart-button", component: "vtex.add-to-cart-button@0.31.0/Wrapper" },
        ],
        html: `<img src="/p.jpg" alt="phone"><h1>phone</h1><span>R$ 1.000</span><button>buy</button>`,
      },
      {
        id: "product-description",
        component: "vtex.store-components@3.179.1/ProductDescription",
        html: "<p>a phone</p>",
      },
      {
        id: "flex-layout.row#reviews",
        component: "vtex.flex-layout@0.21.6/FlexLayout",
        children: [{ id: "product-reviews", component: "acme.reviews@1.0.0/Reviews" }],
        html: "<p>5 stars</p>",
      },
      {
        id: "shelf#related",
        component: "vtex.shelf@1.50.0/Shelf",
        children: [
          {
            id: "product-summary.shelf",
            component: "vtex.product-summary@2.90.0/ProductSummaryCustom",
          },
        ],
        html: "<section><a>case</a></section>",
      },
      {
        id: "whatsapp-button#pdp",
        component: "acme.store@1.2.0/WhatsAppButton",
        html: "<a href='https://wa.example.com'>chat</a>",
      },
    ],
  });
}

/** An institutional page: the same FAQ structure as the home's, under another name and with other questions. */
export function acmeHelp(): string {
  return ioPage({
    page: "store.custom#help",
    header: ACME_HEADER,
    footer: ACME_FOOTER,
    sections: [
      {
        id: "rich-text#help-title",
        component: "vtex.rich-text@0.16.0/index",
        html: "<h1>Help</h1>",
      },
      faq("flex-layout.row#help-faq", 7),
      { id: "meta-tags#help", component: "acme.store@1.2.0/MetaTags", html: "" },
    ],
  });
}
