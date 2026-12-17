import { type RoutesScope, inScope } from "../scope/routes.ts";
/**
 * Whole-site crawl for `parity sweep`.
 *
 * `sitemap-discover.ts` picks a SAMPLE (five pages) because comparison runs pay for every page
 * twice and diff them. A sweep is single-site and its question is different: "is there any page
 * on this store that is broken?" — so it walks the site. Bounded in three ways, because a catalog
 * has thousands of PDPs that are all the same template:
 *   - `maxPages`  hard cap on pages visited;
 *   - `maxDepth`  link distance from the home;
 *   - `sample`    per-kind caps for PLP/PDP — past the cap a PDP is counted, not visited.
 *
 * Pages are captured WITHOUT a screenshot or a full scroll (status, console, network, HTML are
 * what the per-page checks read); the flows own the screenshots of the pages that matter.
 */

import type { BrowserContext } from "playwright";
import type { PageCapture, Side, Viewport } from "../types/schema.ts";
import { resolveSitemapUrls } from "../diff/sitemap.ts";
import { capturePage } from "./collect.ts";
import { type PageKind, classifyPath } from "./sitemap-discover.ts";

export interface CrawlOptions {
  /** Route allow-list (`.parity/routes.json`): the crawl never queues a path outside it. */
  scope?: RoutesScope | null;
  baseUrl: string;
  maxPages?: number;
  maxDepth?: number;
  sample?: { pdp?: number; plp?: number };
  /** Path prefixes never followed. Merged with `DEFAULT_EXCLUDES`. */
  excludePaths?: string[];
  sitemapHint?: string;
  /** Per-page navigation cap. Default 20s. */
  pageTimeoutMs?: number;
}

export interface CrawlPage {
  path: string;
  kind: PageKind;
  depth: number;
}

export interface CrawlSummary {
  visited: CrawlPage[];
  /** Everything seen (visited or not), per kind — the size of the store the sweep looked at. */
  discoveredByKind: Record<PageKind, number>;
  visitedByKind: Record<PageKind, number>;
  /** Pages the caps left out, so a reader knows coverage was bounded, not complete. */
  skippedByCap: number;
  durationMs: number;
}

const DEFAULT_MAX_PAGES = 150;
const DEFAULT_MAX_DEPTH = 3;
const DEFAULT_SAMPLE = { pdp: 10, plp: 5 };

/** Never follow: session-changing, API, binary, and the checkout the adversarial probe handles. */
export const DEFAULT_EXCLUDES = [
  "/logout",
  "/api/",
  "/_",
  "/admin",
  "/checkout",
  "/cart",
  "/sitemap",
  "/wp-",
];
const BINARY_EXT = /\.(pdf|jpe?g|png|gif|webp|svg|avif|mp4|webm|mp3|zip|xml|json|txt|ico|css|js)$/i;
/** Query params that select a distinct page. Everything else (utm, sort, filters) is noise. */
const KEPT_PARAMS = new Set(["page", "q"]);

/**
 * Same-origin URL → canonical path, or null when the crawler should ignore it. Pure, exported
 * for the test: the dedup is what keeps a faceted PLP from being 400 pages.
 */
export function normalizeCrawlPath(
  href: string,
  baseUrl: string,
  excludes = DEFAULT_EXCLUDES,
): string | null {
  let u: URL;
  let base: URL;
  try {
    base = new URL(baseUrl);
    u = new URL(href, base);
  } catch {
    return null;
  }
  if (u.origin !== base.origin) return null;
  if (!/^https?:$/.test(u.protocol)) return null;
  if (BINARY_EXT.test(u.pathname)) return null;
  const path = u.pathname.replace(/\/+$/, "") || "/";
  if (excludes.some((p) => path === p.replace(/\/$/, "") || path.startsWith(p))) return null;
  const params = [...u.searchParams.entries()].filter(([k]) => KEPT_PARAMS.has(k)).sort();
  // `page=1` is the page itself; keeping it would visit every PLP twice.
  const kept = params.filter(([k, v]) => !(k === "page" && v === "1"));
  const qs = kept.length
    ? `?${kept.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`
    : "";
  return `${path}${qs}`;
}

function emptyByKind(): Record<PageKind, number> {
  return { home: 0, plp: 0, pdp: 0, search: 0, auth: 0, other: 0 };
}

/** Whether a page of `kind` may still be visited under the caps. Pure, exported for the test. */
export function underCap(
  kind: PageKind,
  visitedByKind: Record<PageKind, number>,
  totalVisited: number,
  opts: { maxPages: number; sample: { pdp: number; plp: number } },
): boolean {
  if (totalVisited >= opts.maxPages) return false;
  if (kind === "pdp") return visitedByKind.pdp < opts.sample.pdp;
  if (kind === "plp") return visitedByKind.plp < opts.sample.plp;
  // One search page and one auth page are enough: both are a single template.
  if (kind === "search" || kind === "auth") return visitedByKind[kind] < 1;
  return true;
}

