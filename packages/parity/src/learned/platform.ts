import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as cheerio from "cheerio";
import { BUY_BUTTON_RE, hasProductEvidence } from "../checks/lib/product-evidence.ts";
import { classifyLiveStack } from "../migrate/sources/classify.ts";

export type Platform =
  | "vtex"
  | "vtex-fs"
  | "shopify"
  | "salesforce-commerce"
  | "deco"
  | "wake"
  | "nuvemshop"
  | "custom";

/**
 * Site profile — the axis that decides whether commerce-only checks/flows make
 * sense. A content/blog site has no PLP/PDP/cart/CEP, so running the purchase
 * journey there is either a meaningless 100 or a spurious failure (issues
 * #254/#255). Distinct from `Platform`: `Platform` says "how it's built",
 * `SiteProfile` says "what it is".
 */
export type SiteProfile = "commerce" | "content";

const COMMERCE_PLATFORMS: ReadonlySet<Platform> = new Set<Platform>([
  "vtex",
  "vtex-fs",
  "shopify",
  "salesforce-commerce",
  "wake",
  "nuvemshop",
]);

/**
 * The site profile a detected platform implies, or null when it implies none: a bare framework
 * (`deco`) and an unrecognised stack (`custom`) carry both blogs and stores, so neither may pick
 * the profile. `custom` used to mean `content` here, which turned the commerce checks off for
 * every store on a platform we have no markers for (#916).
 */
export function profileForPlatform(platform: Platform): SiteProfile | null {
  return COMMERCE_PLATFORMS.has(platform) ? "commerce" : null;
}

/**
 * Site profile (commerce vs content) and the signal that decided it. In order:
 *  1. the commerce BACKEND (`classifyLiveStack`): a deco/custom frontend in front of a recognised
 *     backend is commerce whatever `detectPlatform` says (#409);
 *  2. a recognised storefront platform;
 *  3. store controls in the markup, on any platform (#916);
 *  4. `content` when the page has text and none of the above (#254/#255);
 *  5. `commerce` when there was nothing to read (no HTML, an empty client-rendered shell), as `run`
 *     and `sweep` do for a failed fetch: not knowing is not evidence that there is no store.
 */
export function siteProfileWithEvidence(input: PlatformDetectionInput): {
  profile: SiteProfile;
  evidence: string;
} {
  const backend = input.html ? classifyLiveStack(input.html).commerce : "unknown";
  if (backend !== "unknown") return { profile: "commerce", evidence: `commerce backend: ${backend}` };
  const platform = detectPlatform(input);
  const implied = profileForPlatform(platform);
  if (implied) return { profile: implied, evidence: `commerce platform: ${platform}` };

  const $ = cheerio.load(input.html ?? "");
  const signal = storeSignal($, input.html ?? "", input.url);
  if (signal) {
    const name = platform === "custom" ? "unknown" : platform;
    return { profile: "commerce", evidence: `platform ${name}, store signal in the home HTML: ${signal}` };
  }
  $("script, style, noscript, template").remove();
  return $("body").text().trim()
    ? { profile: "content", evidence: "no commerce backend or storefront platform signal in the home HTML" }
    : { profile: "commerce", evidence: "no readable text in the home HTML: assumed a store, not measured as one" };
}

export function detectSiteProfile(input: PlatformDetectionInput): SiteProfile {
  return siteProfileWithEvidence(input).profile;
}

// Anchored at the root (after an optional locale and store folder): `/tag/checkout` and `/blog/cart`
// are articles. The extensions are server pages, so `/cart.js` is not a cart. `basket` is left out on
// purpose, it is a section of sports sites.
const CART_PATH =
  /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:(?:loja|shop|store)\/)?(?:(?:shopping-)?cart|carrinho|sacola|carrito|checkout)(?:\.(?:php|aspx?|jsp|html?))?(?:\/|$)/i;
