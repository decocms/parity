/**
 * Brand identity for the final report: the MIGRATED site's colours, logo and web font, so the
 * report reads as the brand's own document rather than deco's. Issue: report wears the brand.
 *
 * Sources, in order: the captured theme (`capture.json`: theme + assets), then a bounded,
 * read-only fetch of prod's home page (CSS custom properties, `@font-face`, logo / og:image).
 * Every field records where it came from, so an owner editing `.parity/report-brand.json` can see
 * what was guessed. The file is a cache AND the override: fields the owner sets are never
 * re-resolved.
 *
 * Status colours (good / warn / bad) are deliberately NOT brand-driven: a brand's red is not "bad",
 * and a regression must read as a regression on every brand.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import * as cheerio from "cheerio";
import { parseRgb } from "../migrate/theme.ts";
import type { MigrationBundle } from "../types/migrate.ts";

export interface BrandFont {
  family: string;
  /** Original woff2/woff URLs on prod or its CDN. Never copied into the repo or the report. */
  src: string[];
}

export interface Brand {
  /** Hex, validated. Missing fields fall back to the neutral kit, never to a guess. */
  colors: { primary?: string; accent?: string; background?: string; text?: string };
  fonts: { heading?: BrandFont; body?: BrandFont };
  /** The brand's own name ("Acme"), for the cover title. Never a host unless nothing else was found. */
  name?: string;
  logo?: string;
  /** field → where it came from ("capture.theme", "live:css-var --primary", "owner", …). */
  provenance: Record<string, string>;
  /** Things the owner should know: a colour replaced for contrast, a font with no source. */
  flags: string[];
}

// ── colour maths (WCAG 2.x) ──────────────────────────────────────────────────

