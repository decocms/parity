/**
 * Platform adapters: what is true of one commerce platform and that generic code needs to read a
 * page (#916). One module per platform; generic code asks this registry instead of naming one.
 */
import type { Platform } from "../../learned/platform.ts";
import { decoAssetHosts, decoPageSections, decoSections } from "./deco.ts";
import { faststorePageSections } from "./faststore.ts";
import { vtexAssetHosts, vtexIoPageSections, vtexLogin } from "./vtex.ts";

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
