import * as cheerio from "cheerio";
import { NON_RENDERED } from "../box-tree.ts";
import { boxKeyOf, boxKeySelector } from "../golden-section.ts";
import type { PageKind } from "../sitemap-discover.ts";
import type {
  CartAdapter,
  DeclaredPart,
  DeclaredSection,
  LoginAdapter,
  PageSectionAdapter,
  PlatformApp,
  PlatformSection,
  RequestAdapter,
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

/**
 * The add-to-cart link, a plain navigation that calls no cart API (`sku=undefined` is a button with no product), and
 * the items a storefront sends the orderForm, directly or through its own server.
 */
export const vtexCart: CartAdapter = {
  platform: "vtex",
  addedSku: ({ method, url, body }) => {
    if (method === "POST") return /"orderItems"\s*:\s*\[\s*\{[^}]*?"id"\s*:\s*"?(\d+)/.exec(body)?.[1] ?? null;
    if (method !== "GET" || !URL.canParse(url)) return null;
    const { pathname, searchParams } = new URL(url);
    const sku = /\/checkout\/cart\/add\/?$/.test(pathname) ? searchParams.get("sku") : null;
    return sku && /^\d+$/.test(sku) ? sku : null;
  },
};

/**
 * VTEX's checkout API, where the method does not say it: the shipping simulation is a POST that only
 * reads (a product page's freight and price box), and every other orderForm call changes a cart. The
 * add-to-cart link is a GET that writes; `vtexCart` reads its SKU.
 */
export const vtexRequests: RequestAdapter = {
  platform: "vtex",
  kind: (r) => {
    if (!URL.canParse(r.url)) return null;
    const path = new URL(r.url).pathname;
    if (r.method === "POST" && /\/api\/checkout\/pub\/orderForms\/simulation\/?$/.test(path))
      return { kind: "read", why: "a VTEX shipping simulation" };
    if (/\/api\/checkout\/pub\/orderForm\b/.test(path) && r.method !== "GET")
      return { kind: "write", why: "a VTEX orderForm change" };
    if (vtexCart.addedSku({ ...r, body: r.body ?? "" }))
      return { kind: "write", why: "a VTEX add-to-cart link" };
    return null;
  },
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
  props?: { blockClass?: unknown } | null;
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
  declared: (html, parsed) => ioDeclared(html, parsed),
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

/** Blocks whose look is what they hold: two are one port only when they hold the same. */
const LAYOUT =
  /^(flex-layout|experimental__visibility-layout|visibility-layout|condition-layout|responsive-layout|stack-layout|sticky-layout|slider-layout|tab-layout|disclosure-layout)(\.|$)/;
/** Blocks that render into `<head>` or only report: never a row, always listed. */
const HEAD = /(^|[^a-z])(meta-?tags?|head-?tags?|canonical|json-?ld|structured-?data)/i;
const TRACKING = /pixel|tag-?manager|(^|[^a-z])gtm|analytics|tracking/i;
/**
 * What a nested block is for a visitor, read from the names of its block and of its component. A store's own app
 * names its pieces like the native ones (`SkuSelectorCustom`, `MotoBuyButton`), which is why names and not apps.
 * Order matters: a buy button's wrapper holds a price.
 */
const PART_ROLES: ReadonlyArray<readonly [string, RegExp]> = [
  ["gallery", /product-?images|gallery|pdp-?zoom/i],
  ["variations", /sku-?selector/i],
  ["buy", /buy-?button|add-?to-?cart/i],
  ["price", /price/i],
  ["name", /product-?name/i],
  ["description", /product-?description|specification/i],
  ["reviews", /review/i],
  ["shelf", /shelf|product-?summary|product-?list/i],
  ["minicart", /minicart/i],
  ["search", /search-?bar|autocomplete/i],
  ["login", /login/i],
  ["menu", /menu|navbar/i],
];
const partRole = (names: string[]) =>
  PART_ROLES.find(([, re]) => names.some((n) => re.test(n)))?.[0];

/** `vtex.flex-layout@0.21.6/FlexLayout` → `vtex.flex-layout/FlexLayout`: the code, whatever version serves it. */
const implOf = (ext: IoExtension): string | undefined =>
  typeof ext.component === "string" ? ext.component.replace(/@[^/]+\//, "/") : undefined;

const blockClasses = (ext: IoExtension): string[] => {
  const v = ext.props?.blockClass;
  return (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === "string" && !!x);
};

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/**
 * The declared sections of a rendered IO page, each with the element it renders. Three ways to the element, the
 * surest first:
 *   - the render runtime wraps every block of the page's own list in `vtex-render__container-id-<instance>`, in the
 *     list's order (two with one instance name are told apart by that order);
 *   - a block the store gave a `blockClass` puts it in its root's handle (`…-x-flexRow--<blockClass>`);
 *   - the header and footer slots have no wrapper: they are what the template renders before and after the page's
 *     own list, so the siblings before and after it.
 * A section none of these finds keeps no element, and no selector is made up for it.
 */
function ioDeclared(html: string, parsed?: cheerio.CheerioAPI): DeclaredSection[] | null {
  const t = ioTree(html);
  if (!t?.sections.length || !t.id) return null;
  const $ = parsed ?? cheerio.load(html);
  // biome-ignore lint/suspicious/noExplicitAny: cheerio's node types differ between its majors
  type El = any;
  const wrappers = new Map<string, El[]>();
  const handles = new Map<string, El[]>();
  const within = (el: El, set: El[]) => {
    for (let p = el.parent; p; p = p.parent) if (set.includes(p)) return true;
    return false;
  };
  $("[class]").each((_, el) => {
    for (const c of ($(el).attr("class") ?? "").split(/\s+/)) {
      const w = c.match(/^vtex-render__container-id-(.+)$/)?.[1];
      if (w) wrappers.set(w, [...(wrappers.get(w) ?? []), el]);
      const h = IO_HANDLE.exec(c)?.[3];
      // The outermost element of a blockClass is the block's root; its inner handles repeat the class.
      const seen = h ? (handles.get(h) ?? []) : [];
      if (h && !seen.includes(el) && !within(el, seen)) handles.set(h, [...seen, el]);
    }
  });
  const key = (el: El) => boxKeyOf($, el);
  const byClass = (ext: IoExtension): El | undefined =>
    blockClasses(ext)
      .map((c) => handles.get(c))
      .find((els) => els?.length === 1)?.[0];
  const esc = (c: string) => c.replace(/[^\w-]/g, (ch) => `\\${ch}`);
  /** A class of the element only it has on the page (the platform's wrapper or handle), else its place. */
  const once = (c: string) => $(`[class~="${c.replace(/"/g, "")}"]`).length === 1;
  const selectorOf = (el: El): string | undefined => {
    const classes = ($(el).attr("class") ?? "").split(/\s+/).filter(Boolean);
    // The platform's own marks first (the wrapper, an app's handle), then a class a person wrote: both stay across a
    // deploy. A CSS-module hash does not, and would point at nothing after the store's next release.
    const platform = [
      ...classes.filter((c) =>
        /^vtex-render__container-id-|^[a-z0-9]+-[a-z0-9.-]+-\d+-x-\w+--/.test(c),
      ),
      ...classes.filter((c) => /^[a-z0-9]+-[a-z0-9.-]+-\d+-x-\w+$/.test(c)),
    ];
    const written = classes.filter(
      (c) => !/[A-Za-z0-9_-]{0,}[0-9][A-Za-z0-9_-]*[A-Z]|[A-Z][A-Za-z0-9_-]*[0-9]/.test(c),
    );
    const unique = [...platform, ...written].find(once);
    if (unique)
      return `${platform.includes(unique) ? "" : String(el.name).toLowerCase()}.${esc(unique)}`;
    const id = $(el).attr("id");
    if (id && $(`[id="${id.replace(/"/g, "")}"]`).length === 1) return `#${esc(id)}`;
    const k = key(el);
    return k ? boxKeySelector(k) : undefined;
  };
  const children = (path: string) =>
    t.paths.filter((p) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes("/"));
  const shape = (path: string, depth = 0): string => {
    const own = implOf(t.ext(path)) ?? idOf(path).split("#")[0];
    const kids = depth < 8 ? children(path).map((c) => shape(c, depth + 1)) : [];
    // A list of N like items is the same port as a list of M.
    const collapsed = kids.filter((k, i) => k !== kids[i - 1]);
    return collapsed.length ? `${own}(${collapsed.join(",")})` : (own as string);
  };
  const rendered = (el: El) =>
    $(el)
      .children()
      .toArray()
      .filter((c: El) => !NON_RENDERED.includes(String(c.name).toLowerCase()));
  const empty = (el: El) =>
    !$(el).text().trim() && !$(el).find("img,picture,video,iframe,svg,canvas,input").length;

  const page = t.id;
  const seenInstance = new Map<string, number>();
  const out = t.sections.map((path): DeclaredSection & { els: El[] } => {
    const ext = t.ext(path);
    const id = idOf(path);
    const component = id.split("#")[0] ?? id;
    const instance = id.includes("#") ? id.slice(id.indexOf("#") + 1) : id;
    const top = path.slice(page.length + 1);
    const slot = top.startsWith("$before_")
      ? "header"
      : top.startsWith("$after_")
        ? "footer"
        : undefined;
    const impl = implOf(ext);
    const names = [component, impl?.split("/").pop() ?? ""];
    const container = LAYOUT.test(component);
    const kind = names.some((n) => HEAD.test(n))
      ? ("head" as const)
      : names.some((n) => TRACKING.test(n))
        ? ("tracking" as const)
        : undefined;
    let el: El | undefined;
    let by: DeclaredSection["by"];
    if (!slot) {
      const n = seenInstance.get(instance) ?? 0;
      seenInstance.set(instance, n + 1);
      el = wrappers.get(instance)?.[n];
      if (el) by = "container";
    }
    if (!el) {
      el = byClass(ext);
      if (el) by = "block-class";
    }
    const descendants = slot ? children(path) : t.paths.filter((p) => p.startsWith(`${path}/`));
    const parts: DeclaredPart[] = [];
    for (const p of descendants) {
      const e = t.ext(p);
      const role = partRole([idOf(p).split("#")[0] ?? "", implOf(e)?.split("/").pop() ?? ""]);
      // Every piece of a header or footer is listed (it is ported with it); inside a page's section, only the
      // pieces a visitor names, once each.
      if (!role && !slot) continue;
      if (!slot && parts.some((x) => x.role === role)) continue;
      const pe = byClass(e);
      const pk = pe ? key(pe) : null;
      const ps = pe ? selectorOf(pe) : undefined;
      parts.push({
        role: role ?? "other",
        id: idOf(p),
        ...(pk ? { element: pk } : {}),
        ...(ps ? { selector: ps } : {}),
      });
    }
    return {
      id,
      component,
      ...(impl ? { impl } : {}),
      ...(slot ? { slot } : {}),
      name:
        slot ?? slug(container || component === instance ? instance : `${component}-${instance}`),
      container,
      shape: shape(path),
      ...(kind ? { kind } : {}),
      parts,
      elements: [],
      ...(by ? { by } : {}),
      els: el ? [el] : [],
    };
  });

  // The slots by order: the page's own list sits in one element of the template's column; what comes before it
  // is the header's, what comes after the footer's.
  const first = out.find((s) => s.by === "container")?.els[0];
  if (first) {
    let main = first.parent;
    while (main?.parent && rendered(main.parent).length === 1) main = main.parent;
    const siblings = main?.parent ? rendered(main.parent) : [];
    const at = siblings.indexOf(main);
    for (const [slot, els] of [
      ["header", siblings.slice(0, Math.max(at, 0))],
      ["footer", siblings.slice(at + 1)],
    ] as const) {
      // The first slot section without an element of its own takes them; a second one is left unfound.
      const s = out.find((x) => x.slot === slot && !x.els.length);
      if (!s || !els.length) continue;
      // Its biggest element first: the one a row's selector points at.
      s.els = [...els].sort((a, b) => $(b).find("*").length - $(a).find("*").length);
      s.by = "order";
    }
  }
  return out.map(({ els, ...s }) => {
    const elements = els.map(key).filter((k): k is string => !!k);
    const selector = els[0] ? selectorOf(els[0]) : undefined;
    return {
      ...s,
      elements,
      ...(selector ? { selector } : {}),
      ...(elements.length && els.every(empty) ? { empty: true } : {}),
    };
  });
}
