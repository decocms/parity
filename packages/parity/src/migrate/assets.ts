/**
 * Site-level asset + icon capture for `parity migrate`.
 *
 * The component snapshot inventories per-component image/font URLs, but a
 * migration also needs the brand assets that live at the page/site level —
 * logo, favicon, apple-touch-icon, OG image, web app manifest — and an
 * inventory of the icons the UI uses (so the agent can map them to the
 * target's icon set, e.g. FastStore's Phosphor `<Icon>`).
 *
 * `collectSiteAssets` reads references in-page; `downloadSiteAssets` fetches
 * them to `<out>/assets/`. `aggregateIcons` (pure) dedupes the icon inventory.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Page } from "playwright";
import type { ComponentImageFile, IconRef, RawSiteAssets, SiteAssets } from "../types/migrate.ts";
import { contentImageName } from "./vtex/content-assets.ts";

/** Dedupe icons by kind+id, summing counts. Pure — unit-tested. */
export function aggregateIcons(icons: IconRef[]): IconRef[] {
  const byKey = new Map<string, IconRef>();
  for (const icon of icons) {
    const id = icon.id.trim();
    if (!id) continue;
    const key = `${icon.kind} ${id}`;
    const existing = byKey.get(key);
    if (existing) existing.count += icon.count;
    else byKey.set(key, { ...icon, id });
  }
  return [...byKey.values()].sort((a, b) => b.count - a.count);
}

