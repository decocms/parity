/**
 * Platform adapters: what is true of one commerce platform and that generic code needs to read a
 * page (#916). One module per platform; generic code asks this registry instead of naming one.
 */
import type { CheerioAPI } from "cheerio";
import type { Platform } from "../../learned/platform.ts";
import type { PageKind } from "../sitemap-discover.ts";
import {
  decoAssetHosts,
  decoPageSections,
  decoRequests,
  decoSections,
  decoStructure,
} from "./deco.ts";
import { faststoreCart, faststorePageSections, faststoreRequests } from "./faststore.ts";
import {
  vtexAssetHosts,
  vtexCart,
  vtexIoPageSections,
  vtexLogin,
  vtexRequests,
  vtexStructure,
} from "./vtex.ts";

/** The signals that a login is served by the platform, not by the storefront's own code. */
export interface LoginAdapter {
  platform: Platform;
  /** An off-site host that is the platform's own login UI. */
  host: RegExp;
  /** A window global only the platform's storefront runtime defines. */
  runtimeGlobal: string;
  /** The same runtime, as it shows in the page's HTML. */
  runtimeHtml: RegExp;
  /** An iframe `src` that is the platform's login UI. */
  frame: RegExp;
  /** That iframe in raw HTML, for a fetched page with no DOM. */
  frameHtml: RegExp;
  /** A request only the platform's login app makes. */
  asset: RegExp;
  /** The response headers of a document the platform served. */
  servedBy: (headers: Record<string, string>) => boolean;
}

/**
 * Every login adapter, ALWAYS, whatever the detected platform. The login flow runs on both sides and
 * the platform is detected on prod only, so cand would lose its adapter; and VTEX sits behind deco
 * and FastStore storefronts, so a detected frontend does not name the login's platform. The
 * evidence picks the adapter: the one whose signals the page shows.
 */
export const LOGIN_ADAPTERS: readonly LoginAdapter[] = [vtexLogin];

/** How a platform's storefront puts an item in the cart, where its request does not say so by the path alone. */
export interface CartAdapter {
  platform: Platform;
  /** The SKU this request adds; null when it adds none, a link built with no SKU included. */
  addedSku: (r: { method: string; url: string; body: string }) => string | null;
}

/** All of them, always, as `LOGIN_ADAPTERS`: the backend sits behind other platforms' storefronts. */
export const CART_ADAPTERS: readonly CartAdapter[] = [vtexCart, faststoreCart];

/** The signals that a response or a DOM node is one CMS section, and which. */
export interface SectionAdapter {
  platform: Platform;
  /** A response header whose value names the section the response rendered. */
  header: string;
  /** A CSS selector for a rendered section's root. */
  marker: string;
  /** Path pieces of a lazy section render; the URL's last segment then names the section. */
  lazyRoutes: readonly string[];
}

/** Every section adapter, on every site, for the same reason as the login ones. */
export const SECTION_ADAPTERS: readonly SectionAdapter[] = [decoSections];

/** The lazy section routes of every adapter, in order (also printed in a finding's details). */
export const LAZY_SECTION_ROUTES: readonly string[] = SECTION_ADAPTERS.flatMap((a) => a.lazyRoutes);

/** A URL that is a lazy section render: `/<route>` followed by a word boundary. */
export const LAZY_SECTION_URL = new RegExp(
  `/(${LAZY_SECTION_ROUTES.map((r) => r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`,
);

/**
 * The section a response names in its headers, or null. `??`, not truthiness: an empty header
 * value was recorded as "" before the adapters, and still is.
 */
export function sectionHeaderOf(headers: Record<string, string>): string | null {
  for (const a of SECTION_ADAPTERS) {
    const v = headers[a.header];
    if (v != null) return v;
  }
  return null;
}

/**
 * Hosts that belong to a platform's own infra (CDN, image proxy, edge cache): an asset there is
 * the storefront's, not a third party's, whichever platform the site runs on.
 */
export const FIRST_PARTY_ASSET_HOSTS: readonly string[] = [...vtexAssetHosts, ...decoAssetHosts];

/**
 * How a platform marks one section's root in the HTML it renders, read with no browser (the
 * server-HTML split, #1067). Apart from `SectionAdapter`: that one names a section by a response
 * header and a lazy route, which only deco has; this one is how each stack's markup says "a block
 * starts here", and every stack has one.
 */
export interface PageSectionAdapter {
  platform: Platform;
  /** The section's name when this element is one of the platform's section roots, else null. */
  nameOf: (tag: string, attrs: Record<string, string>) => string | null;
  /**
   * The platform nests its roots (a component inside a component), so the outermost one can be the
   * whole page: a single root that holds others is looked into instead of taken as one section.
   */
  nests?: boolean;
}

/**
 * Tried in this order on each page, the first that names any element wins: deco first, so a deco
 * page splits exactly as it did before the other platforms were read (a FastStore storefront on deco
 * blocks writes deco's key and is split by it too).
 */
export const PAGE_SECTION_ADAPTERS: readonly PageSectionAdapter[] = [
  decoPageSections,
  faststorePageSections,
  vtexIoPageSections,
];

/** An app a platform's page is made of; `own` is the store's account. */
export interface PlatformApp {
  vendor: string;
  name: string;
  major: number;
  origin: "native" | "own" | "third-party";
}

