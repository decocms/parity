import type { PageCapture } from "../../types/schema.ts";
import { registrableDomain } from "./staging.ts";

/**
 * One cause, several checks: a candidate that never loads the tag manager container loses every
 * tag the container would have fired, and each check that looks at the network sees its own slice
 * of that (analytics beacons, third-party origins, <script> counts). These pure helpers let those
 * checks agree on "this is the tag manager's doing" without reading each other's results — checks
 * run independently and in parallel.
 */

export const GTM_CONTAINER_URL = /googletagmanager\.com\/gtm\.js/;

/** Hosts of a tag manager's container (Google, Tealium, Adobe). */
export const TAG_MANAGER_HOST = /(?:^|\.)(?:googletagmanager\.com|tiqcdn\.com|adobedtm\.com)$/i;

/**
 * The container script itself, by its HOST: a store's own `/assets/gtm.js` is the store's code. On Google's host only
 * `gtm.js` is one: `gtag/js` is a tag a page can carry by itself.
 */
export function isTagContainer(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { hostname, pathname } = new URL(url);
  if (!TAG_MANAGER_HOST.test(hostname)) return false;
  return /googletagmanager\.com$/i.test(hostname) ? pathname === "/gtm.js" : pathname.endsWith(".js");
}

/** CDP globs, a superset of `isTagContainer`: what is paused for it to decide (`--block-tags`). */
export const TAG_CONTAINER_GLOBS = [
  "*://*googletagmanager.com/gtm.js*",
  "*://*tiqcdn.com/*",
  "*://*adobedtm.com/*",
];

export function loadsTagManager(page: PageCapture): boolean {
  return page.network.some((e) => GTM_CONTAINER_URL.test(e.url));
}

/** prod loaded the container and this cand capture did not: the only case attributed. */
export function tagManagerAbsentOnCand(prod: PageCapture, cand: PageCapture): boolean {
  return loadsTagManager(prod) && !loadsTagManager(cand);
}

/** Container ids (`GTM-XXXX`) prod's capture requested, for naming the cause. */
export function tagManagerContainerIds(page: PageCapture): string[] {
  const ids = new Set<string>();
  for (const e of page.network) {
    if (GTM_CONTAINER_URL.test(e.url)) ids.add(new URL(e.url).searchParams.get("id") ?? "(sem id)");
  }
  return [...ids];
}

/**
 * Registrable domains that exist to serve analytics / advertising / replay tags, which a tag
 * manager is what normally loads. Deliberately NOT here: payment, chat, reviews, search, consent,
 * fraud and library CDNs — their absence is a functional gap whatever the tag manager does.
 * `facebook.com` is here for `/tr/` (the pixel) and so shares the domain with embeds; accepted:
 * the attribution only applies on a page where prod loaded a container the cand did not.
 */
const VENDOR_DOMAINS = new Set([
  "googletagmanager.com",
  "google-analytics.com",
  "doubleclick.net",
  "googleadservices.com",
  "facebook.net",
  "facebook.com",
  "clarity.ms",
  "bing.com",
  "hotjar.com",
  "tiktok.com",
  "pinterest.com",
]);

/** An analytics / ads / replay vendor's domain: what a tag manager loads, or a page's own pixel. */
export const isTagVendorDomain = (domain: string): boolean => VENDOR_DOMAINS.has(domain);

/** Google serves ads tags from its search domains (`google.com.br/pagead/…`, `analytics.google.com/g/collect`) — and maps, recaptcha… */
const GOOGLE_ADS_PATH = /^\/(pagead|ccm|rmkt|ads|g\/collect|j\/collect)(\/|$)/;

/**
 * Third-party origins (registrable domain) on `prod` that a tag manager would have loaded. A
 * `google.*` origin counts only when every request prod made to it is an ads/measurement path,
 * so a page's recaptcha or maps origin is never swallowed.
 */
export function tagManagerVendorOrigins(prod: PageCapture): Set<string> {
  const googlePaths = new Map<string, boolean>();
  const out = new Set<string>();
  for (const e of prod.network) {
    let u: URL;
    try {
      u = new URL(e.url);
    } catch {
      continue;
    }
    const domain = registrableDomain(u.hostname);
    if (isTagVendorDomain(domain)) out.add(domain);
    else if (/^google\./.test(domain)) {
      googlePaths.set(
        domain,
        (googlePaths.get(domain) ?? true) && GOOGLE_ADS_PATH.test(u.pathname),
      );
    }
  }
  for (const [domain, adsOnly] of googlePaths) if (adsOnly) out.add(domain);
  return out;
}
