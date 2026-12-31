import type { LoginAdapter } from "./index.ts";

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
