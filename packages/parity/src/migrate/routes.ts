import { type RoutesScope, inScope } from "../scope/routes.ts";
/**
 * Route discovery for `parity capture` when the sitemap is no help, and the
 * page-kind decision.
 *
 * A site with no `/sitemap.xml` (or an empty one) used to leave capture with the
 * home page and whatever `category-auto` guessed. Its own navigation is the next
 * best map of what exists: same-origin links in the rendered page, header and
 * footer first (that is where a site lists its templates), then in-content
 * links, breadth-first, shallow, hard-capped. The result is grouped into
 * templates so the plan lists each distinct page shape with a few example URLs
 * instead of every URL.
 *
 * Everything here is pure except `discoverRoutesFromLinks`, which fetches the
 * second level through the page it is handed.
 */

import * as cheerio from "cheerio";
import type { Page } from "playwright";
import { type ParsedRobots, parseRobots } from "../diff/robots.ts";
import { type PageKind, classifyPath } from "../engine/sitemap-discover.ts";
import { type SiteProfile, detectPlatform, detectSiteProfile } from "../learned/platform.ts";
import { browserFetchText } from "./browser-fetch.ts";
import { classifyLiveStack } from "./sources/classify.ts";

export interface LinkRef {
  /** Pathname only: query strings are pagination/tracking variants of the same route. */
  path: string;
  /** Where in the page it was found. Navigation and footer say more about a site's templates than prose does. */
  zone: "nav" | "footer" | "content";
}

const ASSET_EXT =
  /\.(?:pdf|zip|jpe?g|png|gif|webp|avif|svg|ico|mp4|webm|mp3|xml|json|txt|css|js|woff2?|ttf|docx?|xlsx?|pptx?)$/i;

/**
 * Same-origin links in `html`, ordered nav → footer → content, first sighting
 * wins. `www.` and the bare host count as the same site: sites redirect between
 * the two and link to whichever one the editor typed.
 */
export function extractSameOriginLinks(html: string, pageUrl: string): LinkRef[] {
  const base = new URL(pageUrl);
  const bare = (h: string) => h.replace(/^www\./i, "").toLowerCase();
  const $ = cheerio.load(html);
  const seen = new Set<string>();
  const byZone: Record<LinkRef["zone"], LinkRef[]> = { nav: [], footer: [], content: [] };
  $("a[href]").each((_, a) => {
    const href = ($(a).attr("href") ?? "").trim();
    if (!href || href.startsWith("#") || /^(mailto|tel|sms|javascript|data|whatsapp):/i.test(href))
      return;
    let u: URL;
    try {
      u = new URL(href, base);
    } catch {
      return;
    }
    if (!/^https?:$/.test(u.protocol) || bare(u.hostname) !== bare(base.hostname)) return;
    const path = u.pathname.replace(/\/+$/, "") || "/";
    if (path === "/" || ASSET_EXT.test(path) || seen.has(path)) return;
    seen.add(path);
    const zone: LinkRef["zone"] = $(a).closest("footer").length
      ? "footer"
      : $(a).closest("nav, header").length
        ? "nav"
        : "content";
    byZone[zone].push({ path, zone });
  });
  return [...byZone.nav, ...byZone.footer, ...byZone.content];
}

/**
 * Whether robots.txt forbids `path` for everyone (`User-agent: *`). Longest
 * matching rule wins and `Allow` beats `Disallow` on a tie, which is how the
 * major crawlers read it; `*` and a trailing `$` are honoured. An absent or
 * unparsable file forbids nothing.
 */
export function isDisallowedByRobots(path: string, robots: ParsedRobots | null): boolean {
  const rules = robots?.userAgents["*"];
  if (!rules) return false;
  const matchLen = (rule: string): number => {
    if (!rule) return -1; // `Disallow:` with no value allows everything
    const anchored = rule.endsWith("$");
    const body = (anchored ? rule.slice(0, -1) : rule)
      .split("*")
      .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    return new RegExp(`^${body}${anchored ? "$" : ""}`).test(path) ? rule.length : -1;
  };
  const dis = Math.max(-1, ...rules.disallow.map(matchLen));
  const allow = Math.max(-1, ...rules.allow.map(matchLen));
  return dis >= 0 && dis > allow;
}