export interface CrawlResult {
  summary: CrawlSummary;
  captures: PageCapture[];
}

export async function crawlSite(
  ctx: BrowserContext,
  opts: CrawlOptions & { side: Side; viewport: Viewport; screenshotsDir: string },
  onPage?: (p: CrawlPage, status: number, visited: number) => void,
): Promise<CrawlResult> {
  const start = Date.now();
  const maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH;
  const sample = {
    pdp: opts.sample?.pdp ?? DEFAULT_SAMPLE.pdp,
    plp: opts.sample?.plp ?? DEFAULT_SAMPLE.plp,
  };
  const excludes = [...DEFAULT_EXCLUDES, ...(opts.excludePaths ?? [])];
  const base = new URL(opts.baseUrl).origin;

  const seen = new Set<string>();
  const discoveredByKind = emptyByKind();
  const visitedByKind = emptyByKind();
  const visited: CrawlPage[] = [];
  const captures: PageCapture[] = [];
  let skippedByCap = 0;
  const queue: CrawlPage[] = [];

  const enqueue = (href: string, depth: number) => {
    const path = normalizeCrawlPath(href, opts.baseUrl, excludes);
    if (!path || seen.has(path)) return;
    // The allow-list bounds the crawl itself: an out-of-scope link is never queued, so it is never
    // visited, judged or turned into a finding. An exclude list cannot do this (it names what to avoid).
    if (opts.scope && !inScope(path, opts.scope)) return;
    seen.add(path);
    const kind = classifyPath(path.split("?")[0] ?? path);
    discoveredByKind[kind] += 1;
    queue.push({ path, kind, depth });
  };

  enqueue("/", 0);
  // `/` is usually out of a scoped crawl, so the literal allow patterns are the entry points.
  for (const a of opts.scope?.allow ?? []) if (!a.includes("*")) enqueue(a, 0);
  // The sitemap is depth 1: it is one click from nowhere, but it is how a shopper arrives from
  // Google, so its pages deserve the same look as the menu's.
  const sitemap = await resolveSitemapUrls(opts.baseUrl, opts.sitemapHint, { scope: opts.scope }).catch(
    () => [] as string[],
  );
  for (const u of sitemap) enqueue(u, 1);

  const page = await ctx.newPage();
  try {
    while (queue.length > 0 && visited.length < maxPages) {
      // Breadth-first, but PLPs before PDPs at equal depth so link discovery widens early.
      queue.sort((a, b) => a.depth - b.depth || rank(a.kind) - rank(b.kind));
      const next = queue.shift()!;
      if (!underCap(next.kind, visitedByKind, visited.length, { maxPages, sample })) {
        skippedByCap += 1;
        continue;
      }
      const cap = await capturePage(page, {
        url: `${base}${next.path}`,
        side: opts.side,
        viewport: opts.viewport,
        screenshotPath: `${opts.screenshotsDir}/crawl-${next.path.replace(/[^a-z0-9]+/gi, "-").slice(0, 60)}.png`,
        skipScreenshot: true,
        scrollToLoad: false,
        settleMs: 500,
        timeoutMs: opts.pageTimeoutMs ?? 20_000,
      });
      captures.push(cap);
      visited.push(next);
      visitedByKind[next.kind] += 1;
      onPage?.(next, cap.status, visited.length);

      if (next.depth >= maxDepth || cap.status >= 400) continue;
      const hrefs = await page
        .evaluate(() =>
          Array.from(document.querySelectorAll("a[href]")).map(
            (a) => (a as HTMLAnchorElement).href,
          ),
        )
        .catch(() => [] as string[]);
      for (const h of hrefs) enqueue(h, next.depth + 1);
    }
  } finally {
    await page.close().catch(() => undefined);
  }

  // Whatever is still queued was discovered but never visited — count it as capped.
  skippedByCap += queue.length;
  return {
    summary: {
      visited,
      discoveredByKind,
      visitedByKind,
      skippedByCap,
      durationMs: Date.now() - start,
    },
    captures,
  };
}

function rank(kind: PageKind): number {
  // Templates first (plp, pdp — the per-kind samples must fill before `other` eats the cap: on
  // the first real store 1300 two-segment "other" paths starved the PDP sample to zero).
  return kind === "home"
    ? 0
    : kind === "plp"
      ? 1
      : kind === "pdp"
        ? 2
        : kind === "search"
          ? 3
          : kind === "auth"
            ? 4
            : 5;
}
