import type * as cheerio from "cheerio";
import { loadHtml } from "./load-html.ts";

/**
 * Item inventories (links, images, text blocks) read from a page's HTML, and the multiset diff
 * between two of them. Pure: `parity probe` feeds it a live capture or a recording alike, and
 * `html-structural-diff` uses it to say WHICH links differ when it only has counts.
 *
 * The diff is a MULTISET diff on purpose. A set diff hides "the same href twice on prod, once on
 * cand"; a list diff reads a reordered menu as a regression. Normalisation removes what changes
 * between two renders of the same page without meaning anything: the host of an own link, the
 * hash, a trailing slash, tracking parameters.
 */

const TRACKING_PARAM = /^(utm_|gclid$|fbclid$|msclkid$|_ga$|_gl$|srsltid$|mc_(cid|eid)$|ref$|__)/i;

export interface InventoryOptions {
  /** Hosts whose absolute links are the site's own: reduced to path + query. */
  ownHosts?: string[];
  /** Restrict to elements matching this CSS selector (links/images/text inside any match). */
  within?: string;
  /** Text blocks longer than this are cut (the cut is part of the identity). */
  textMax?: number;
}

export function normalizeHref(raw: string, ownHosts: string[] = []): string | null {
  const href = raw.trim();
  if (!href || href.startsWith("#") || /^javascript:/i.test(href)) return null;
  if (/^(mailto|tel|sms|whatsapp):/i.test(href)) return href.toLowerCase();
  let u: URL;
  try {
    u = new URL(href, "http://own.invalid");
  } catch {
    return href;
  }
  const own = u.host === "own.invalid" || ownHosts.includes(u.host);
  const params = [...u.searchParams.entries()].filter(([k]) => !TRACKING_PARAM.test(k));
  params.sort(([a], [b]) => a.localeCompare(b));
  const search = params.length ? `?${new URLSearchParams(params).toString()}` : "";
  const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : u.pathname;
  return own ? `${path}${search}` : `${u.host}${path}${search}`;
}

/** Image identity: host + path. The query is the CDN's resize/quality knobs, not the picture. */
export function normalizeSrc(raw: string, ownHosts: string[] = []): string | null {
  const src = raw.trim();
  if (!src || src.startsWith("data:") || src.startsWith("blob:")) return null;
  try {
    const u = new URL(src, "http://own.invalid");
    const own = u.host === "own.invalid" || ownHosts.includes(u.host);
    return own ? u.pathname : `${u.host}${u.pathname}`;
  } catch {
    return src;
  }
}

function scoped($: cheerio.CheerioAPI, within?: string) {
  if (!within) return $.root();
  try {
    return $(within);
  } catch {
    // An invalid selector is "nothing matched", never "the whole page": the caller sees count 0.
    return $();
  }
}

export interface Inventory {
  items: string[];
  /** Elements the scope matched (1 for the whole page). 0 = the scope found nothing. */
  scopeMatches: number;
}

export function linkInventory(html: string, o: InventoryOptions = {}): Inventory {
  const $ = loadHtml(html);
  const root = scoped($, o.within);
  const items: string[] = [];
  root.find("a[href]").addBack("a[href]").each((_, el) => {
    const n = normalizeHref($(el).attr("href") ?? "", o.ownHosts);
    if (n) items.push(n);
  });
  return { items, scopeMatches: o.within ? root.length : 1 };
}

export function imageInventory(html: string, o: InventoryOptions = {}): Inventory {
  const $ = loadHtml(html);
  const root = scoped($, o.within);
  const items: string[] = [];
  root.find("img").addBack("img").each((_, el) => {
    const e = $(el);
    const srcset = (e.attr("srcset") ?? e.attr("data-srcset") ?? "").split(",")[0]?.trim().split(/\s+/)[0];
    const n = normalizeSrc(e.attr("src") || e.attr("data-src") || srcset || "", o.ownHosts);
    if (n) items.push(n);
  });
  // A `<picture>` repeats its image in several `<source>`s and a carousel clones slides: the
  // DISTINCT sources are the signal, so each is listed once.
  return { items: [...new Set(items)], scopeMatches: o.within ? root.length : 1 };
}

const SKIP_TEXT = "script,style,noscript,template,svg,head,[hidden],[aria-hidden='true']";

/**
 * Leaf text blocks (an element that holds text and no element child that does). Not layout
 * visibility: HTML has none, so CSS-hidden text is counted; `--select` reads the live DOM.
 */
export function textInventory(html: string, o: InventoryOptions = {}): Inventory {
  const max = o.textMax ?? 120;
  const $ = loadHtml(html);
  const root = scoped($, o.within);
  const items: string[] = [];
  root.find("*").addBack().not(SKIP_TEXT).each((_, el) => {
    const e = $(el);
    if (e.closest(SKIP_TEXT).length) return;
    const own = e
      .contents()
      .filter((__, n) => n.type === "text")
      .text()
      .replace(/\s+/g, " ")
      .trim();
    if (own.length < 2) return;
    items.push(own.length > max ? own.slice(0, max) : own);
  });
  return { items, scopeMatches: o.within ? root.length : 1 };
}

export interface MultisetEntry {
  item: string;
  prod: number;
  cand: number;
}

export interface MultisetDiff {
  /** Total items read per side (duplicates counted). */
  read: { prod: number; cand: number };
  distinct: { prod: number; cand: number };
  missingOnCand: MultisetEntry[];
  extraOnCand: MultisetEntry[];
  /** True when nothing differs; meaningless when `read` is empty on a side (see `judgeInventory`). */
  same: boolean;
}

function count(items: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const i of items) m.set(i, (m.get(i) ?? 0) + 1);
  return m;
}

export function multisetDiff(prod: string[], cand: string[]): MultisetDiff {
  const p = count(prod);
  const c = count(cand);
  const missingOnCand: MultisetEntry[] = [];
  const extraOnCand: MultisetEntry[] = [];
  for (const k of new Set([...p.keys(), ...c.keys()])) {
    const a = p.get(k) ?? 0;
    const b = c.get(k) ?? 0;
    if (a > b) missingOnCand.push({ item: k, prod: a, cand: b });
    else if (b > a) extraOnCand.push({ item: k, prod: a, cand: b });
  }
  return {
    read: { prod: prod.length, cand: cand.length },
    distinct: { prod: p.size, cand: c.size },
    missingOnCand,
    extraOnCand,
    same: missingOnCand.length === 0 && extraOnCand.length === 0,
  };
}

/** Hosts of the two sides' URLs, for `ownHosts`. */
export function hostsOf(...urls: Array<string | undefined>): string[] {
  const out: string[] = [];
  for (const u of urls) {
    try {
      if (u) out.push(new URL(u).host);
    } catch {
      /* not a URL: contributes no host */
    }
  }
  return out;
}