/** One section of a page, as the platform's own markup names it. */
export interface PlatformSection {
  /** Stable across pages of one site: the same section on two product pages has the same id. */
  id: string;
  /** The component it renders, without the instance suffix, when the markup says. */
  component?: string;
  /** The full id the platform declared for it, app prefix included. */
  block?: string;
  /** The app that ships the component, when the platform is made of versioned apps. */
  app?: PlatformApp;
  /** Rendered for one viewport only (a phone-only row): never what makes a template different. */
  viewport?: "mobile" | "desktop";
}

export interface PlatformPage {
  id: string;
  kind: PageKind;
}

/** How a platform's server HTML lists the page's sections, and the routes it declares. */
export interface StructureAdapter {
  platform: Platform;
  /** Top-level sections in render order; null = not this platform's page (or nothing it can read). */
  sections: (html: string) => PlatformSection[] | null;
  /**
   * Every app the page uses, the nested ones too (most are inside a layout row), and in what: a
   * section's id, or the platform's own slot when it is outside every section (a tag manager).
   */
  apps?: (html: string) => Array<{ app: PlatformApp; in: string }>;
  /**
   * Which page the platform says it served: its own id, and the kind that id is of. Null = the markup
   * does not say, and the URL is all there is.
   */
  page?: (html: string) => PlatformPage | null;
  /** A path on the site that answers with the routes the platform declares, and how to read it. */
  routes?: { path: string; parse: (body: unknown, base: string) => string[] };
  /**
   * The page's own sections found in its RENDERED DOM (`declared-plan.ts` makes the plan of them), or null when
   * the page declares none this adapter reads. Rendered, not server HTML: the element of a section is what the
   * visitor sees, and a box tree read from the same DOM names the same nodes.
   */
  declared?: (html: string, parsed?: CheerioAPI) => DeclaredSection[] | null;
}

/** A piece of a declared section the store names itself (a header's minicart, a product page's buy button). */
export interface DeclaredPart {
  /** What it is for a visitor (`gallery`, `price`, `buy`, `minicart`, `search`…), or `other`. */
  role: string;
  id: string;
  /** The box-tree key of its element, when the markup names it, and a CSS selector for it. */
  element?: string;
  selector?: string;
}

/** One top-level section of a page as the platform declares it, and the element it renders. */
export interface DeclaredSection {
  /** The section id, spelled as the inventory spells it (`PlatformSection.id`). */
  id: string;
  /** The block it renders, without the instance. */
  component: string;
  /** What implements it (`vendor.app/Component`, no version): the code a port rewrites. */
  impl?: string;
  /** The store's header or footer: the slots every page of the template shares. */
  slot?: "header" | "footer";
  /** A name a person reads for the row. */
  name: string;
  /**
   * A layout block with no look of its own (a row, a visibility switch): two of them are the same port only when
   * what they hold is. A component with a look of its own is the same port wherever it is, whatever it holds.
   */
  container: boolean;
  /** What it holds, content left out: two sections with the same `impl` and `shape` are one port. */
  shape: string;
  /** It renders nothing a visitor sees, by what it is: a head tag, a tracker. */
  kind?: "head" | "tracking";
  parts: DeclaredPart[];
  /** Box-tree keys of the elements it renders, the row's own first; empty = none was found. */
  elements: string[];
  /** How the element was found; absent when it was not. */
  by?: "container" | "block-class" | "order";
  /** A CSS selector for the row's element on the live page: a class the platform writes when it is unique. */
  selector?: string;
  /** The element holds no text, image or frame in the markup (a geometry-free reading of "hidden"). */
  empty?: boolean;
}

/** Every structure adapter, tried in order on every page: the page's markup picks the one that reads it. */
export const STRUCTURE_ADAPTERS: readonly StructureAdapter[] = [vtexStructure, decoStructure];

/** The declared sections of a rendered page, from the first adapter that reads any; null when none does. */
export function platformDeclared(
  html: string,
  /** The same HTML already parsed, when the caller has it: a store's page is megabytes. */
  parsed?: CheerioAPI,
): { platform: Platform; sections: DeclaredSection[] } | null {
  for (const a of STRUCTURE_ADAPTERS) {
    const sections = a.declared?.(html, parsed);
    if (sections?.length) return { platform: a.platform, sections };
  }
  return null;
}

/** The sections the first adapter that recognises the page reads, or null when none does. */
export function platformSections(html: string): {
  platform: Platform;
  sections: PlatformSection[];
  apps?: Array<{ app: PlatformApp; in: string }>;
  page?: PlatformPage;
} | null {
  for (const a of STRUCTURE_ADAPTERS) {
    const sections = a.sections(html);
    if (sections?.length) {
      const apps = a.apps?.(html);
      const page = a.page?.(html);
      return {
        platform: a.platform,
        sections,
        ...(apps ? { apps } : {}),
        ...(page ? { page } : {}),
      };
    }
  }
  return null;
}

/** A request `--block-writes` is asked about: what the browser is about to send. */
export interface GuardedRequest {
  method: string;
  url: string;
  /** The body as text; null when there is none or the browser did not hand it over (a large upload). */
  body: string | null;
}

/**
 * A platform's own API, where a request's method says nothing: a read the storefront sends by POST (so
 * `--block-writes` must let it pass, or the page measured loses its prices), or a write by GET.
 */
export interface RequestAdapter {
  platform: Platform;
  /** Null: not this platform's API, or nothing this adapter can tell from the request. */
  kind: (r: GuardedRequest) => { kind: "read" | "write"; why: string } | null;
}

/** All of them, always, as `CART_ADAPTERS`: prod and cand are often different platforms over one backend. */
export const REQUEST_ADAPTERS: readonly RequestAdapter[] = [
  decoRequests,
  vtexRequests,
  faststoreRequests,
];