export interface RouteTemplate {
  /** `/blog/*` for a section with many pages, the path itself for a one-off. */
  template: string;
  count: number;
  /** A few real URLs (paths) that fall under it. */
  examples: string[];
  zone: LinkRef["zone"];
}

const EXAMPLES_PER_TEMPLATE = 3;

/**
 * A template per section prefix: `/blog/a`, `/blog/b` → `/blog/*`. A
 * single-segment path stands alone, because on a brochure site `/about` and
 * `/contact` are different designs, not instances of one `/:slug` template.
 */
export function templateOf(path: string): string {
  const segs = path.split("/").filter(Boolean);
  if (segs.length <= 1) return path;
  return `/${segs[0]}/*`;
}

export function groupTemplates(links: LinkRef[]): RouteTemplate[] {
  const byTemplate = new Map<string, RouteTemplate>();
  for (const l of links) {
    const key = templateOf(l.path);
    const t = byTemplate.get(key) ?? { template: key, count: 0, examples: [], zone: l.zone };
    t.count++;
    if (t.examples.length < EXAMPLES_PER_TEMPLATE) t.examples.push(l.path);
    byTemplate.set(key, t);
  }
  return [...byTemplate.values()];
}

/** What route discovery did, recorded in the plan. */
export interface PlanDiscovery {
  /** Where the page list came from. */
  pages: "sitemap" | "links" | "explicit";
  siteProfile?: SiteProfile;
  profileEvidence?: string;
  /**
   * What the `category-auto` / `pdp-auto` tokens did. Auto-detection either yields a page row or
   * says why not here, so a missing PLP/PDP is a recorded finding rather than silence.
   */
  autoPages?: {
    skipped?: { tokens: string[]; reason: string };
    notFound?: { token: string; tried: string[]; reason: string }[];
  };
  links?: {
    /** Distinct same-origin paths seen across the levels read. */
    discovered: number;
    /** Distinct templates they group into (the plan's `templates`, uncapped). */
    templates: RouteTemplate[];
    /** Paths robots.txt forbids, skipped. */
    robotsDisallowed: number;
    /** Levels read: 1 = the home page only. */
    depth: number;
    /** Pages fetched to read the second level. */
    fetchedPages: number;
    /** The cap on captured pages and what it cut. */
    cap: { limit: number; templatesDropped: number };
  };
}

const LINK_DISCOVERY = { maxPages: 12, maxFetches: 8, maxDepth: 2 } as const;

/**
 * Walk the site's links: level 1 is the rendered home page (passed in as
 * `homeHtml`, already past lazy-loading, so a deferred header/footer is
 * included); level 2 reads each level-1 template's first example through the
 * page's own `fetch`, up to `maxFetches`, and only while the cap has room.
 * One representative per template, in discovery order, up to `maxPages`.
 */
