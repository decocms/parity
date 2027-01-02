import * as cheerio from "cheerio";
import { parseDecoPages } from "../../diff/sitemap.ts";
import type {
  GuardedRequest,
  PageSectionAdapter,
  PlatformSection,
  RequestAdapter,
  SectionAdapter,
  StructureAdapter,
} from "./index.ts";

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

/**
 * A deco page lists its sections as `data-manifest-key` roots. Only the outermost: a section that
 * nests another renders it, and the inner one is part of it, not a row of the page. The pages
 * loader is where a deco site declares its CMS pages, many of which no sitemap lists.
 */
export const decoStructure: StructureAdapter = {
  platform: "deco",
  sections: (html) => {
    if (!html.includes("data-manifest-key")) return null;
    const $ = cheerio.load(html);
    const out: PlatformSection[] = [];
    $("[data-manifest-key]").each((_, el) => {
      if ($(el).parents("[data-manifest-key]").length) return;
      const key = $(el).attr("data-manifest-key")?.trim();
      if (key) out.push({ id: key, component: key });
    });
    return out.length ? out : null;
  },
  routes: { path: "/live/invoke/website/loaders/pages.ts", parse: parseDecoPages },
};

/** The invoke keys of a request to deco's invoke route: one (`{"key": …}` or a path suffix), or a batch's. */
function invokeKeys({ url, body }: GuardedRequest): string[] | null {
  const path = URL.canParse(url) ? new URL(url).pathname : url;
  if (!/\/(?:deco|live)\/invoke(?:\/|$)/.test(path)) return null;
  const suffix = /\/(?:deco|live)\/invoke\/(.+)$/.exec(path)?.[1];
  if (suffix) return [suffix];
  let parsed: unknown;
  try {
    parsed = JSON.parse(body ?? "");
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const keyOf = (v: unknown) => {
    const o = v as { key?: unknown; __resolveType?: unknown } | null;
    const k = o?.key ?? o?.__resolveType;
    return typeof k === "string" ? k : null;
  };
  const one = keyOf(parsed);
  if (one) return [one];
  // A batch: `{"a": {"key": …}, "b": {"key": …}}`. One value that names nothing makes it unreadable.
  const all = Object.values(parsed).map(keyOf);
  return all.every((k): k is string => k !== null) ? all : [];
}

/**
 * deco's invoke route runs a block by its key, and the key says what the block is: `…/loaders/…` reads,
 * `…/actions/…` writes (the cart's `addItems`, a newsletter). A page invokes loaders by POST on load, so
 * a guard that stopped every POST would measure a shelf with no products.
 */
export const decoRequests: RequestAdapter = {
  platform: "deco",
  kind: (r) => {
    const keys = invokeKeys(r);
    if (keys === null || keys.length === 0) return null;
    if (keys.some((k) => /(^|\/)actions\//.test(k)))
      return { kind: "write", why: "a deco invoke of an action" };
    if (keys.every((k) => /(^|\/)loaders\//.test(k)))
      return { kind: "read", why: "a deco invoke of loaders" };
    return null;
  },
};
