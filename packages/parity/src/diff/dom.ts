import { loadHtml } from "./load-html.ts";
import { collapseWhitespace, normalizeForCompare } from "../engine/normalize.ts";
import { TOLERANCES } from "../checks/tolerances.ts";
import { fromDocument } from "../storage/packed-html.ts";

export interface DomCounts {
  h1: number;
  h2: number;
  links: number;
  imgs: number;
  forms: number;
  buttons: number;
  inputs: number;
  scripts: number;
  iframes: number;
}

export interface MetaSeo {
  title: string | null;
  description: string | null;
  canonical: string | null;
  robots: string | null;
  og: Record<string, string>;
  twitter: Record<string, string>;
  jsonLdTypes: string[];
}

/** Image whose width attribute is >= this px is considered a "banner" — i.e.
 *  the kind of image where aspect-ratio regressions matter (heroes,
 *  category banners, full-width carousel slides). PDP product images and
 *  shelf thumbnails fall well below this threshold and aren't compared. */
export const BANNER_WIDTH_THRESHOLD = TOLERANCES.geometry.bannerWidthPx.value;

/** Sections whose nested images are always compared regardless of width.
 *  Captures legacy markup that doesn't declare width/height on banners. */
const BANNER_SECTION_RE = /(carousel|slider|banner|hero)/i;

export interface BannerImage {
  /** Raw value of the `src` HTML attribute as captured from the page — not normalized. */
  src: string;
  /** value of the `width` HTML attribute, if present and numeric */
  width: number | null;
  /** value of the `height` HTML attribute, if present and numeric */
  height: number | null;
  /** width/height ratio, when both are known and non-zero */
  aspectRatio: number | null;
  /** data-section ancestor name when the image was inside a known carousel/banner section */
  sectionName: string | null;
}

export interface DomSnapshot {
  counts: DomCounts;
  meta: MetaSeo;
  imageStats: {
    total: number;
    withSrcset: number;
    withAlt: number;
    withoutAlt: number;
    src: string[];
    /** Subset that look like hero/banner/carousel images (issue #23). */
    banners: BannerImage[];
  };
  decoSectionsRendered: string[];
  /**
   * Same `[data-section]` values as `decoSectionsRendered`, but IN DOCUMENT
   * ORDER and NOT de-duplicated — `decoSectionsRendered` goes through
   * `new Set(...)`, which is exactly right for presence comparison
   * (`sectionsOnlyInProd`/`sectionsOnlyInCand` in visual-regression.ts) but
   * throws away sequence. `section-order-parity.ts` is the one consumer
   * that needs the raw order (a reordered page has the identical presence
   * set, so the existing Set-based diff can't see it).
   */
  decoSectionsOrder: string[];
  /**
   * Number of elements that look like skeleton/loader placeholders still
   * present in the captured HTML — `.skeleton`, `[aria-busy="true"]`,
   * `[class*="shimmer"]`, Tailwind `.animate-pulse`, etc. Non-zero means
   * the page's data fetch hadn't fully resolved when the snapshot was
   * taken; the visual-diff LLM uses this to discount "missing-component"
   * diffs that are actually just one side racing ahead.
   */
  skeletonCount: number;
}

