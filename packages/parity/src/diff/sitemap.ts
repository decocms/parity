import { type RoutesScope, filterInScope } from "../scope/routes.ts";
import * as cheerio from "cheerio";
import { politeFetch } from "../engine/noise.ts";

export interface ParsedSitemap {
  urls: string[];
  lastmod: Record<string, string>;
  isIndex: boolean;
  childSitemaps: string[];
}

const MAX_URLS = 1000;

export async function fetchSitemap(
  baseUrl: string,
  hintUrl?: string,
  timeoutMs = 15_000,
): Promise<{ url: string; xml: string } | null> {
  const candidates = hintUrl
    ? [hintUrl]
    : [
        new URL("/sitemap.xml", baseUrl).toString(),
        new URL("/sitemap_index.xml", baseUrl).toString(),
      ];

  for (const url of candidates) {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await politeFetch(url, {
        signal: controller.signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (compatible; parity-cli/0.1; +https://github.com/decocms/parity)",
        },
        redirect: "follow",
      });
      if (!res.ok) continue;
      const xml = await res.text();
      if (xml.trim().startsWith("<")) {
        return { url, xml };
      }
    } catch {
      /* try next */
    } finally {
      clearTimeout(t);
    }
  }
  return null;
}

/** `max`: URLs kept from one urlset. The inventory counts a whole store's products and passes more. */
export function parseSitemap(xml: string, max = MAX_URLS): ParsedSitemap {
  const out: ParsedSitemap = { urls: [], lastmod: {}, isIndex: false, childSitemaps: [] };
  try {
    const $ = cheerio.load(xml, { xml: true });

    // sitemap-index?
    const sitemapNodes = $("sitemap > loc");
    if (sitemapNodes.length > 0) {
      out.isIndex = true;
      sitemapNodes.each((_, el) => {
        const loc = $(el).text().trim();
        if (loc) out.childSitemaps.push(loc);
      });
      return out;
    }

    // urlset
    $("url").each((_, urlEl) => {
      if (out.urls.length >= max) return;
      const $url = $(urlEl);
      const loc = $url.find("loc").first().text().trim();
      if (!loc) return;
      out.urls.push(loc);
      const lastmod = $url.find("lastmod").first().text().trim();
      if (lastmod) out.lastmod[loc] = lastmod;
    });
  } catch {
    /* ignore parse errors */
  }
  return out;
}

/**
 * Deco framework fallback: sites built on deco (any `x-powered-by: deco`) expose
 * their CMS-configured pages at `/live/invoke/website/loaders/pages.ts` as a JSON
 * array of `{pathTemplate}`. Many deco storefronts ship NO `/sitemap.xml` (404)
 * and no `Sitemap:` in robots.txt — this is the way to discover their content
 * pages. Non-deco sites 404 here → returns `[]` harmlessly. Dynamic templates
 * (`:slug`, `*`, `{param}`) are skipped since we have no concrete param values.
 */
async function fetchDecoPages(baseUrl: string, timeoutMs = 15_000): Promise<string[]> {
  const url = new URL("/live/invoke/website/loaders/pages.ts", baseUrl).toString();
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await politeFetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (compatible; parity-cli/0.1; +https://github.com/decocms/parity)",
      },
      redirect: "follow",
    });
    if (!res.ok) return [];
    const data = (await res.json()) as unknown;
    return parseDecoPages(data, baseUrl);
  } catch {
    return [];
  } finally {
    clearTimeout(t);
  }
}

/**
 * Transform the deco pages-loader JSON into absolute URLs: keep static
 * `pathTemplate`s, drop dynamic routes (`:slug`, `*`, `{param}`), dedupe, cap at
 * MAX_URLS. Pure (no network) — exported for testing. Exported from fetchDecoPages.
 */
export function parseDecoPages(data: unknown, baseUrl: string): string[] {
  if (!Array.isArray(data)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of data) {
    const tpl = (entry as { pathTemplate?: unknown })?.pathTemplate;
    if (typeof tpl !== "string" || !tpl.startsWith("/")) continue;
    if (/[:*{}]/.test(tpl)) continue; // dynamic route — no param values to fill
    if (seen.has(tpl) || out.length >= MAX_URLS) continue;
    seen.add(tpl);
    try {
      out.push(new URL(tpl, baseUrl).toString());
    } catch {
      /* skip unparsable */
    }
  }
  return out;
}

/**
 * Resolves a sitemap into a flat list of URLs, recursing one level of sitemap-index.
 * Falls back to the deco pages loader ({@link fetchDecoPages}) when the sitemap is
 * missing or empty — common on deco storefronts that ship no `/sitemap.xml`.
 *
 * `decoFallback` (default `true`) turns that fallback on. Page-discovery callers
 * (vitals/run/cache/benchmark) want it — they just need pages to crawl. The SEO
 * audit passes `false`: it must see the TRUE sitemap state (empty = the site
 * genuinely serves no sitemap.xml) so it can report the gap instead of having the
 * deco fallback silently paper over it.
 */
export async function resolveSitemapUrls(
  baseUrl: string,
  hintUrl?: string,
  opts?: { decoFallback?: boolean; scope?: RoutesScope | null },
): Promise<string[]> {
  // A sitemap lists the whole domain, which may be another stack's storefront: the route scope
  // filters it here, at the one choke point every sitemap consumer goes through.
  const urls = await resolveSitemapUrlsUnscoped(baseUrl, hintUrl, opts);
  return filterInScope(urls, opts?.scope, (u) => u).kept;
}

async function resolveSitemapUrlsUnscoped(
  baseUrl: string,
  hintUrl?: string,
  opts?: { decoFallback?: boolean },
): Promise<string[]> {
  const fallback = opts?.decoFallback !== false;
  const deco = () => (fallback ? fetchDecoPages(baseUrl) : []);
  const root = await fetchSitemap(baseUrl, hintUrl);
  if (!root) return deco();
  const parsed = parseSitemap(root.xml);
  if (!parsed.isIndex) return parsed.urls.length > 0 ? parsed.urls : deco();

  const all: string[] = [];
  for (const child of parsed.childSitemaps.slice(0, 20)) {
    if (all.length >= MAX_URLS) break;
    const childRes = await fetchSitemap(baseUrl, child);
    if (!childRes) continue;
    const childParsed = parseSitemap(childRes.xml);
    for (const u of childParsed.urls) {
      if (all.length >= MAX_URLS) break;
      all.push(u);
    }
  }
  return all.length > 0 ? all : deco();
}

export interface SitemapDiff {
  prodPresent: boolean;
  candPresent: boolean;
  prodCount: number;
  candCount: number;
  countDelta: number;
  countPct: number;
  onlyProdSample: string[];
  onlyCandSample: string[];
}

export function diffSitemap(prodUrls: string[], candUrls: string[]): SitemapDiff {
  const prodSet = new Set(prodUrls);
  const candSet = new Set(candUrls);
  const onlyProd = [...prodSet].filter((u) => !candSet.has(u));
  const onlyCand = [...candSet].filter((u) => !prodSet.has(u));
  const countDelta = candUrls.length - prodUrls.length;
  const countPct = prodUrls.length > 0 ? countDelta / prodUrls.length : 0;
  return {
    prodPresent: prodUrls.length > 0,
    candPresent: candUrls.length > 0,
    prodCount: prodUrls.length,
    candCount: candUrls.length,
    countDelta,
    countPct,
    onlyProdSample: onlyProd.slice(0, 20),
    onlyCandSample: onlyCand.slice(0, 20),
  };
}