/** Accept #rgb, #rrggbb and rgb()/rgba(); return #rrggbb or null. Translucent colours are refused. */
export function toHex(input: string | undefined | null): string | null {
  if (!input) return null;
  const v = input.trim();
  let m = v.match(/^#([0-9a-f]{3})$/i);
  if (m) return `#${[...m[1]!].map((c) => c + c).join("")}`.toLowerCase();
  m = v.match(/^#([0-9a-f]{6})$/i);
  if (m) return v.toLowerCase();
  const ok = v.match(
    /^oklch\(\s*([\d.]+%?)\s+([\d.]+)\s+([\d.]+)(?:deg)?\s*(?:\/\s*([\d.]+%?))?\s*\)$/i,
  );
  if (ok) {
    // Modern sites compute colours as oklch(); convert via OKLab → linear sRGB → gamma.
    const L = ok[1]!.endsWith("%") ? Number.parseFloat(ok[1]!) / 100 : Number.parseFloat(ok[1]!);
    const C = Number.parseFloat(ok[2]!);
    const h = (Number.parseFloat(ok[3]!) * Math.PI) / 180;
    const a = C * Math.cos(h);
    const b = C * Math.sin(h);
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
    const lin = [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ];
    return `#${lin
      .map((x) => {
        const c = Math.min(1, Math.max(0, x));
        const g = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
        return Math.round(g * 255)
          .toString(16)
          .padStart(2, "0");
      })
      .join("")}`;
  }
  const c = parseRgb(v);
  if (!c || c.a < 0.9) return null;
  return `#${[c.r, c.g, c.b].map((n) => Math.round(n).toString(16).padStart(2, "0")).join("")}`;
}

function channels(hex: string): [number, number, number] {
  return [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
}

function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Mix `hex` toward `toward` by t (0..1). */
function mix(hex: string, toward: string, t: number): string {
  const a = channels(hex);
  const b = channels(toward);
  return `#${a
    .map((v, i) =>
      Math.round(v + (b[i]! - v) * t)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/** Darken (toward black) until `fg` reaches `min` contrast on `bg`; null when the colour is absent. */
export function ensureContrast(fg: string, bg: string, min = 4.5): string {
  let out = fg;
  for (let i = 0; i < 20 && contrast(out, bg) < min; i++) out = mix(out, "#000000", 0.12);
  return out;
}

// ── resolution ───────────────────────────────────────────────────────────────

const GENERIC =
  /^(serif|sans-serif|monospace|system-ui|ui-[a-z-]+|-apple-system|blinkmacsystemfont|inherit|initial)$/i;

/** First real family name of a CSS font-family stack, unquoted. */
export function firstFamily(stack: string | undefined): string | null {
  for (const raw of (stack ?? "").split(",")) {
    const f = raw.trim().replace(/^["']|["']$/g, "");
    if (f && !GENERIC.test(f) && f.length < 60) return f;
  }
  return null;
}

/** Brand fields recoverable from the capture (`capture.json`), no network. */
export function brandFromCapture(
  capture: Pick<MigrationBundle, "theme" | "assets"> | null,
): Partial<Brand> & { provenance: Record<string, string> } {
  const provenance: Record<string, string> = {};
  const out: Partial<Brand> & { provenance: Record<string, string> } = {
    colors: {},
    fonts: {},
    provenance,
  };
  if (!capture) return out;
  const t = capture.theme?.colors;
  const set = (k: keyof Brand["colors"], v: string | null | undefined) => {
    const hex = toHex(v);
    if (hex) {
      out.colors![k] = hex;
      provenance[`colors.${k}`] = "capture.theme";
    }
  };
  set("primary", t?.primary);
  set("accent", t?.secondary);
  set("background", t?.background);
  set("text", t?.text);
  const fams = (capture.theme?.typography?.fontFamilies ?? [])
    .map(firstFamily)
    .filter(Boolean) as string[];
  const uniq = [...new Set(fams)];
  // The capture ranks stacks by use; it does not say which is the heading. Body = most used.
  if (uniq[0]) {
    out.fonts!.body = { family: uniq[0], src: [] };
    provenance["fonts.body"] = "capture.theme (family only)";
  }
  if (uniq[1]) {
    out.fonts!.heading = { family: uniq[1], src: [] };
    provenance["fonts.heading"] = "capture.theme (second most used; not verified as heading)";
  }
  const logo = capture.assets?.logoSource;
  if (logo && /^https?:/.test(logo)) {
    out.logo = logo;
    provenance.logo = "capture.assets.logoSource";
  } else if (capture.assets?.ogImage) {
    out.logo = capture.assets.ogImage;
    provenance.logo = "capture.assets.ogImage (fallback)";
  }
  return out;
}

/** What a rendered home page says about brand: computed fonts and a header logo. */
export interface LiveStyles {
  theme?: Pick<MigrationBundle["theme"], "colors" | "typography">;
  headingFamily?: string;
  bodyFamily?: string;
  /** Header logo: an http(s) URL, or a data: URI for an inline <svg>. */
  logo?: string;
}

/** Bounded read-only visit: one page load, nothing clicked, nothing written. Needs a browser. */
export async function liveStylesFromBrowser(url: string): Promise<LiveStyles> {
  const { launchBrowser } = await import("../engine/browser.ts");
  const { aggregateTheme, scrapeThemeSamples } = await import("../migrate/theme.ts");
  const browser = await launchBrowser({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20000 });
    await page.waitForTimeout(2500);
    const theme = aggregateTheme(await scrapeThemeSamples(page));
    const dom = await page.evaluate(() => {
      const fam = (el: Element | null) => (el ? getComputedStyle(el).fontFamily : undefined);
      const hdr = document.querySelector("header") ?? document.body;
      // Header logo first, most specific first; a bare `a img` would pick a promo banner's link.
      const logoEl =
        [
          "img[alt*=logo i]",
          'a[href="/"] img',
          'a[href="/"] svg',
          "[class*=logo i] img",
          "[class*=logo i] svg",
          "img[src*=logo i]",
          "svg[class*=logo i]",
        ]
          .map((sel) => hdr.querySelector<HTMLElement>(sel))
          .find(Boolean) ?? null;
      let logo: string | undefined;
      if (logoEl instanceof HTMLImageElement) logo = logoEl.currentSrc || logoEl.src;
      else if (logoEl) {
        const svg = (logoEl.closest("svg") ?? logoEl) as SVGElement;
        // Inline <svg> in HTML carries no xmlns; as an <img> source it is a broken image without one.
        const markup = svg.outerHTML.includes("xmlns=")
          ? svg.outerHTML
          : svg.outerHTML.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
        // A sprite reference (<use href="/sprites.svg#x">) cannot resolve from inside an <img>: blank logo.
        if (markup.length < 60000 && !/<use[\s>]/.test(markup))
          logo = `data:image/svg+xml;utf8,${encodeURIComponent(markup)}`;
      }
      return { h: fam(document.querySelector("h1,h2")), b: fam(document.body), logo };
    });
    return { theme, headingFamily: dom.h, bodyFamily: dom.b, logo: dom.logo };
  } finally {
    await browser.close();
  }
}

type Fetcher = (url: string) => Promise<string>;

const defaultFetch: Fetcher = async (url) => {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    headers: { "user-agent": "parity-report-brand" },
  });
  if (!res.ok) throw new Error(`${res.status}`);
  return (await res.text()).slice(0, 600_000);
};

const abs = (u: string, base: string): string | null => {
  try {
    return new URL(u, base).href;
  } catch {
    return null;
  }
};

/**
 * `@font-face` blocks → family → the URLs of ONE face (woff2 first). A family usually ships a face per
 * weight; emitting them all under one rule would make the browser pick an arbitrary file for every
 * weight, so we keep the regular (400 / normal) face, or the first declared when none is regular.
 * Bold text then synthesises from regular — honest enough for a report, and said in the docs.
 */
export function parseFontFaces(css: string, base: string): Map<string, string[]> {
  const out = new Map<string, { urls: string[]; regular: boolean }>();
  for (const m of css.matchAll(/@font-face\s*{([^}]*)}/gi)) {
    const body = m[1]!;
    const fam = firstFamily(body.match(/font-family\s*:\s*([^;]+)/i)?.[1]);
    if (!fam) continue;
    const urls = [...body.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)]
      .map((u) => abs(u[1]!, base))
      .filter((u): u is string => !!u && /\.(woff2?|ttf|otf)(\?|#|$)/i.test(u))
      .sort((a, b) => Number(/\.woff2/.test(b)) - Number(/\.woff2/.test(a)));
    if (!urls.length) continue;
    const weight = body.match(/font-weight\s*:\s*([^;]+)/i)?.[1]?.trim() ?? "400";
    const style = body.match(/font-style\s*:\s*([^;]+)/i)?.[1]?.trim() ?? "normal";
    const regular = /^(400|normal)$/.test(weight) && style === "normal";
    const cur = out.get(fam);
    if (!cur || (regular && !cur.regular)) out.set(fam, { urls: urls.slice(0, 2), regular });
  }
  return new Map([...out].map(([k, v]) => [k, v.urls]));
}

/** CSS custom properties that name a brand colour, e.g. `--primary`, `--brand-color`. */
export function parseCssVars(css: string): { primary?: string; accent?: string } {
  const pick = (re: RegExp) => {
    for (const m of css.matchAll(re)) {
      const hex = toHex(m[1]);
      if (hex) return hex;
    }
    return undefined;
  };
  return {
    primary: pick(/--(?:color-)?(?:brand|primary)[\w-]*\s*:\s*(#[0-9a-f]{3,6}|rgba?\([^)]*\))/gi),
    accent: pick(/--(?:color-)?(?:secondary|accent)[\w-]*\s*:\s*(#[0-9a-f]{3,6}|rgba?\([^)]*\))/gi),
  };
}

const clean = (v: unknown): string | null =>
  typeof v === "string" && v.trim() && v.length < 80 ? v.trim().replace(/\s+/g, " ") : null;

/** `name` of the first JSON-LD Organization / WebSite (also inside @graph). */
function jsonLdName($: cheerio.CheerioAPI): string | null {
  for (const el of $('script[type="application/ld+json"]').toArray()) {
    let data: unknown;
    try {
      data = JSON.parse($(el).text());
    } catch {
      continue;
    }
    const nodes = (Array.isArray(data) ? data : [data]).flatMap((d) =>
      d && typeof d === "object" && "@graph" in d ? (d as { "@graph": unknown[] })["@graph"] : [d],
    );
    for (const n of nodes as Record<string, unknown>[]) {
      const t = ([] as unknown[]).concat(n?.["@type"] ?? []);
      if (
        t.some(
          (x) =>
            x === "Organization" || x === "WebSite" || x === "Corporation" || x === "OnlineStore",
        )
      ) {
        const name = clean(n.name);
        if (name) return name;
      }
    }
  }
  return null;
}

/**
 * A `<title>` is "Page | Brand" or "Brand - tagline". The brand is the segment that repeats across
 * pages; with nothing to compare, the shortest segment is the best guess (taglines are long).
 */
export function nameFromTitles(titles: string[]): string | null {
  const split = (t: string) =>
    t
      .split(/\s+[|\-–—]\s+/)
      .map((x) => x.trim())
      .filter(Boolean);
  const segs = titles.map(split).filter((x) => x.length);
  if (!segs.length) return null;
  const count = new Map<string, number>();
  for (const s of segs) for (const x of new Set(s)) count.set(x, (count.get(x) ?? 0) + 1);
  const repeated = [...count]
    .filter(([, n]) => n > 1)
    .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length);
  if (repeated[0]) return repeated[0][0];
  return [...segs[0]!].sort((a, b) => a.length - b.length)[0] ?? null;
}

function nameFromHtml(
  $: cheerio.CheerioAPI,
  titles: string[],
): { name: string; source: string } | null {
  const ld = jsonLdName($);
  if (ld) return { name: ld, source: "live:json-ld name" };
  const og = clean($('meta[property="og:site_name"]').attr("content"));
  if (og) return { name: og, source: "live:og:site_name" };
  const t = nameFromTitles(titles.filter(Boolean));
  return t ? { name: t, source: "live:<title>" } : null;
}

/** Last resort: the registrable domain label, capitalised (www.technos.com.br → "Technos"). */
export function nameFromDomain(url: string): string | null {
  try {
    const labels = new URL(url).hostname.replace(/^www\./, "").split(".");
    // A two-letter ccTLD behind a generic second level (com.br, co.uk) takes one more label with it.
    const i =
      labels.length >= 3 &&
      labels[labels.length - 1]!.length === 2 &&
      /^(com|co|org|net|gov|edu)$/.test(labels[labels.length - 2]!)
        ? labels.length - 3
        : labels.length - 2;
    const label = labels[Math.max(0, i)];
    return label ? label[0]!.toUpperCase() + label.slice(1) : null;
  } catch {
    return null;
  }
}

/**
 * Fill what the capture lacked from prod's home page. Bounded: one HTML + at most 5 stylesheets,
 * 8s each, GET only. No computed styles — that needs a browser, and the capture already ran one.
 */
export async function fillFromLive(
  brand: Brand,
  prodUrl: string,
  fetchText: Fetcher = defaultFetch,
  styles?: () => Promise<LiveStyles>,
): Promise<Brand> {
  // Rendered styles first: they are what the visitor sees. A failure only means fewer sources.
  if (styles) {
    try {
      const l = await styles();
      const fromLive = brandFromCapture(
        l.theme ? { theme: l.theme as never, assets: {} as never } : null,
      );
      for (const k of ["primary", "accent", "background", "text"] as const) {
        if (!brand.colors[k] && fromLive.colors?.[k]) {
          brand.colors[k] = fromLive.colors[k];
          brand.provenance[`colors.${k}`] = "live:computed styles";
        }
      }
      const body = firstFamily(l.bodyFamily);
      const head = firstFamily(l.headingFamily);
      if (!brand.fonts.body && body) {
        brand.fonts.body = { family: body, src: [] };
        brand.provenance["fonts.body"] = "live:computed body";
      }
      if (!brand.fonts.heading && head) {
        brand.fonts.heading = { family: head, src: [] };
        brand.provenance["fonts.heading"] = "live:computed h1";
      }
      if (!brand.logo && l.logo) {
        brand.logo = l.logo;
        brand.provenance.logo = "live:header logo";
      }
    } catch (e) {
      brand.flags.push(`rendered-style read failed (${(e as Error).message})`);
    }
  }
  let html: string;
  try {
    html = await fetchText(prodUrl);
  } catch (e) {
    brand.flags.push(
      `live fetch of ${prodUrl} failed (${(e as Error).message}); nothing derived live`,
    );
    return brand;
  }
  const sheets = [...html.matchAll(/<link[^>]+rel=["']?stylesheet["']?[^>]*>/gi)]
    .map((m) => m[0].match(/href=["']([^"']+)["']/i)?.[1])
    .map((h) => (h ? abs(h, prodUrl) : null))
    .filter((u): u is string => !!u)
    .slice(0, 5);
  const css: string[] = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]!);
  const faces = new Map<string, string[]>();
  const absorb = (text: string, base: string) => {
    for (const [f, u] of parseFontFaces(text, base)) if (!faces.has(f)) faces.set(f, u);
    css.push(text);
  };
  for (const c of [...css]) absorb(c, prodUrl);
  for (const s of sheets) {
    try {
      absorb(await fetchText(s), s);
    } catch {
      /* a blocked sheet only means fewer sources */
    }
  }
  const vars = parseCssVars(css.join("\n"));
  for (const k of ["primary", "accent"] as const) {
    if (!brand.colors[k] && vars[k]) {
      brand.colors[k] = vars[k];
      brand.provenance[`colors.${k}`] = "live:css custom property";
    }
  }
  const $ = cheerio.load(html);
  if (!brand.logo) {
    // Same order as the rendered lookup; og:image is a share card (often a product shot), so last.
    const img =
      [
        "header img[alt*=logo i]",
        'header a[href="/"] img',
        "header [class*=logo i] img",
        "header img[src*=logo i]",
      ]
        .map((sel) => $(sel).first())
        .find((e) => e.length) ?? $("noscript");
    const hdr = img.attr("src") ?? img.attr("data-src");
    const og = $('meta[property="og:image"]').attr("content");
    const pick = hdr ?? og;
    const u = pick ? abs(pick, prodUrl) : null;
    if (u) {
      brand.logo = u;
      brand.provenance.logo = hdr ? "live:header img" : "live:og:image (fallback)";
    }
  }
  if (!brand.name) {
    const others: string[] = [];
    const home = new URL(prodUrl);
    // Titles of two other same-origin pages tell the brand segment from the page segment.
    for (const a of $("a[href]").toArray()) {
      if (others.length >= 2) break;
      const u = abs($(a).attr("href")!, prodUrl);
      if (
        u &&
        new URL(u).origin === home.origin &&
        new URL(u).pathname.length > 1 &&
        !others.includes(u)
      )
        others.push(u);
    }
    const titles = [$("title").first().text()];
    for (const u of others) {
      try {
        titles.push(
          cheerio
            .load(await fetchText(u))("title")
            .first()
            .text(),
        );
      } catch {
        /* a page that will not load only means fewer titles to compare */
      }
    }
    const found = nameFromHtml($, titles);
    if (found) {
      brand.name = found.name;
      brand.provenance.name = found.source;
    }
  }
  for (const slot of ["heading", "body"] as const) {
    const f = brand.fonts[slot];
    if (f && f.src.length === 0 && faces.get(f.family)?.length) {
      f.src = faces.get(f.family)!;
      brand.provenance[`fonts.${slot}`] += " + live:@font-face src";
    }
  }
  return brand;
}

/** Apply the contrast rules and flag anything that fell back. Pure. */
export function finalizeBrand(b: Brand): Brand {
  const bg =
    b.colors.background && luminance(b.colors.background) > 0.7 ? b.colors.background : "#ffffff";
  if (b.colors.background && bg !== b.colors.background) {
    // The deck kit is built for a light surface; a dark brand background is not forced onto it.
    b.flags.push(`background ${b.colors.background} is dark; the report keeps a light surface`);
  }
  b.colors.background = bg;
  const text = b.colors.text ? ensureContrast(b.colors.text, bg, 7) : undefined;
  if (text && text !== b.colors.text)
    b.flags.push(`text ${b.colors.text} raised to ${text} for contrast on ${bg}`);
  b.colors.text = text;
  if (b.colors.accent && contrast(b.colors.accent, bg) < 1.5) {
    // An accent that vanishes on the surface (white on white) would make pills and cells unreadable.
    b.flags.push(`accent ${b.colors.accent} is invisible on ${bg}; dropped`);
    b.colors.accent = undefined;
  }
  if (!b.colors.primary && text) {
    // A monochrome brand has no chromatic colour to elect; its ink IS its colour.
    b.colors.primary = text;
    b.provenance["colors.primary"] = "text colour (brand has no chromatic primary)";
  }
  if (b.colors.primary) {
    const p = ensureContrast(b.colors.primary, bg, 4.5);
    if (p !== b.colors.primary)
      b.flags.push(`primary ${b.colors.primary} darkened to ${p} to pass WCAG AA on ${bg}`);
    b.colors.primary = p;
  }
  for (const slot of ["heading", "body"] as const) {
    const f = b.fonts[slot];
    if (f && f.src.length === 0)
      b.flags.push(`${slot} font "${f.family}" has no source URL; the fallback stack is used`);
  }
  return b;
}

export function readBrandFile(path: string): Brand | null {
  if (!existsSync(path)) return null;
  const j = JSON.parse(readFileSync(path, "utf8")) as Partial<Brand>;
  return {
    colors: j.colors ?? {},
    fonts: j.fonts ?? {},
    name: j.name,
    logo: j.logo,
    provenance: j.provenance ?? {},
    flags: [],
  };
}

/**
 * Resolve the brand. An existing file (cache or `--brand`) wins field by field; gaps are filled from
 * the capture, then live. The result is written back to `cachePath` when given.
 */
export async function resolveBrand(opts: {
  capture: Pick<MigrationBundle, "theme" | "assets"> | null;
  prodUrl: string;
  file?: string | null;
  cachePath?: string;
  fetchText?: Fetcher;
  live?: boolean;
  /** Names from `.parity/intake.json` (site.brand) and `migration.json`, in that order of trust. */
  nameHints?: { intake?: string; migration?: string };
  /** Rendered-style reader; defaults to a headless browser visit. Tests inject a stub. */
  styles?: () => Promise<LiveStyles>;
}): Promise<Brand> {
  const fromPlan = brandFromCapture(opts.capture);
  const saved = opts.file ? readBrandFile(opts.file) : null;
  if (opts.file && !saved) throw new Error(`brand file not found: ${opts.file}`);
  const brand: Brand = {
    colors: { ...fromPlan.colors, ...saved?.colors },
    fonts: { ...fromPlan.fonts, ...saved?.fonts },
    // A cached domain-label guess must not freeze out a better source found on a later run.
    name: saved?.provenance?.name === "domain" ? undefined : saved?.name,
    logo: saved?.logo ?? fromPlan.logo,
    provenance: { ...fromPlan.provenance, ...saved?.provenance },
    flags: [],
  };
  for (const k of Object.keys(saved?.colors ?? {}))
    brand.provenance[`colors.${k}`] = saved?.provenance?.[`colors.${k}`] ?? "owner";
  if (brand.name) brand.provenance.name ??= "owner";
  else {
    const hint = clean(opts.nameHints?.intake)
      ? ["intake.json site.brand", opts.nameHints!.intake!]
      : clean(opts.nameHints?.migration)
        ? ["migration.json", opts.nameHints!.migration!]
        : null;
    if (hint) {
      brand.name = hint[1]!.trim();
      brand.provenance.name = hint[0]!;
    }
  }
  const gaps =
    !brand.name ||
    !brand.colors.primary ||
    !brand.fonts.body ||
    !brand.logo ||
    Object.values(brand.fonts).some((f) => f && !f.src.length);
  if (gaps && opts.live !== false)
    await fillFromLive(
      brand,
      opts.prodUrl,
      opts.fetchText,
      opts.styles ?? (() => liveStylesFromBrowser(opts.prodUrl)),
    );
  if (!brand.name) {
    const d = nameFromDomain(opts.prodUrl);
    if (d) {
      brand.name = d;
      brand.provenance.name = "domain";
    }
  }
  finalizeBrand(brand);
  if (opts.cachePath) {
    mkdirSync(dirname(opts.cachePath), { recursive: true });
    writeFileSync(opts.cachePath, `${JSON.stringify(brand, null, 2)}\n`, "utf8");
  }
  return brand;
}

// ── rendering ────────────────────────────────────────────────────────────────

function fontFormat(u: string): string {
  return /\.woff2/i.test(u)
    ? "woff2"
    : /\.woff/i.test(u)
      ? "woff"
      : /\.otf/i.test(u)
        ? "opentype"
        : "truetype";
}

const q = (s: string) => s.replace(/["\\<>]/g, "");

/** CSS appended after DECK_CSS: variable overrides + @font-face. Empty brand → empty string. */
export function brandCss(b: Brand): string {
  const v: string[] = [];
  const { primary, accent, background, text } = b.colors;
  if (primary)
    v.push(
      `--forest:${primary}`,
      `--soft:${primary}`,
      `--lime-tint:${mix(primary, "#ffffff", 0.88)}`,
    );
  if (accent) v.push(`--lime:${accent}`);
  if (background) v.push(`--bg:${background}`);
  if (text) v.push(`--ink:${text}`);
  // Text on the accent fill (pills, "new" cells) is picked, not assumed: dark or white, whichever passes.
  if (accent) {
    const onAccent =
      contrast("#000000", accent) >= contrast("#ffffff", accent) ? "#000000" : "#ffffff";
    v.push(`--on-accent:${onAccent}`);
  }
  let css = v.length
    ? `:root{${v.join(";")}}\n.pill-lime,.cell-new{color:var(--on-accent,var(--forest))}\n`
    : "";
  const stack = (f: BrandFont | undefined, fb: string) => (f ? `"${q(f.family)}",${fb}` : null);
  const body = stack(
    b.fonts.body,
    "-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif",
  );
  // A blocked heading font (CDNs often refuse cross-origin font loads) degrades to the body face,
  // not to the kit's serif: a brand page that flips to Georgia reads as broken, not as "fallback".
  const head = b.fonts.heading
    ? `"${q(b.fonts.heading.family)}",${body ?? "system-ui,sans-serif"}`
    : body;
  for (const f of new Set([b.fonts.heading, b.fonts.body])) {
    if (!f?.src.length) continue;
    const srcs = f.src.map((u) => `url("${q(u)}") format("${fontFormat(u)}")`).join(",");
    // font-display:swap — if the CDN blocks us the fallback stack shows, the page never blanks.
    css += `@font-face{font-family:"${q(f.family)}";src:${srcs};font-display:swap}\n`;
  }
  if (body) css += `body{font-family:${body}}\n`;
  if (head) css += `h1,h2,h3,.num,.tile-val,.cover-meta b{font-family:${head}}\n`;
  return css;
}

/** Cover + nav logo markup. The logo hot-links the brand's own URL; if blocked, `alt` text shows. */
export function brandLogoHtml(b: Brand, cls: string, alt: string): string {
  return b.logo
    ? `<img class="${cls}" src="${q(b.logo)}" alt="${q(alt)}" referrerpolicy="no-referrer"/>`
    : "";
}
