import type { PageKind } from "../sitemap-discover.ts";
import type {
  LoginAdapter,
  PageSectionAdapter,
  PlatformApp,
  PlatformSection,
  StructureAdapter,
} from "./index.ts";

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

/** An IO app's CSS handle: `vtex-<app>-<major>-x-<handle>`, and the block's `blockClass` after `--`. */
const IO_HANDLE = /^vtex-([a-z][a-z\d-]*?)-\d+-x-([a-zA-Z]\w*)(?:--([\w-]+))?$/;

/**
 * VTEX IO renders no section key: each block's root carries its app's CSS handle, and the store's
 * `blockClass` when it gave one. The block id itself lives only in `__RUNTIME__`, not in the markup.
 * A handle with a `blockClass` names the instance the store configured (`flexRow--home-banner`);
 * without one, the app and the handle (`store-components/productImagesContainer`). Blocks nest
 * (a flex row of flex cols), so the outermost one that holds the page is looked into.
 */
export const vtexIoPageSections: PageSectionAdapter = {
  platform: "vtex",
  nests: true,
  nameOf: (_tag, attrs) => {
    const all = (attrs.class ?? "").split(/\s+/).flatMap((c) => {
      const m = IO_HANDLE.exec(c);
      return m ? [m] : [];
    });
    const own = all.find((m) => m[3]) ?? all[0];
    if (!own) return null;
    return own[3] ? `${own[2]}--${own[3]}` : `${own[1]}/${own[2]}`;
  },
};

interface IoExtension {
  blockId?: unknown;
  component?: unknown;
}
interface IoRuntime {
  account?: unknown;
  page?: unknown;
  extensions?: Record<string, IoExtension | null>;
}