function parseDim(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.replace(/px$/i, "").trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Read-only: the same snapshot goes to every check that asks for this page (see `fromDocument`). */
export function snapshotDom(html: string): DomSnapshot {
  return fromDocument(html, readDom);
}

function readDom(html: string): DomSnapshot {
  const $ = loadHtml(html);

  const counts: DomCounts = {
    h1: $("h1").length,
    h2: $("h2").length,
    links: $("a[href]").length,
    imgs: $("img").length,
    forms: $("form").length,
    buttons: $("button").length,
    inputs: $("input").length,
    scripts: $("script").length,
    iframes: $("iframe").length,
  };

  const og: Record<string, string> = {};
  const twitter: Record<string, string> = {};
  // `name="og:image"` is what many CMS themes emit, and Facebook/WhatsApp read it. Reading only
  // `property=` filed "og:image missing" on pages that served it. `property` wins when both exist.
  $('meta[name^="og:"]').each((_, el) => {
    og[$(el).attr("name")!] = $(el).attr("content") ?? "";
  });
  $('meta[property^="og:"]').each((_, el) => {
    const prop = $(el).attr("property")!;
    og[prop] = $(el).attr("content") ?? "";
  });
  $('meta[name^="twitter:"]').each((_, el) => {
    const name = $(el).attr("name")!;
    twitter[name] = $(el).attr("content") ?? "";
  });

  const jsonLdTypes: string[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const parsed = JSON.parse($(el).text());
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        const type = (item as Record<string, unknown>)["@type"];
        if (typeof type === "string") jsonLdTypes.push(type);
        else if (Array.isArray(type))
          jsonLdTypes.push(...type.filter((t) => typeof t === "string"));
      }
    } catch {
      /* invalid JSON-LD, ignore */
    }
  });

  const meta: MetaSeo = {
    title: $("title").first().text().trim() || null,
    description: $('meta[name="description"]').attr("content")?.trim() ?? null,
    canonical: $('link[rel="canonical"]').attr("href") ?? null,
    robots: $('meta[name="robots"]').attr("content") ?? null,
    og,
    twitter,
    jsonLdTypes: jsonLdTypes.sort(),
  };

  const imgs = $("img");
  const banners: BannerImage[] = [];
  imgs.each((_, el) => {
    const $el = $(el);
    const widthAttr = parseDim($el.attr("width"));
    const heightAttr = parseDim($el.attr("height"));
    const sectionAncestor = $el
      .parents("[data-section]")
      .filter((_, p) => BANNER_SECTION_RE.test($(p).attr("data-section") ?? ""))
      .first();
    const sectionName =
      sectionAncestor.length > 0 ? (sectionAncestor.attr("data-section") ?? null) : null;
    const looksLikeBanner =
      sectionName !== null || (widthAttr !== null && widthAttr >= BANNER_WIDTH_THRESHOLD);
    if (!looksLikeBanner) return;
    // Carousel hydration-safe infinite wrap renders extra boundary-clone
    // <img>s (aria-hidden="true" / data-slider-clone), on the img itself or
    // a wrapping <li>/<div>. These are decorative duplicates, not real
    // banners — exclude them from the census (issue #178). cheerio's
    // .closest() tests the element itself before walking up ancestors, so
    // this covers both the img-level and wrapper-level cases.
    if ($el.closest('[aria-hidden="true"], [data-slider-clone]').length > 0) return;
    const src = $el.attr("src") ?? "";
    if (!src) return;
    const aspectRatio = widthAttr && heightAttr && heightAttr > 0 ? widthAttr / heightAttr : null;
    banners.push({ src, width: widthAttr, height: heightAttr, aspectRatio, sectionName });
  });
  const imageStats = {
    total: imgs.length,
    withSrcset: imgs.filter((_, el) => Boolean($(el).attr("srcset"))).length,
    withAlt: imgs.filter((_, el) => Boolean($(el).attr("alt"))).length,
    // Missing, not empty: alt="" is how a decorative image is marked correctly (WCAG H67), and
    // counting it made this audit report 29/45 where axe found one real miss. Images hidden from
    // assistive tech (aria-hidden, role=presentation/none) need no alt either.
    withoutAlt: imgs.filter((_, el) => {
      const $el = $(el);
      if ($el.attr("alt") !== undefined) return false;
      if ($el.attr("aria-hidden") === "true") return false;
      return !/^(presentation|none)$/.test($el.attr("role") ?? "");
    }).length,
    src: imgs
      .map((_, el) => $(el).attr("src") ?? "")
      .get()
      .filter(Boolean),
    banners,
  };

  // Deco-specific: sections may be marked with data-section or x-deco-* annotations
  const decoSectionsRendered: string[] = [];
  $("[data-section]").each((_, el) => {
    const v = $(el).attr("data-section");
    if (v) decoSectionsRendered.push(v);
  });

  // Skeleton/loader detection — kept in sync with SKELETON_SELECTOR in
  // src/engine/collect.ts. Mirror via cheerio rather than importing because
  // the engine module pulls in Playwright which we don't want at parse time.
  let skeletonCount = 0;
  for (const sel of [
    "[aria-busy='true']",
    "[data-skeleton]",
    "[data-loading='true']",
    ".skeleton",
    "[class*='skeleton' i]",
    "[class*='Skeleton']",
    "[class*='shimmer' i]",
    ".animate-pulse",
    ".placeholder-shimmer",
    ".react-loading-skeleton",
  ]) {
    skeletonCount += $(sel).length;
  }

  return {
    counts,
    meta,
    imageStats,
    decoSectionsRendered: [...new Set(decoSectionsRendered)],
    decoSectionsOrder: decoSectionsRendered,
    skeletonCount,
  };
}

