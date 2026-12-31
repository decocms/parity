import type { LoginAdapter, PlatformSection, StructureAdapter } from "./index.ts";

/**
 * VTEX's login, as the platform serves it: the IO login app (`vtex.login`, `vtex.my-authentication`,
 * `vtex.react-vtexid`) or the vtexid UI, on the store's host through a proxy route or on VTEX's own.
 */
export const vtexLogin: LoginAdapter = {
  platform: "vtex",
  host: /vtexid|myvtex|vtexcommercestable|vtex\.com/i,
  // NOT bare `__RUNTIME__`: deco storefronts define it too (found on a TanStack candidate).
  runtimeGlobal: "__RENDER_8_RUNTIME__",
  // NOT the bundle names: a storefront page that merely loads the login app's assets would read as
  // platform-served.
  runtimeHtml: /vtex\.render-runtime|\/_v\/segment|vtex-io/i,
  frame: /vtexid|\/login|authentication/i,
  frameHtml: /<iframe[^>]+(vtexid|authentication)/i,
  asset: /vtex\.(my-authentication|react-vtexid|login)@/i,
  servedBy: (headers) =>
    Object.keys(headers).some((h) => h.startsWith("x-vtex")) ||
    /vtex/i.test(`${headers["powered-by"] ?? ""} ${headers["x-powered-by"] ?? ""}`),
};

/** Hosts of VTEX's CDN and image server: the store's own infra, not a third party. */
export const vtexAssetHosts = ["vtexassets", "vteximg"] as const;

/**
 * VTEX's own markup, by what it marks: IO's CSS handles and the legacy checkout's ids. Generic
 * selector lists splice these in at the place they always held, because a list's order is its
 * resolution order; and they stay there on every site, since detection runs on prod only and VTEX
 * sits behind other storefronts.
 */
export const vtexSelectors = {
  searchInput: ".vtex-search-bar__input",
  searchSuggestions: ".vtex-search-bar__autocomplete",
  cartItemRow: ".vtex-minicart-2-x-item",
  cartItemName: [".vtex-minicart-2-x-itemNameContainer", ".vtex-checkout-summary-0-x-itemName"],
  cartTotalPrice: ".vtex-minicart-2-x-totalValue",
  pdpGalleryThumbnail: ".vtex-store-components-3-x-productImagesThumb",
  pdpGalleryMain: ".vtex-store-components-3-x-productImageTag--main",
  productTitle: ".vtex-store-components-3-x-productNameContainer",
  /** The legacy checkout's "close order" button on /checkout/#/cart. */
  checkoutButton: "#cart-to-orderform",
  shippingOption: ".vtex-omnishipping-1-x-leanShippingOption",
  logout: "a[href*='/api/vtexid/pub/logout' i]",
} as const;

interface IoRuntime {
  account?: unknown;
  page?: unknown;
  extensions?: Record<string, { blockId?: unknown; component?: unknown } | null>;
}

/**
 * IO serializes its render runtime into the server HTML for hydration, as a JSON `<template>`
 * (`data-varname="__RUNTIME__"`) or, on older stores, an inline assignment. Read from the HTML and
 * not from `window`: the inventory fetches pages, it does not open a browser per page.
 */
function ioRuntime(html: string): IoRuntime | null {
  const m =
    html.match(
      /<template[^>]*data-varname=["']__RUNTIME__["'][^>]*>\s*<script[^>]*>([\s\S]*?)<\/script>/i,
    ) ?? html.match(/__RUNTIME__\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/);
  if (!m?.[1]) return null;
  try {
    const rt = JSON.parse(m[1]) as IoRuntime;
    return rt && typeof rt === "object" && rt.extensions && typeof rt.extensions === "object"
      ? rt
      : null;
  } catch {
    return null;
  }
}

/** `vendor.app@2.x:block#instance` (a block id) or `vendor.app@2.3.1/Component` (a component path). */
const APP_REF = /^([a-z0-9-]+)\.([a-z0-9-]+)@(\d+)\.[^:/]*[:/](.+)$/i;

/**
 * Each top-level block of the page, in the runtime's order (the tree's), with the app that ships it.
 * `$`-slots (`$before_header`, `$after_footer`) are layout plumbing: their children are what renders,
 * so the walk goes through them. A `responsive-layout.mobile` row renders on phones only.
 */
export const vtexStructure: StructureAdapter = {
  platform: "vtex",
  sections: (html) => {
    const rt = ioRuntime(html);
    if (!rt?.extensions) return null;
    const paths = Object.keys(rt.extensions);
    const page =
      typeof rt.page === "string" && paths.includes(rt.page)
        ? rt.page
        : paths.find((p) => !p.includes("/"));
    if (!page) return null;
    const account = typeof rt.account === "string" ? rt.account.toLowerCase() : null;
    const out: PlatformSection[] = [];
    for (const path of paths) {
      if (!path.startsWith(`${page}/`)) continue;
      const segs = path.slice(page.length + 1).split("/");
      const leaf = segs.at(-1) ?? "";
      if (leaf.startsWith("$") || !segs.slice(0, -1).every((s) => s.startsWith("$"))) continue;
      const ext = rt.extensions[path] ?? {};
      const ref = [ext.blockId, ext.component]
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.match(APP_REF))
        .find(Boolean);
      const id = leaf.includes(":") ? leaf.slice(leaf.lastIndexOf(":") + 1) : leaf;
      const component = id.split("#")[0] ?? id;
      const vendor = ref?.[1]?.toLowerCase();
      out.push({
        id,
        component,
        ...(typeof ext.blockId === "string" ? { block: ext.blockId } : {}),
        ...(ref && vendor
          ? {
              app: {
                vendor,
                name: (ref[2] as string).toLowerCase(),
                major: Number(ref[3]),
                origin: vendor === "vtex" ? "native" : vendor === account ? "own" : "third-party",
              },
            }
          : {}),
        ...(/^responsive-layout\.(mobile|phone)$/.test(component)
          ? { viewport: "mobile" as const }
          : /^responsive-layout\.desktop$/.test(component)
            ? { viewport: "desktop" as const }
            : {}),
      });
    }
    return out.length ? out : null;
  },
};