export async function discoverRoutesFromLinks(
  page: Page,
  homeUrl: string,
  homeHtml: string,
  robots: ParsedRobots | null,
  limits: { maxPages: number; maxFetches: number; maxDepth: number } = LINK_DISCOVERY,
  scope?: RoutesScope | null,
): Promise<{
  representatives: { path: string; url: string; template: string }[];
  discovery: NonNullable<PlanDiscovery["links"]>;
}> {
  const all = new Map<string, LinkRef>();
  const disallowed = new Set<string>();
  const take = (links: LinkRef[]) => {
    for (const l of links) {
      if (all.has(l.path) || disallowed.has(l.path)) continue;
      // Out of the allow-list: not a candidate page and, since level 2 fetches templates' first
      // examples, never a fetch either.
      if (scope && !inScope(l.path, scope)) continue;
      if (isDisallowedByRobots(l.path, robots)) disallowed.add(l.path);
      else all.set(l.path, l);
    }
  };
  take(extractSameOriginLinks(homeHtml, homeUrl));

  let depth = 1;
  let fetchedPages = 0;
  let templates = groupTemplates([...all.values()]);
  if (limits.maxDepth >= 2 && templates.length < limits.maxPages) {
    depth = 2;
    for (const t of templates) {
      if (fetchedPages >= limits.maxFetches) break;
      const example = t.examples[0];
      if (!example) continue;
      const url = new URL(example, homeUrl).toString();
      const html = await browserFetchText(page, url);
      fetchedPages++;
      if (html)
        take(extractSameOriginLinks(html, url).map((l) => ({ ...l, zone: "content" as const })));
    }
    templates = groupTemplates([...all.values()]);
  }

  const kept = templates.slice(0, limits.maxPages);
  return {
    representatives: kept.map((t) => ({
      path: t.examples[0]!,
      url: new URL(t.examples[0]!, homeUrl).toString(),
      template: t.template,
    })),
    discovery: {
      discovered: all.size,
      templates,
      robotsDisallowed: disallowed.size,
      depth,
      fetchedPages,
      cap: {
        limit: limits.maxPages,
        templatesDropped: Math.max(0, templates.length - kept.length),
      },
    },
  };
}

export async function fetchRobotsViaPage(page: Page, origin: string): Promise<ParsedRobots | null> {
  const txt = await browserFetchText(page, `${origin}/robots.txt`);
  // Some sites answer a missing robots.txt with their HTML 404 page.
  return txt && !txt.trim().startsWith("<") ? parseRobots(txt) : null;
}

/**
 * Which kind a page gets, and why.
 *
 * `classifyPath` reads URL SHAPE, and several shapes fit a content page just as
 * well as a storefront one: a single-segment slug is a "department" to a store
 * and an "about" or "blog" page to everyone else. On a site with no commerce
 * signal that guess turned a blog listing into a `plp`, a storefront category
 * page, and the plan sent a porter off to build one. So a storefront kind is
 * assigned only when the site profile is commerce; otherwise the page is
 * `other`, and the evidence says what was considered.
 */
export function decidePageKind(
  path: string,
  profile: SiteProfile,
  profileEvidence: string,
): { kind: PageKind; evidence: string } {
  const shaped = classifyPath(path);
  if (profile === "content" && (shaped === "plp" || shaped === "pdp")) {
    return {
      kind: "other",
      evidence: `URL shape reads as ${shaped}, but the site profile is content (${profileEvidence}) and nothing on the page marks it as a storefront ${shaped}; kept as other`,
    };
  }
  return {
    kind: shaped,
    evidence: `URL shape reads as ${shaped}${shaped === "other" || shaped === "home" ? "" : `; site profile ${profile} (${profileEvidence})`}`,
  };
}

/** Profile of the site and the signal behind it, for the plan. */
export function siteProfileWithEvidence(
  url: string,
  html: string,
): { profile: SiteProfile; evidence: string } {
  const profile = detectSiteProfile({ url, html });
  const stack = classifyLiveStack(html);
  const platform = detectPlatform({ url, html });
  const evidence =
    profile === "commerce"
      ? stack.commerce !== "unknown"
        ? `commerce backend: ${stack.commerce}`
        : `commerce platform: ${platform}`
      : "no commerce backend or storefront platform signal in the home HTML";
  return { profile, evidence };
}

/** Template or placeholder syntax: what a script's string literal looks like when scraped as an href. */
export const TEMPLATED_URL = /\$\{|\{\{|%7B|<%/i;

/**
 * Why an auto-detected URL may not become a page row, or null when it may. The `href="..."` scan
 * behind `category-auto` reads the whole HTML, scripts included, so `${e}` inside a script became
 * `/$%7Be%7D` and then a page with no components. Same-origin and "answers 2xx" are checked by the
 * caller (the latter needs the browser); this is the part that needs no network.
 */
export function autoUrlRejection(url: string, origin: string): string | null {
  if (TEMPLATED_URL.test(url)) return "contains template/placeholder syntax";
  try {
    if (new URL(url).origin !== origin) return "not same-origin";
  } catch {
    return "not a valid URL";
  }
  return null;
}