export interface DomDiff {
  countsDelta: Partial<Record<keyof DomCounts, { prod: number; cand: number; delta: number }>>;
  metaDelta: Array<{ key: string; prod: string | null; cand: string | null; equal: boolean }>;
  imagesDelta: {
    totalDelta: number;
    withSrcsetDelta: number;
    withoutAltDelta: number;
  };
  decoSectionsOnlyProd: string[];
  decoSectionsOnlyCand: string[];
  anyFailed: boolean;
}

export interface DomDiffOptions {
  countTolerance?: number; // ±N per count
}

export function diffDom(prod: DomSnapshot, cand: DomSnapshot, opts: DomDiffOptions = {}): DomDiff {
  const tol = opts.countTolerance ?? TOLERANCES.imagesDom.domCountTolerance.value;
  const countsDelta: DomDiff["countsDelta"] = {};
  let anyFailed = false;
  for (const key of Object.keys(prod.counts) as (keyof DomCounts)[]) {
    const p = prod.counts[key];
    const c = cand.counts[key];
    const d = c - p;
    if (Math.abs(d) > tol) {
      countsDelta[key] = { prod: p, cand: c, delta: d };
      anyFailed = true;
    }
  }

  const metaDelta = diffMeta(prod.meta, cand.meta);
  if (metaDelta.some((m) => !m.equal)) anyFailed = true;

  const imagesDelta = {
    totalDelta: cand.imageStats.total - prod.imageStats.total,
    withSrcsetDelta: cand.imageStats.withSrcset - prod.imageStats.withSrcset,
    withoutAltDelta: cand.imageStats.withoutAlt - prod.imageStats.withoutAlt,
  };

  const prodSecs = new Set(prod.decoSectionsRendered);
  const candSecs = new Set(cand.decoSectionsRendered);
  const decoSectionsOnlyProd = [...prodSecs].filter((s) => !candSecs.has(s));
  const decoSectionsOnlyCand = [...candSecs].filter((s) => !prodSecs.has(s));
  if (decoSectionsOnlyProd.length > 0) anyFailed = true;

  return {
    countsDelta,
    metaDelta,
    imagesDelta,
    decoSectionsOnlyProd,
    decoSectionsOnlyCand,
    anyFailed,
  };
}

function diffMeta(prod: MetaSeo, cand: MetaSeo): DomDiff["metaDelta"] {
  const out: DomDiff["metaDelta"] = [];
  const norm = (s: string | null) =>
    s == null ? null : normalizeForCompare(collapseWhitespace(s)).toLowerCase();

  const simpleKeys: (keyof MetaSeo)[] = ["title", "description", "canonical", "robots"];
  for (const key of simpleKeys) {
    const p = prod[key] as string | null;
    const c = cand[key] as string | null;
    out.push({ key: String(key), prod: p, cand: c, equal: norm(p) === norm(c) });
  }

  const allOg = new Set([...Object.keys(prod.og), ...Object.keys(cand.og)]);
  for (const k of allOg) {
    out.push({
      key: k,
      prod: prod.og[k] ?? null,
      cand: cand.og[k] ?? null,
      equal: norm(prod.og[k] ?? null) === norm(cand.og[k] ?? null),
    });
  }
  const allTw = new Set([...Object.keys(prod.twitter), ...Object.keys(cand.twitter)]);
  for (const k of allTw) {
    out.push({
      key: k,
      prod: prod.twitter[k] ?? null,
      cand: cand.twitter[k] ?? null,
      equal: norm(prod.twitter[k] ?? null) === norm(cand.twitter[k] ?? null),
    });
  }

  out.push({
    key: "json-ld-types",
    prod: prod.jsonLdTypes.join(","),
    cand: cand.jsonLdTypes.join(","),
    equal: prod.jsonLdTypes.join(",") === cand.jsonLdTypes.join(","),
  });

  return out;
}