// `\b` is ASCII-only: it would find "cart" in "Cartão".
const CART_WORD = /(?<!\p{L})(?:mini-?cart|cart|carrinho|sacola|carrito)(?!\p{L})/iu;
// Visible text must be the control's WHOLE label ("Carrinho (0)", "Open cart"): prose, a share link
// and a file name ("Cart abandonment report", "Share Shopping cart tips", "cart.js") hold the word too.
const CART_LABEL =
  /^\d*\s*(?:(?:open|view|show|toggle|my|your|the|shopping|abrir|ver|mostrar|meu|minha|seu|sua|mi|tu|o|a)\s+)*(?:mini-?cart|cart|carrinho|sacola|carrito)(?:\s+de\s+compras?)?[\s,:(]*(?:\d+\s*(?:items?|itens)?)?\)?$/iu;

/**
 * What only a store has, on any platform: a way into its own cart, or a buy button on a product.
 * A price in the text, Product JSON-LD alone (reviews carry it) and a link to another site's cart
 * are not enough.
 */
function storeSignal($: cheerio.CheerioAPI, html: string, url: string): string | null {
  const host = (u: URL) => u.hostname.replace(/^www\./, "");
  // A link or button inside a code sample is the sample, not a control of this site.
  const controls = (selector: string) => $(selector).not("pre *, code *").toArray();
  for (const el of controls("a[href], form[action]")) {
    try {
      const target = new URL($(el).attr("href") ?? $(el).attr("action") ?? "", url);
      if (host(target) !== host(new URL(url))) continue;
      if (CART_PATH.test(target.pathname)) return `cart link ${target.pathname}`;
      // OpenCart: `/index.php?route=checkout/cart` is the page `checkout/cart` of that folder.
      const route = target.searchParams.get("route");
      if (route && CART_PATH.test(target.pathname.replace(/index\.php$/, "") + route))
        return `cart link ${target.pathname}?route=${route}`;
    } catch {
      /* not a URL */
    }
  }
  for (const el of controls("button, [role='button']")) {
    const label = ["aria-label", "id", "class", "data-testid"].map((a) => $(el).attr(a) ?? "").join(" ");
    if (CART_WORD.test(label)) return "cart button";
    // An article about carts shows one, and a tab or filter can be named after one.
    if (CART_LABEL.test($(el).text().trim()) && !$(el).is("[role='tab'], article *")) return "cart button";
  }
  // An anchor that goes nowhere is a button. `#shopping-cart` goes somewhere: a table of contents.
  for (const el of controls("a[aria-label]"))
    if (/^(?:#|javascript:.*)?$/i.test($(el).attr("href") ?? "") && CART_LABEL.test($(el).attr("aria-label")?.trim() ?? ""))
      return "cart button";
  return BUY_BUTTON_RE.test(html) && hasProductEvidence(html) ? "product with a buy button" : null;
}

export interface PlatformDetectionInput {
  url: string;
  html?: string;
  headers?: Record<string, string>;
}

/**
 * Detect e-commerce platform from URL, HTTP headers, and HTML markup.
 * Heuristic in order of confidence; falls back to "custom" when no signal matches.
 * `custom` means UNKNOWN. The value stays because `learned-selectors.json` is keyed by it.
 */
export function detectPlatform(input: PlatformDetectionInput): Platform {
  // 1. URL patterns (high confidence)
  const urlPlatform = detectFromUrl(input.url);
  if (urlPlatform !== "custom") return urlPlatform;

  // 2. HTTP headers
  if (input.headers) {
    const fromHeaders = detectFromHeaders(input.headers);
    if (fromHeaders !== "custom") return fromHeaders;
  }

  // 3. HTML markup
  if (input.html) {
    const fromHtml = detectFromHtml(input.html);
    if (fromHtml !== "custom") return fromHtml;
  }

  return "custom";
}

function detectFromUrl(url: string): Platform {
  try {
    const u = new URL(url);
    const host = u.hostname;
    if (host.endsWith(".myvtex.com") || host.endsWith(".vtex.app")) return "vtex";
    if (host.endsWith(".myshopify.com")) return "shopify";
    if (host.endsWith(".lojavirtualnuvem.com.br") || host.endsWith(".nuvemshop.com.br"))
      return "nuvemshop";
    if (host.endsWith(".fbits.store") || host.endsWith(".wake.tech")) return "wake";
    if (host.endsWith(".deco.site") || host.endsWith(".deco-cx.workers.dev")) return "deco";
  } catch {
    /* invalid URL */
  }
  return "custom";
}

function detectFromHeaders(headers: Record<string, string>): Platform {
  const norm = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v.toLowerCase()]),
  );

  if (norm["x-vtex-account"] || norm["x-vtex-workspace"]) return "vtex";
  if ((norm["x-powered-by"] ?? "").includes("shopify")) return "shopify";

  const server = norm.server ?? "";
  if (server.includes("vtex")) return "vtex";
  if (server.includes("shopify")) return "shopify";

  return "custom";
}

