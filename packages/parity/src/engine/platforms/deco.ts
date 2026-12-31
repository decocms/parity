import type { PageSectionAdapter, SectionAdapter } from "./index.ts";

/**
 * deco's storefront framework, as a page shows it: how a section announces itself, the routes a
 * lazy section renders through, its worker cache's stamp, its asset hosts and its admin routes.
 */
export const decoSections: SectionAdapter = {
  platform: "deco",
  header: "x-deco-section",
  marker: "[data-deco-section]",
  // `/deco/render` is the TanStack admin's preview route, `/_loader` Fresh's; both end in the section.
  lazyRoutes: ["deco/render", "_loader"],
};

/** Hosts of deco's own asset storage, edge cache and image proxy: the storefront's infra. */
export const decoAssetHosts = ["decoassets", "decocache", "decoims"] as const;

/** Header deco's worker cache stamps on a stored entry, epoch ms. */
export const decoCacheStoredAtHeader = "x-deco-stored-at";

/** Routes deco serves under the site, and the block registry its build writes. */
export const decoRoutes = {
  meta: "/deco/meta",
  invoke: "/deco/invoke",
  blocksFile: [".deco", "blocks.gen.json"],
} as const;

/**
 * The hooks deco storefronts put on their markup. Generic selector lists splice these in at the
 * place they always held: a list's order is its resolution order.
 */
export const decoSelectors = {
  /** `data-deco="view-product"`: the product card link, also what their analytics listen to. */
  productCard: "[data-deco='view-product']",
  /** `data-deco="add-to-cart"`: the real CTA, not a sticky-bar copy. */
  buyButton: "[data-deco='add-to-cart']",
} as const;

/** A section root carries the block's manifest key; its last path piece, without the extension, names it. */
export const decoPageSections: PageSectionAdapter = {
  platform: "deco",
  nameOf: (_tag, attrs) => {
    const key = attrs["data-manifest-key"];
    if (key === undefined) return null;
    return (
      key
        .split("/")
        .pop()
        ?.replace(/\.[jt]sx?$/, "") ?? ""
    );
  },
};