/** Read site-level asset references + icon inventory from a live page. */
export async function collectSiteAssets(page: Page): Promise<RawSiteAssets> {
  const raw = await page.evaluate(() => {
    const abs = (href: string | null | undefined): string | null => {
      if (!href) return null;
      try {
        return new URL(href, location.href).href;
      } catch {
        return null;
      }
    };
    const linkHref = (sel: string): string | null =>
      abs(document.querySelector(sel)?.getAttribute("href"));

    // Brand + meta assets.
    const favicon =
      linkHref("link[rel='icon']") ||
      linkHref("link[rel='shortcut icon']") ||
      abs("/favicon.ico");
    const appleTouchIcon = linkHref("link[rel='apple-touch-icon']");
    const manifest = linkHref("link[rel='manifest']");
    const ogImage = abs(
      document.querySelector("meta[property='og:image']")?.getAttribute("content"),
    );
    // Web fonts: preloaded links + `@font-face { src: url(...) }` in stylesheets.
    const fontUrls = new Set<string>();
    for (const l of Array.from(document.querySelectorAll("link[rel='preload'][as='font']"))) {
      const u = abs(l.getAttribute("href"));
      if (u) fontUrls.add(u);
    }
    for (const sheet of Array.from(document.styleSheets)) {
      let rules: CSSRuleList;
      try {
        rules = (sheet as CSSStyleSheet).cssRules;
      } catch {
        continue; // cross-origin sheet
      }
      for (const rule of Array.from(rules)) {
        if (rule.constructor.name !== "CSSFontFaceRule") continue;
        const src = (rule as CSSFontFaceRule).style.getPropertyValue("src");
        for (const m of src.matchAll(/url\((['"]?)([^'")]+)\1\)/gi)) {
          const u = abs(m[2]);
          if (u && /\.(woff2?|ttf|otf)(\?|$)/i.test(u)) fontUrls.add(u);
        }
      }
    }
    const fonts = [...fontUrls].slice(0, 20);

    // Logo: an <img>/<svg> in the header whose alt/class/id/src hints logo, else
    // the home-link image, else the first *logo-shaped* image near the top. A
    // logo is small and high on the page — reject full-width banners / promo /
    // newsletter imagery that a bare "first image" fallback would grab.
    const header =
      document.querySelector("header, [role='banner'], nav") || document.body;
    let logo: { type: "img"; url: string } | { type: "svg"; markup: string } | null = null;
    if (header) {
      const isLogoShaped = (el: Element): boolean => {
        const r = el.getBoundingClientRect();
        return (
          r.width > 0 &&
          r.height > 0 &&
          r.top < 260 && // near the top
          r.width <= 400 &&
          r.height <= 160 && // small — not a hero/banner/form
          r.width >= r.height // wider than tall (typical wordmark) or square-ish
        );
      };
      const hints = (el: Element): boolean => {
        const bag = `${el.getAttribute("alt") ?? ""} ${el.getAttribute("class") ?? ""} ${el.getAttribute("id") ?? ""} ${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("src") ?? ""} ${el.closest("a")?.getAttribute("href") ?? ""}`.toLowerCase();
        return bag.includes("logo") || bag.includes("brand");
      };
      const candidates = Array.from(header.querySelectorAll("img, svg"));
      const el =
        candidates.find((c) => hints(c) && isLogoShaped(c)) ??
        candidates.find((c) => hints(c)) ??
        (header.querySelector("a[href='/'] img, a[href='/'] svg") as Element | null) ??
        candidates.find(isLogoShaped) ??
        null;
      if (el) {
        // Mark it so the command can screenshot the rendered element — robust
        // against sprite `<use>` logos (which are blank when saved as markup).
        el.setAttribute("data-parity-logo", "1");
        if (el.tagName.toLowerCase() === "img") {
          const url = abs(el.getAttribute("src"));
          if (url) logo = { type: "img", url };
        } else {
          logo = { type: "svg", markup: el.outerHTML.slice(0, 20_000) };
        }
      }
    }

    // Icon inventory.
    const icons: { kind: string; id: string; count: number }[] = [];
    for (const use of Array.from(document.querySelectorAll("use"))) {
      const href = use.getAttribute("href") || use.getAttribute("xlink:href") || "";
      const id = href.startsWith("#") ? href.slice(1) : href.split("#")[1] || "";
      if (id) icons.push({ kind: "svg-use", id, count: 1 });
    }
    // Inline SVGs without a <use> (self-contained icons) — labelled if possible.
    for (const svg of Array.from(document.querySelectorAll("svg"))) {
      if (svg.querySelector("use")) continue;
      const label =
        svg.getAttribute("aria-label") ||
        svg.querySelector("title")?.textContent?.trim() ||
        svg.getAttribute("class") ||
        "unnamed";
      icons.push({ kind: "inline-svg", id: label.slice(0, 40), count: 1 });
    }
    // Icon-font glyphs.
    const iconClassRe = /\b(icon(?![a-z])|fa-[a-z0-9-]+|material-icons|ph-[a-z0-9-]+|glyphicon-[a-z0-9-]+)\b/i;
    for (const el of Array.from(document.querySelectorAll("i, span"))) {
      const cls = el.getAttribute("class") ?? "";
      const m = cls.match(iconClassRe);
      if (m?.[1]) icons.push({ kind: "icon-font", id: m[1], count: 1 });
    }

    return { favicon, appleTouchIcon, manifest, ogImage, fonts, logo, icons };
  });

  return { ...raw, icons: aggregateIcons(raw.icons) };
}

export interface FetchedBytes {
  buf: Buffer;
  contentType: string | null;
}

/** Fetches asset bytes. Injected so downloads can go through the BROWSER
 * (which already passed the site's bot protection) with a node fallback. */
export type FetchBytes = (url: string) => Promise<FetchedBytes | null>;

/** Fetch bytes via the live page's `fetch` — bypasses Akamai/Cloudflare bot
 * blocks that 403 a bare node fetch (same TLS/UA/cookies as the real browser).
 * Works reliably for same-origin assets (favicon/logo); CORS may block reading
 * cross-origin bodies, in which case the caller falls back to node fetch. */
export async function browserFetchBytes(page: Page, url: string): Promise<FetchedBytes | null> {
  try {
    const r = await page.evaluate(async (u: string) => {
      const res = await fetch(u);
      if (!res.ok) return null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
      return { b64: btoa(binary), ct: res.headers.get("content-type") };
    }, url);
    if (!r) return null;
    return { buf: Buffer.from(r.b64, "base64"), contentType: r.ct };
  } catch {
    return null;
  }
}

export async function nodeFetchBytes(url: string): Promise<FetchedBytes | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    return { buf: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get("content-type") };
  } catch {
    return null;
  }
}

async function downloadTo(
  url: string,
  dir: string,
  name: string,
  fetchBytes: FetchBytes,
): Promise<string | null> {
  const got = await fetchBytes(url);
  if (!got) return null;
  const ext = extFromUrlOrType(url, got.contentType);
  const file = `${name}${ext}`;
  writeFileSync(join(dir, file), got.buf);
  return `assets/${file}`;
}

function extFromUrlOrType(url: string, contentType: string | null): string {
  try {
    const m = new URL(url).pathname.match(/\.[a-z0-9]{2,5}$/i);
    if (m) return m[0];
  } catch {
    /* ignore */
  }
  if (contentType?.includes("svg")) return ".svg";
  if (contentType?.includes("png")) return ".png";
  if (contentType?.includes("jpeg")) return ".jpg";
  if (contentType?.includes("webp")) return ".webp";
  if (contentType?.includes("json")) return ".json";
  return "";
}

/** Download brand/meta assets to `<runDir>/assets/`; return the resolved bundle. */
export async function downloadSiteAssets(
  raw: RawSiteAssets,
  runDir: string,
  fetchBytes: FetchBytes,
): Promise<SiteAssets> {
  const dir = join(runDir, "assets");
  mkdirSync(dir, { recursive: true });

  let logo: string | null = null;
  let logoSource: string | null = null;
  if (raw.logo?.type === "img") {
    logoSource = raw.logo.url;
    logo = await downloadTo(raw.logo.url, dir, "logo", fetchBytes);
  } else if (raw.logo?.type === "svg") {
    writeFileSync(join(dir, "logo.svg"), raw.logo.markup, "utf8");
    logo = "assets/logo.svg";
    logoSource = "inline-svg";
  }

  const [favicon, appleTouchIcon, ogImage] = await Promise.all([
    raw.favicon ? downloadTo(raw.favicon, dir, "favicon", fetchBytes) : Promise.resolve(null),
    raw.appleTouchIcon
      ? downloadTo(raw.appleTouchIcon, dir, "apple-touch-icon", fetchBytes)
      : Promise.resolve(null),
    raw.ogImage ? downloadTo(raw.ogImage, dir, "og-image", fetchBytes) : Promise.resolve(null),
  ]);

  // Download web-font files into assets/fonts/ so they ship with the migration.
  const fontsDir = join(dir, "fonts");
  mkdirSync(fontsDir, { recursive: true });
  const fontFiles: string[] = [];
  for (const [i, url] of raw.fonts.entries()) {
    const got = await fetchBytes(url);
    if (!got) continue;
    const base = safeFontName(url, i);
    writeFileSync(join(fontsDir, base), got.buf);
    fontFiles.push(`assets/fonts/${base}`);
  }

  return {
    logo,
    logoSource,
    favicon,
    faviconSource: raw.favicon,
    appleTouchIcon,
    ogImage,
    manifest: raw.manifest,
    fonts: raw.fonts,
    fontFiles,
    icons: raw.icons,
  };
}

/** Filename for a downloaded font: the URL basename if sane, else `font-N.<ext>`. */
function safeFontName(url: string, i: number): string {
  try {
    const base = new URL(url).pathname.split("/").pop() ?? "";
    if (/^[\w.-]+\.(woff2?|ttf|otf)$/i.test(base)) return base;
    const ext = base.match(/\.(woff2?|ttf|otf)$/i)?.[0] ?? ".woff2";
    return `font-${i}${ext}`;
  } catch {
    return `font-${i}.woff2`;
  }
}

/** Like `FetchBytes`, but a miss says why — an image without a file must carry its reason. */
export type FetchBytesOrReason = (url: string) => Promise<FetchedBytes | { error: string }>;

/**
 * Run-wide state shared by every component of every page: `byUrl` is the
 * dedupe (one file per URL, in the dir of the first component that uses it),
 * the counters enforce the cap.
 */
export interface ComponentImageBudget {
  maxFiles: number;
  maxBytes: number;
  files: number;
  bytes: number;
  /** URLs refused because the cap was already reached (each counted once). */
  capped: number;
  byUrl: Map<string, ComponentImageFile>;
}

export function newComponentImageBudget(
  maxFiles = 200,
  maxBytes = 50 * 1024 * 1024,
): ComponentImageBudget {
  return { maxFiles, maxBytes, files: 0, bytes: 0, capped: 0, byUrl: new Map() };
}

/** `url(…)` targets inside a computed `background-image` (gradients carry none). */
export function cssUrls(backgroundImage: string): string[] {
  return [...backgroundImage.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/g)]
    .map((m) => m[2]!)
    .filter(Boolean);
}

export const SMALLER_SRCSET_WIDTH = "smaller srcset width, not downloaded";

/**
 * Which URL of one `<img>` to download. `srcset` lists every width of the same
 * picture — fetching them all multiplied a carousel's cost several times over
 * (#466) — so keep only the largest candidate (`w`, else `x`; no descriptor =
 * 1x), or `src` when there is no srcset. The rest are still listed, as
 * `smaller`. Splits on "," like the component collector does.
 */
export function pickLargestImage(
  src: string | null,
  srcset: string | null,
): { keep: string | null; smaller: string[] } {
  const candidates = (srcset ?? "")
    .split(",")
    .map((part) => {
      const [url, desc = "1x"] = part.trim().split(/\s+/);
      const n = Number.parseFloat(desc) || 0;
      return { url: url ?? "", w: desc.endsWith("w") ? n : 0, x: desc.endsWith("x") ? n : 0 };
    })
    .filter((c) => c.url);
  if (!candidates.length) return { keep: src, smaller: [] };
  const best = candidates.reduce((a, b) => (b.w > a.w || (b.w === a.w && b.x > a.x) ? b : a));
  const smaller = new Set([...candidates.map((c) => c.url), ...(src ? [src] : [])]);
  smaller.delete(best.url);
  return { keep: best.url, smaller: [...smaller] };
}

/** Resolve against the page; only http(s) is fetchable (`data:` bytes already live in the HTML). */
function absoluteUrls(raw: string[], pageUrl: string): Set<string> {
  const urls = new Set<string>();
  for (const r of raw) {
    try {
      const abs = new URL(r, pageUrl);
      if (abs.protocol === "http:" || abs.protocol === "https:") urls.add(abs.href);
    } catch {
      /* unparsable src — nothing to fetch */
    }
  }
  return urls;
}

/**
 * Save a component's images into `<componentDir>/images/` so a component that
 * later vanishes from prod (campaign over, CDN purged) can still be rebuilt
 * from the capture (#466). `smallerUrls` (other srcset widths of an image
 * already being saved) are listed with `skipped`, not fetched.
 */
export async function downloadComponentImages(
  rawUrls: string[],
  pageUrl: string,
  componentDir: string,
  runDir: string,
  fetchBytes: FetchBytesOrReason,
  budget: ComponentImageBudget,
  smallerUrls: string[] = [],
): Promise<ComponentImageFile[]> {
  const urls = absoluteUrls(rawUrls, pageUrl);
  const dir = join(componentDir, "images");
  const used = new Set<string>();
  const out: ComponentImageFile[] = [];
  for (const url of urls) {
    let entry = budget.byUrl.get(url);
    if (!entry) {
      if (budget.files >= budget.maxFiles || budget.bytes >= budget.maxBytes) {
        budget.capped++;
        const mb = Math.round(budget.maxBytes / 1024 / 1024);
        entry = {
          url,
          error: `not downloaded: per-run cap reached (${budget.maxFiles} files / ${mb} MB)`,
        };
      } else {
        const got = await fetchBytes(url);
        if ("error" in got) entry = { url, error: got.error };
        else {
          mkdirSync(dir, { recursive: true });
          const name = contentImageName(url, used.size, used);
          writeFileSync(join(dir, name), got.buf);
          budget.files++;
          budget.bytes += got.buf.length;
          entry = { url, path: relative(runDir, join(dir, name)) };
        }
      }
      budget.byUrl.set(url, entry);
    }
    out.push(entry);
  }
  for (const url of absoluteUrls(smallerUrls, pageUrl)) {
    if (urls.has(url)) continue;
    // Another component may have saved this exact URL as its largest width.
    const saved = budget.byUrl.get(url);
    out.push(saved?.path ? saved : { url, skipped: SMALLER_SRCSET_WIDTH });
  }
  return out;
}