const parsed = (json: string | undefined): Record<string, unknown> => {
  try {
    const v = JSON.parse(json ?? "null");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
};

/**
 * IO serializes its render runtime into the server HTML for hydration: whole, in one JSON
 * `<template data-varname="__RUNTIME__">`, or split, with the big fields in templates of their own
 * (`data-field="extensions"`, the block tree); older stores assign it inline. Read from the HTML and
 * not from `window`: the inventory fetches pages, it does not open a browser per page.
 */
function ioRuntime(html: string): IoRuntime | null {
  if (!html.includes("__RUNTIME__")) return null;
  const rt: IoRuntime = {};
  for (const [, attrs, json] of html.matchAll(
    /<template([^>]*data-varname=["']__RUNTIME__["'][^>]*)>\s*<script[^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    const field = attrs?.match(/data-field=["']([^"']+)["']/i)?.[1];
    if (!field) Object.assign(rt, parsed(json));
    else if (field === "extensions") rt.extensions = parsed(json) as IoRuntime["extensions"];
  }
  // Also when only the tree has a template: the account then is in the inline assignment, and without it
  // the store's own apps would read as third parties.
  if (!rt.extensions || !rt.account) {
    const inline = html.match(/__RUNTIME__\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/)?.[1];
    Object.assign(rt, { ...parsed(inline), ...rt });
  }
  return rt.extensions && typeof rt.extensions === "object" ? rt : null;
}

/** `vendor.app@2.x:block#instance` (a block id) or `vendor.app@2.3.1/Component` (a component path). */
const APP_REF = /^([a-z0-9-]+)\.([a-z0-9-]+)@(\d+)\.[^:/]*[:/](.+)$/i;

/**
 * The app that ships a block. `component` first: `blockId` names who DECLARED the block, and a theme
 * redeclares nearly every block it uses, so read from it every app would be the theme. A component of
 * the render runtime is IO's built-in container, no app: there the declarer is all there is.
 */
function appOf(ext: IoExtension, account: string | null): PlatformApp | undefined {
  const ref = [ext.component, ext.blockId]
    .filter((v): v is string => typeof v === "string" && !v.startsWith("vtex.render-runtime@"))
    .map((v) => v.match(APP_REF))
    .find(Boolean);
  if (!ref) return undefined;
  const vendor = (ref[1] as string).toLowerCase();
  return {
    vendor,
    name: (ref[2] as string).toLowerCase(),
    major: Number(ref[3]),
    origin: vendor === "vtex" ? "native" : vendor === account ? "own" : "third-party",
  };
}

const SLOT = /^\$(?:before|after)_/;

/** The page's extensions in render order, and which of them are its top-level sections. */
function ioTree(html: string) {
  const rt = ioRuntime(html);
  if (!rt?.extensions) return null;
  const all = rt.extensions;
  const keys = Object.keys(all);
  const roots = keys.filter((p) => !p.includes("/"));
  const named = typeof rt.page === "string" && keys.includes(rt.page) ? rt.page : null;
  const page = named ?? roots[0];
  if (!page) return null;
  const ext = (path: string) => all[path] ?? {};
  const declared = (path: string) => !!(ext(path).blockId || ext(path).component);
  // The runtime lists the slots around the page before its rows, the footer's among them.
  const rank = (path: string) => {
    const top = path.slice(page.length + 1);
    return top.startsWith("$before_") ? 0 : top.startsWith("$after_") ? 2 : 1;
  };
  const paths = keys.filter((p) => p.startsWith(`${page}/`)).sort((a, b) => rank(a) - rank(b));
  const isSection = (path: string) => {
    const segs = path.slice(page.length + 1).split("/");
    const leaf = segs.at(-1) ?? "";
    // An undeclared slot only holds its children: they are the sections.
    let at = page;
    for (const s of segs.slice(0, -1)) {
      at += `/${s}`;
      if (!s.startsWith("$") || declared(at)) return false;
    }
    if (!leaf.startsWith("$")) return true;
    // `$after_pixels` holds the tag managers: apps of the page, nothing a visitor sees.
    return SLOT.test(leaf) && declared(path) && !/^\$after_pixels(?:#|$)/.test(leaf);
  };
  return {
    /** The page's id; null when the runtime names none and the tree holds several. */
    id: named ?? (roots.length === 1 ? page : null),
    paths,
    ext,
    sections: paths.filter(isSection),
    account: typeof rt.account === "string" ? rt.account.toLowerCase() : null,
  };
}

/**
 * The kind of an IO page, from the route the theme declared for it (`store.search#category`, the
 * instance after `#`). Every other route is a page of the store's own: `store.custom#…`, an app's.
 */
const PAGE_KINDS: Record<string, PageKind> = {
  "store.home": "home",
  "store.product": "pdp",
  "store.search": "plp",
  "store.login": "auth",
  "store.account": "auth",
};

/** A section's id: its block's, without the slot it sits in. */
const idOf = (path: string) => {
  const leaf = path.slice(path.lastIndexOf("/") + 1).replace(SLOT, "");
  return leaf.slice(leaf.lastIndexOf(":") + 1);
};

/**
 * Each top-level block of the page, in render order, with the app that ships it. The `$before_` and
 * `$after_` slots that declare a block ARE the store's header and footer; `$around_` ones wrap the page
 * (context providers) and draw nothing. A `responsive-layout.mobile` row renders on phones only; IO
 * leaves the other device's rows out of the tree it serves, so a read sees one device's.
 * `visibility-layout` is not a viewport: its `visible` is an on/off switch in the content.
 */
export const vtexStructure: StructureAdapter = {
  platform: "vtex",
  sections: (html) => {
    const t = ioTree(html);
    if (!t?.sections.length) return null;
    return t.sections.map((path): PlatformSection => {
      const ext = t.ext(path);
      const id = idOf(path);
      const component = id.split("#")[0] ?? id;
      const app = appOf(ext, t.account);
      return {
        id,
        component,
        ...(typeof ext.blockId === "string" ? { block: ext.blockId } : {}),
        ...(app ? { app } : {}),
        ...(/^responsive-layout\.(mobile|phone)$/.test(component)
          ? { viewport: "mobile" as const }
          : /^responsive-layout\.desktop$/.test(component)
            ? { viewport: "desktop" as const }
            : {}),
      };
    });
  },
  page: (html) => {
    const id = ioTree(html)?.id;
    return id ? { id, kind: PAGE_KINDS[id.split("#")[0] as string] ?? "other" } : null;
  },
  apps: (html) => {
    const t = ioTree(html);
    if (!t) return [];
    return t.paths.flatMap((path) => {
      const app = appOf(t.ext(path), t.account);
      if (!app) return [];
      const section = t.sections.find((s) => path === s || path.startsWith(`${s}/`));
      return [{ app, in: section ? idOf(section) : (path.split("/")[1] as string) }];
    });
  },
};
