import { extractJsonLd } from "../../diff/jsonld.ts";

/**
 * THE product URL shape, tested on a pathname: `…/p` and `…/p/<id>`, `…/product(s)/<slug>`,
 * `…/produto/<slug>`. A bare `/products` is a listing (hence the slug), `/shoes/p/2` is page 2 of
 * one, and a file is not a page. One self-contained regex, because plp-controls runs it inside the
 * browser. Callers outside that one use `productPathShape`.
 */
export const PRODUCT_PATH =
  /^(?!.+\/p\/\d{1,3}\/?$)(?!.*\.(?:jpe?g|png|webp|avif|gif|svg|css|js)$).*\/(?:p(?:\/|$)|(?:products?|produto)\/[^/])/i;

// Shapes a product shares with other pages: `/produtos/<x>` is as often a category in a Portuguese
// store, and `-12345` ends a legacy SKU slug but also `/black-friday-2025`.
const AMBIGUOUS_PATH = /^\/produtos\/[^/]|-\d{4,}\/?$/i;

/**
 * What a URL or path says about being a product page. "ambiguous" is not a yes: a caller needs
 * something else to go with it (`isPdpPage` reads the HTML), or must say it could not tell.
 */
export function productPathShape(urlOrPath: string): "product" | "ambiguous" | null {
  const path = urlOrPath.replace(/^(?:https?:)?\/\/[^/?#]*/i, "").split(/[?#]/)[0]!;
  if (PRODUCT_PATH.test(path)) return "product";
  return AMBIGUOUS_PATH.test(path) ? "ambiguous" : null;
}

/**
 * Whether a captured page is a PDP. The URL shape decides when it can; an ambiguous one needs the
 * page to declare itself ONE product. `hasProductEvidence` is too weak there: a category page with
 * buy buttons, or one JSON-LD Product per card, satisfies it.
 */
export function isPdpPage(page: { url: string; html?: string }): boolean {
  const shape = productPathShape(page.url);
  if (shape !== "ambiguous") return shape === "product";
  const html = page.html ?? "";
  const ld = extractJsonLd(html);
  return (
    OG_PRODUCT.test(html) || ld.get("Product")?.length === 1 || ld.get("ProductGroup")?.length === 1
  );
}

const OG_PRODUCT = /<meta[^>]+property=["']og:type["'][^>]+content=["']product["']/i;

const MARKUP_PATTERNS: RegExp[] = [
  OG_PRODUCT,
  /itemtype=["'][^"']*schema\.org\/Product["']/i,
  /data-deco=["']add-to-cart["']/i,
  /vtex\.product-context|skuJson_\d/i,
];
const PRICE_RE = /R\$\s?\d|itemprop=["']price["']|data-price/i;
export const BUY_BUTTON_RE =
  /<button[^>]*>(?:\s|<[^>]+>)*(?:adicionar (?:à|a|ao) (?:sacola|carrinho|bolsa)|add to (?:cart|bag)|comprar)\b/i;

/**
 * Whether the HTML is actually a product page. The URL shape alone is not
 * enough: `/p` ends a VTEX PDP, but it also ends a blog post on a deco site
 * (store-d's "The Acme Journal" lives at `/the-journal/<slug>/p`) and every
 * PDP-only check then reports the post as a product that lost its gallery.
 * Any one signal suffices — JSON-LD Product, product microdata/OG, a deco or
 * VTEX product marker, or a price next to a buy button.
 */
export function hasProductEvidence(html: string): boolean {
  if (!html) return false;
  const ld = extractJsonLd(html);
  if (ld.has("Product") || ld.has("ProductGroup")) return true;
  if (ld.get("ItemPage")?.some((p) => "offers" in p || "mainEntity" in p)) return true;
  if (MARKUP_PATTERNS.some((re) => re.test(html))) return true;
  return PRICE_RE.test(html) && BUY_BUTTON_RE.test(html);
}