function detectFromHtml(html: string): Platform {
  try {
    // Salesforce Commerce Cloud (Demandware) — checked FIRST because its
    // static-asset host (`demandware.static`) and `/on/demandware.store/`
    // paths are unambiguous, whereas the generic `vtex-` substring
    // check below can false-positive on a Demandware store that happens to
    // use such utility classes (issue #199: an SFCC store mis-detected as vtex).
    if (html.includes("demandware.static") || html.includes("/on/demandware.store/")) {
      return "salesforce-commerce";
    }

    const $ = cheerio.load(html);

    // VTEX FastStore: its `data-fs-*` attributes, by the same rule the intake uses. Not `fs-*`
    // classes: Bootstrap's font sizes (`fs-5`) made any Bootstrap page a FastStore (#916).
    const { frontend } = classifyLiveStack(html);
    if (frontend === "faststore") return "vtex-fs";

    // VTEX legacy / IO
    const vtexClasses = $('[class*="vtex-"]').length;
    if (vtexClasses > 5) return "vtex";

    // Shopify
    const shopifyClasses = $('[class*="shopify-"]').length;
    if (shopifyClasses > 3) return "shopify";
    if ($("meta[name='shopify-checkout-api-token']").length > 0) return "shopify";

    // Deco. A bare `data-section="about"` is any scroll-spy, so the count needs a marker only deco
    // writes: its runtime, a manifest key, or a section PATH as the value (`Images/Carousel.tsx`).
    const decoMarkers = $("[data-deco], [data-section], [data-deco-product]").length;
    const decoOnly =
      frontend === "deco-fresh" ||
      $("[data-deco-product], [data-manifest-key], [data-section*='/']").length > 0;
    if (decoMarkers > 3 && decoOnly) return "deco";

    // Wake / fbits
    if ($("script[src*='fbits']").length > 0) return "wake";

    // Nuvemshop
    if ($("script[src*='nuvemshop']").length > 0) return "nuvemshop";

    // Generator meta
    const generator = $("meta[name='generator']").attr("content")?.toLowerCase() ?? "";
    if (generator.includes("vtex")) return "vtex";
    if (generator.includes("shopify")) return "shopify";
    if (generator.includes("demandware") || generator.includes("salesforce"))
      return "salesforce-commerce";
    if (generator.includes("deco")) return "deco";
  } catch {
    /* ignore */
  }
  return "custom";
}

/**
 * The profile a migration recorded (`migration.json` `siteProfile`), or null. A decision beats
 * detection: detection reads the page shell, and a blog served inside a store's header and footer
 * (with a product shelf's JSON-LD) read as `commerce`, so a blog migration was measured with the
 * purchase journey, PLP and PDP checks for ten rounds.
 */
export function recordedProfile(parityDir: string): SiteProfile | null {
  try {
    const st = JSON.parse(readFileSync(join(parityDir, "migration.json"), "utf8"));
    const p = st?.siteProfile;
    return p === "content" || p === "commerce" ? p : null;
  } catch {
    return null;
  }
}
